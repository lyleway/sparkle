// [INPUT] 一轮巡检上下文 · mihomo provider 叶子拨测 · 巡检状态 · 本组拨号失败的旁证 ·
//         cursorProxyGroup::GEMINI_REACHABILITY_PROBE_URL (POS: Sparkle 分组名常量与判定谓词) ·
//         dedicatedLivenessCore::LIVENESS_*/createLogGate/createQuarantine/createSwitchLimiter/isExitDegraded (POS: 专用组存活层共用规则) ·
//         livenessWalkCore::findFirstAlive/LivenessWalk (POS: 按给定顺序找第一个活着的节点的纯编排) ·
//         sparkleAgyLogLines::formatGuardSwitchLog/formatGuardWarnLog/AgyGuardCause (POS: agy 出口换节点与守卫告警的日志行) ·
//         mihomoApi::mihomoProviderLeafDelay/mihomoProxyProviders (POS: mihomo 控制器访问层) ·
//         sparkleAgyLivenessCore::createLeafProviderResolver/pickLivenessCandidates (POS: agy 出口存活守卫的纯规则) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID (POS: agy provider 与分组配置) ·
//         sparkleAgyRound::AgyRound/convergeRoundProvider/isRoundCurrent/roundRejections/selectPin (POS: agy 一轮巡检上下文) ·
//         sparkleAgyState::clearAgyRepairBackoff/markAgyPinTentative (POS: agy 巡检状态持久化) ·
//         tcpDialFailureCore::TcpDialFailureWatch (POS: 内核「TCP 拨号失败」告警的纯解析与按组观察) ·
//         utils/bestEffortLog::bestEffortLog (POS: 永不 reject 的日志包装) · utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] reviveAgyExit · AgyLivenessOutcome
// [POS] agy 出口存活守卫：真实流量在 agy 出口上失败时，核实 pin 出了什么问题，换到连得通的节点。
// `🎯 agy 专用` 是粘性 select 组，内核不会替它换节点；定时复测靠官方 CLI 采样，既依赖探测账号登录、间隔又长，
// 出口坏了要等几十分钟甚至一直换不掉。守卫只用内核的单点拨测，不需要登录。出口有三种失效形态：
// 失联——pin 两次拨测都不通（协议层故障、服务器停摆）；降级——pin 连得通、真实流量却在大面积失败
// （对真实目标的选择性故障，通用地址的拨测测不出，失败条数是唯一证据）；卡死——pin 连得通、拨号也不失败，
// 真实请求却在握手 / 传输阶段持续失败（拨号告警看不见，证据只有请求自己在日志里留下的失败，由巡检判定后交给守卫），三种都换出口。
// 它只判断连通性，不替 Google 做地区定论：采纳的节点标记为「未验证」，下一拍的 pin 复测用真实 agy 请求定性，
// 被拒就由既有的修复路径接手。没有连得通的候选、或换出口的次数用完时留在原出口，什么都不动。

import { bestEffortLog } from '../utils/bestEffortLog'
import { appendAppLog } from '../utils/log'
import { GEMINI_REACHABILITY_PROBE_URL } from './cursorProxyGroup'
import {
  LIVENESS_CONCURRENCY,
  LIVENESS_LOG_INTERVAL_MS,
  LIVENESS_PROBE_TIMEOUT_MS,
  LIVENESS_QUARANTINE_MS,
  LIVENESS_SWITCH_LIMIT,
  LIVENESS_SWITCH_WINDOW_MS,
  createLogGate,
  createQuarantine,
  createSwitchLimiter,
  isExitDegraded
} from './dedicatedLivenessCore'
import { findFirstAlive, type LivenessWalk } from './livenessWalkCore'
import { mihomoProviderLeafDelay, mihomoProxyProviders } from './mihomoApi'
import { createLeafProviderResolver, pickLivenessCandidates } from './sparkleAgyLivenessCore'
import { formatGuardSwitchLog, formatGuardWarnLog, type AgyGuardCause } from './sparkleAgyLogLines'
import { AGY_NODE_PROVIDER_ID } from './sparkleAgyProviderCore'
import {
  convergeRoundProvider,
  isRoundCurrent,
  roundRejections,
  selectPin,
  type AgyRound
} from './sparkleAgyRound'
import { clearAgyRepairBackoff, markAgyPinTentative } from './sparkleAgyState'
import type { TcpDialFailureWatch } from './tcpDialFailureCore'

/**
 * - `no-pin`：组里没有选中节点，没有可核实的对象；
 * - `pin-reachable`：pin 连得通，真实流量也没有在它身上大面积失败，失败不是出口造成的，什么都不动；
 * - `rate-limited`：pin 失联、降级或卡死，但守卫在窗口内换出口的次数已用完；
 * - `no-candidate`：pin 失联、降级或卡死，候选也都连不通（常见于整网故障），留在原出口；
 * - `round-stale`：核实期间订阅被切走，本轮的节点清单作废，什么都不动；
 * - `switch-failed`：找到了连得通的候选，但控制器没能切过去；
 * - `switched`：已换到连得通的节点。
 */
export type AgyLivenessOutcome =
  | 'no-pin'
  | 'pin-reachable'
  | 'rate-limited'
  | 'no-candidate'
  | 'round-stale'
  | 'switch-failed'
  | 'switched'

/** 换出口的次数、被换下的出口与日志限速都只在本进程内记：守卫只在常驻进程里由内核告警驱动。 */
const switchLimiter = createSwitchLimiter(LIVENESS_SWITCH_LIMIT, LIVENESS_SWITCH_WINDOW_MS)
const quarantine = createQuarantine(LIVENESS_QUARANTINE_MS)
// 持续的故障每个冷却期都会得出同一个结论：同一结论的日志只在间隔内写一次。
const logGate = createLogGate(LIVENESS_LOG_INTERVAL_MS)
// 日志只用于诊断：写不出（磁盘满 / 权限）不能让换出口后的收敛跟着中断。
const writeLog = bestEffortLog(appendAppLog)

/** 经指定 provider 对单个节点拨测一次：有响应才算连得通（与 agy provider 体检同一目标）。 */
async function isReachable(provider: string, node: string): Promise<boolean> {
  try {
    const result = await mihomoProviderLeafDelay(
      provider,
      node,
      GEMINI_REACHABILITY_PROBE_URL,
      LIVENESS_PROBE_TIMEOUT_MS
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
    LIVENESS_CONCURRENCY
  )
}

async function warnOnce(outcome: AgyLivenessOutcome, detail: string): Promise<void> {
  if (logGate.allow(outcome, Date.now())) {
    await writeLog(formatGuardWarnLog(detail))
  }
}

/**
 * 核实 pin 并在它失联、降级或卡死时换出口。`stalled` 是巡检已经从真实请求的失败记录里判定出的卡死：
 * 证据就是请求自己，通用地址的拨测通过说明不了出口好，所以不再为它多测两次。
 */
export async function reviveAgyExit(
  round: AgyRound,
  failures: Pick<TcpDialFailureWatch, 'recentFailures'>,
  options: { stalled?: boolean } = {}
): Promise<AgyLivenessOutcome> {
  const { pinName, state } = round
  if (!pinName) {
    return 'no-pin'
  }
  const stalled = options.stalled === true
  const unreachable = !stalled && (await isPinUnreachable(pinName))
  const checkedAtMs = Date.now()
  // 失败条数只数这个 pin 上任以来的：之前的失败属于被换下的出口，算到新出口头上会把好出口也换掉。
  const degraded =
    !stalled &&
    !unreachable &&
    isExitDegraded(failures, checkedAtMs, state.pin?.sinceMs ?? checkedAtMs)
  if (!stalled && !unreachable && !degraded) {
    return 'pin-reachable'
  }
  const cause: AgyGuardCause = stalled
    ? 'stalling real requests'
    : unreachable
      ? 'unreachable'
      : 'failing real traffic'

  if (!switchLimiter.canSwitch(checkedAtMs)) {
    await warnOnce(
      'rate-limited',
      `pin ${pinName} ${cause}, but ${LIVENESS_SWITCH_LIMIT} switches already happened within ${LIVENESS_SWITCH_WINDOW_MS / 60_000}min; keep it`
    )
    return 'rate-limited'
  }

  const candidates = pickLivenessCandidates({
    proxies: round.proxies,
    regionPriority: round.regionPriority,
    cache: round.cache,
    rejections: roundRejections(round),
    excluded: (name) => name === pinName || quarantine.has(name, checkedAtMs),
    nowMs: checkedAtMs
  })
  const walk = await findReachableCandidate(candidates)
  if (walk.alive === undefined) {
    await warnOnce(
      'no-candidate',
      `pin ${pinName} ${cause}, none of ${walk.tested} candidate(s) reachable; keep it`
    )
    return 'no-candidate'
  }
  // 拨测跨了几十秒，期间订阅可能已被切走：用旧订阅的节点写 provider 会污染新配置。
  if (!(await isRoundCurrent(round))) {
    await warnOnce(
      'round-stale',
      `pin ${pinName} ${cause}, but the profile changed meanwhile; keep it`
    )
    return 'round-stale'
  }

  const ordered = await convergeRoundProvider(round, walk.alive)
  const landed = await selectPin(round, ordered, walk.alive)
  if (landed !== walk.alive) {
    await warnOnce('switch-failed', `switching to ${walk.alive} failed; keep ${landed ?? 'none'}`)
    return 'switch-failed'
  }

  const switchedAtMs = Date.now()
  switchLimiter.record(switchedAtMs)
  quarantine.add(pinName, switchedAtMs)
  // 旧 pin 的超时累计与全灭退避不属于新出口；归零复测时间让下一拍就用真实 agy 请求给它定性。
  markAgyPinTentative(state)
  clearAgyRepairBackoff(state)
  state.lastPinCheckMs = 0
  await writeLog(formatGuardSwitchLog(pinName, cause, walk.alive, walk.tested))
  // 切换前为保险同时留着旧的未验证 pin；现在组已经离开它，按新 pin 重新收敛，别让连不通的旧出口滞留在池里。
  await convergeRoundProvider(round)
  return 'switched'
}
