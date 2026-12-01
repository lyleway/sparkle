// [INPUT] 一轮巡检上下文 · mihomo provider 叶子拨测 · 巡检状态 ·
//         cursorProxyGroup::GEMINI_REACHABILITY_PROBE_URL (POS: Sparkle 分组名常量与判定谓词) ·
//         livenessWalkCore::findFirstAlive/LivenessWalk (POS: 按给定顺序找第一个活着的节点的纯编排) ·
//         mihomoApi::mihomoProviderLeafDelay/mihomoProxyProviders (POS: mihomo 控制器访问层) ·
//         sparkleAgyLivenessCore::AGY_LIVENESS_*/createLeafProviderResolver/createQuarantine/createSwitchLimiter/pickLivenessCandidates (POS: agy 出口存活守卫的纯规则) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID (POS: agy provider 与分组配置) ·
//         sparkleAgyRound::AgyRound/convergeRoundProvider/selectPin (POS: agy 一轮巡检上下文) ·
//         sparkleAgyState::clearAgyRepairBackoff/markAgyPinTentative (POS: agy 巡检状态持久化) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] reviveAgyExit · AgyLivenessOutcome
// [POS] agy 出口存活守卫：真实流量在 agy 出口上拨号失败时，核实 pin 是不是真的连不通，连不通就换到连得通的节点。
// `🎯 agy 专用` 是粘性 select 组，内核不会替它换节点；定时复测靠官方 CLI 采样，既依赖探测账号登录、间隔又长，
// 出口整个失联时（协议层故障、服务器停摆）要等几十分钟甚至一直换不掉。守卫只用内核的单点拨测，不需要登录。
// 它只判断连通性，不替 Google 做地区定论：采纳的节点标记为「未验证」，下一拍的 pin 复测用真实 agy 请求定性，
// 被拒就由既有的修复路径接手。没有连得通的候选、或换出口的次数用完时留在原出口，什么都不动。

import { appendAppLog } from '../utils/log'
import { GEMINI_REACHABILITY_PROBE_URL } from './cursorProxyGroup'
import { findFirstAlive, type LivenessWalk } from './livenessWalkCore'
import { mihomoProviderLeafDelay, mihomoProxyProviders } from './mihomoApi'
import {
  AGY_LIVENESS_CONCURRENCY,
  AGY_LIVENESS_PROBE_TIMEOUT_MS,
  AGY_LIVENESS_QUARANTINE_MS,
  AGY_LIVENESS_SWITCH_LIMIT,
  AGY_LIVENESS_SWITCH_WINDOW_MS,
  createLeafProviderResolver,
  createQuarantine,
  createSwitchLimiter,
  pickLivenessCandidates
} from './sparkleAgyLivenessCore'
import { AGY_NODE_PROVIDER_ID } from './sparkleAgyProviderCore'
import { convergeRoundProvider, selectPin, type AgyRound } from './sparkleAgyRound'
import { clearAgyRepairBackoff, markAgyPinTentative } from './sparkleAgyState'

/**
 * - `no-pin`：组里没有选中节点，没有可核实的对象；
 * - `pin-alive`：pin 连得通，失败不是出口造成的，什么都不动；
 * - `rate-limited`：pin 连不通，但守卫在窗口内换出口的次数已用完；
 * - `no-candidate`：pin 连不通，候选也都连不通（常见于整网故障），留在原出口；
 * - `switch-failed`：找到了连得通的候选，但控制器没能切过去；
 * - `switched`：已换到连得通的节点。
 */
export type AgyLivenessOutcome =
  | 'no-pin'
  | 'pin-alive'
  | 'rate-limited'
  | 'no-candidate'
  | 'switch-failed'
  | 'switched'

/** 换出口的次数与被换下的出口都只在本进程内记：守卫只在常驻进程里由内核告警驱动。 */
const switchLimiter = createSwitchLimiter(AGY_LIVENESS_SWITCH_LIMIT, AGY_LIVENESS_SWITCH_WINDOW_MS)
const quarantine = createQuarantine(AGY_LIVENESS_QUARANTINE_MS)

/** 经指定 provider 对单个节点拨测一次：有响应才算连得通（与 agy provider 体检同一目标）。 */
async function isReachable(provider: string, node: string): Promise<boolean> {
  try {
    const result = await mihomoProviderLeafDelay(
      provider,
      node,
      GEMINI_REACHABILITY_PROBE_URL,
      AGY_LIVENESS_PROBE_TIMEOUT_MS
    )
    return typeof result.delay === 'number' && result.delay > 0
  } catch {
    return false
  }
}

/** 两次拨测都失败才判定 pin 连不通：单次失败可能只是瞬时抖动，误判要付出断掉在途连接的代价。 */
async function isPinUnreachable(pin: string): Promise<boolean> {
  return (
    !(await isReachable(AGY_NODE_PROVIDER_ID, pin)) &&
    !(await isReachable(AGY_NODE_PROVIDER_ID, pin))
  )
}

/** 按候选顺序找第一个连得通的节点；provider 列表读不到时候选没有可拨测的通道，视为都连不通。 */
async function findReachableCandidate(candidates: readonly string[]): Promise<LivenessWalk> {
  const providerOf = createLeafProviderResolver(await mihomoProxyProviders().catch(() => undefined))
  return findFirstAlive(
    candidates,
    async (node) => {
      const provider = providerOf(node)
      return provider !== undefined && (await isReachable(provider, node))
    },
    AGY_LIVENESS_CONCURRENCY
  )
}

export async function reviveAgyExit(round: AgyRound): Promise<AgyLivenessOutcome> {
  const { pinName, state } = round
  if (!pinName) {
    return 'no-pin'
  }
  if (!(await isPinUnreachable(pinName))) {
    return 'pin-alive'
  }

  const checkedAtMs = Date.now()
  if (!switchLimiter.canSwitch(checkedAtMs)) {
    await appendAppLog(
      `[SparkleAgyLiveness]: WARN pin ${pinName} unreachable, but ${AGY_LIVENESS_SWITCH_LIMIT} switches already happened within ${AGY_LIVENESS_SWITCH_WINDOW_MS / 60_000}min; keep it\n`
    )
    return 'rate-limited'
  }

  const candidates = pickLivenessCandidates({
    proxies: round.proxies,
    regionPriority: round.regionPriority,
    cache: round.cache,
    flags: state.flags,
    excluded: (name) => name === pinName || quarantine.has(name, checkedAtMs),
    nowMs: checkedAtMs
  })
  const walk = await findReachableCandidate(candidates)
  if (walk.alive === undefined) {
    await appendAppLog(
      `[SparkleAgyLiveness]: WARN pin ${pinName} unreachable, none of ${walk.tested} candidate(s) reachable; keep it\n`
    )
    return 'no-candidate'
  }

  const ordered = await convergeRoundProvider(round, walk.alive)
  const landed = await selectPin(round, ordered, walk.alive)
  if (landed !== walk.alive) {
    await appendAppLog(
      `[SparkleAgyLiveness]: WARN switching to ${walk.alive} failed; keep ${landed ?? 'none'}\n`
    )
    return 'switch-failed'
  }

  const switchedAtMs = Date.now()
  switchLimiter.record(switchedAtMs)
  quarantine.add(pinName, switchedAtMs)
  // 旧 pin 的超时累计与全灭退避不属于新出口；归零复测时间让下一拍就用真实 agy 请求给它定性。
  markAgyPinTentative(state)
  clearAgyRepairBackoff(state)
  state.lastPinCheckMs = 0
  await appendAppLog(
    `[SparkleAgyLiveness]: pin ${pinName} unreachable, switched to ${walk.alive} (tested ${walk.tested}); real agy check next\n`
  )
  // 切换前为保险同时留着旧的未验证 pin；现在组已经离开它，按新 pin 重新收敛，别让连不通的旧出口滞留在池里。
  await convergeRoundProvider(round)
  return 'switched'
}
