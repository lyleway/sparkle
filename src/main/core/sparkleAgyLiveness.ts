// [INPUT] 一轮巡检上下文 · mihomo provider 叶子拨测 · 巡检状态 · 本组拨号失败的旁证 ·
//         cursorProxyGroup::GEMINI_REACHABILITY_PROBE_URL (POS: Sparkle 分组名常量与判定谓词) ·
//         dedicatedLivenessCore::LIVENESS_*/createLogGate/createQuarantine/createSwitchLimiter/isExitDegraded (POS: 专用组存活层共用规则) ·
//         livenessWalkCore::findFirstAlive/LivenessWalk (POS: 按给定顺序找第一个活着的节点的纯编排) ·
//         sparkleAgyLogLines::formatGuardSwitchLog/formatGuardWarnLog/AgyAdmissionBasis/AgyGuardCause (POS: agy 出口换节点与守卫告警的日志行) ·
//         mihomoApi::mihomoProviderLeafDelay/mihomoProxyProviders (POS: mihomo 控制器访问层) ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) ·
//         proxyTransportHealthView::getDegradedTransportNodeNamesSnapshot (POS: 全系统传输层宕机与物理入口熔断只读视图) ·
//         sparkleAgyLivenessCore::AGY_GUARD_VERIFY_BUDGET_MS/createLeafProviderResolver/pickLastResort/pickLivenessCandidates/LivenessCandidate (POS: agy 出口存活守卫的纯规则) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID/agyProxyName/AgyProxyRecord (POS: agy provider 与分组配置) ·
//         sparkleAgyRound::AgyRound/convergeRoundProvider/isRoundCurrent/roundRejections/selectPin (POS: agy 一轮巡检上下文) ·
//         sparkleAgyScan::scanCandidates (POS: agy 候选节点扫描) ·
//         sparkleAgyState::clearAgyRepairBackoff/markAgyPinTentative (POS: agy 巡检状态持久化) ·
//         tcpDialFailureCore::TcpDialFailureWatch (POS: 内核「TCP 拨号失败」告警的纯解析与按组观察) ·
//         utils/bestEffortLog::bestEffortLog (POS: 永不 reject 的日志包装) · utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] reviveAgyExit · AgyLivenessOutcome
// [POS] agy 出口存活守卫：真实流量在 agy 出口上失败时，核实 pin 出了什么问题，换到出口。
// `🎯 agy 专用` 是粘性 select 组，内核不会替它换节点；定时复测靠官方 CLI 采样，既依赖探测账号登录、间隔又长，
// 出口坏了要等几十分钟甚至一直换不掉。守卫用内核的单点拨测找「连得通」的节点。出口有三种失效形态：
// 失联——pin 两次拨测都不通（协议层故障、服务器停摆）；降级——pin 连得通、真实流量却在大面积失败
// （对真实目标的选择性故障，通用地址的拨测测不出，失败条数是唯一证据）；卡死——pin 连得通、拨号也不失败，
// 真实请求却在握手 / 传输阶段持续失败（拨号告警看不见，证据只有请求自己在日志里留下的失败，由巡检判定后交给守卫），三种都换出口。
// 连得通不等于 Google 认：只凭连通性挑出口，换到被拒地区的节点是实测里最常见的坏落点，用户得到的是一串 400。
// 所以守卫采纳出口有资格：只有被真实 agy 请求放行过的节点（缓存里有效的结论或实战台账）才直接接手（采纳后马上复测）；
// 连得通却没被放行过的，先用真实请求验证（走隐藏通道，线上出口不动），通过才采纳——验证与巡检的 pin 复测是同一种请求，不多耗额度。
// 验证出了明确的否定、却没有一个通过（验证手段是好的）就留在原出口，下一次触发接着验证没试过的节点，绝不把流量交给已知被拒的出口；
// 验证手段不可用（探测账号没登录之类）或一个明确结论也没出时，真实请求给不出依据，才只凭连得通硬换（优先这次验证没试过的节点），并在日志里标明是 `last-resort`。
// 没有连得通的候选、或换出口的次数用完时留在原出口，什么都不动。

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
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import { getDegradedTransportNodeNamesSnapshot } from './proxyTransportHealthView'
import {
  AGY_GUARD_VERIFY_BUDGET_MS,
  createLeafProviderResolver,
  pickLastResort,
  pickLivenessCandidates,
  type LivenessCandidate
} from './sparkleAgyLivenessCore'
import {
  formatGuardSwitchLog,
  formatGuardWarnLog,
  type AgyAdmissionBasis,
  type AgyGuardCause
} from './sparkleAgyLogLines'
import { AGY_NODE_PROVIDER_ID, agyProxyName, type AgyProxyRecord } from './sparkleAgyProviderCore'
import {
  convergeRoundProvider,
  isRoundCurrent,
  roundRejections,
  selectPin,
  type AgyRound
} from './sparkleAgyRound'
import { scanCandidates } from './sparkleAgyScan'
import { clearAgyRepairBackoff, markAgyPinTentative } from './sparkleAgyState'
import type { TcpDialFailureWatch } from './tcpDialFailureCore'

/**
 * - `no-pin`：组里没有选中节点，没有可核实的对象；
 * - `pin-reachable`：pin 连得通，真实流量也没有在它身上大面积失败，失败不是出口造成的，什么都不动；
 * - `rate-limited`：pin 失联、降级或卡死，但守卫在窗口内换出口的次数已用完；
 * - `no-candidate`：pin 失联、降级或卡死，候选也都连不通（常见于整网故障），留在原出口；
 * - `no-verified-candidate`：有连得通的候选，但真实 agy 请求验证出了被拒、却没有一个通过，留在原出口等下一次触发；
 * - `round-stale`：核实期间订阅被切走，本轮的节点清单作废，什么都不动；
 * - `switch-failed`：选定了出口，但控制器没能切过去；
 * - `switched`：已换到新的出口。
 */
export type AgyLivenessOutcome =
  | 'no-pin'
  | 'pin-reachable'
  | 'rate-limited'
  | 'no-candidate'
  | 'no-verified-candidate'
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

/** 守卫的决定：采纳哪个出口、依据是什么；或者一个能采纳的都没有（`probed` 是这次验证出了明确结论的节点数）。 */
type Admission =
  | { kind: 'admit'; name: string; basis: AgyAdmissionBasis }
  | { kind: 'refuse'; probed: number }

/**
 * 在连得通的候选里决定采纳谁（`alive` 是顺序上第一个连得通的，`walk` 是这次拨测）：
 * 被放行过的候选排在没被放行过的前面，所以第一个连得通的就是被放行过的时，直接接手，不必现测；
 * 否则连得通的候选都没被放行过，用真实 agy 请求按序验证，拿到第一个通过的就采纳。
 * 验证出了明确的否定、却没有一个通过：留在原出口。这个「不动」每次都往前推进——被判不可用的节点进了被拒记忆，
 * 下一次触发不会再验证它们；而一个明确结论也没有（探测手段不可用，或全是超时、取不到模型目录这类没结论），
 * 留下来不会让下一次触发多知道什么，只能凭连得通硬换（`pickLastResort`）。
 */
async function admit(
  round: AgyRound,
  candidates: readonly LivenessCandidate[],
  walk: LivenessWalk,
  alive: string
): Promise<Admission> {
  if (candidates.find((candidate) => candidate.name === alive)?.proven) {
    return { kind: 'admit', name: alive, basis: 'proven' }
  }
  const dead = new Set(walk.dead)
  const byName = new Map(round.proxies.map((proxy) => [agyProxyName(proxy), proxy] as const))
  const reachable = candidates
    .slice(0, walk.tested)
    .filter(({ name }) => !dead.has(name))
    .map(({ name }) => byName.get(name))
    .filter((proxy): proxy is AgyProxyRecord => proxy !== undefined)

  const verifyStartedMs = Date.now()
  const audit = await scanCandidates(round, reachable, verifyStartedMs + AGY_GUARD_VERIFY_BUDGET_MS)
  if (audit.usableNode !== null) {
    return { kind: 'admit', name: audit.usableNode, basis: 'verified' }
  }
  if (audit.probed > 0 && !audit.fatal) {
    return { kind: 'refuse', probed: audit.probed }
  }
  const fallback = pickLastResort(
    reachable,
    (proxy) =>
      (round.state.attempts.get(computeProxyNodeFingerprint(proxy)) ?? 0) >= verifyStartedMs
  )
  return fallback
    ? { kind: 'admit', name: agyProxyName(fallback), basis: 'last-resort' }
    : { kind: 'refuse', probed: audit.probed }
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
    proofs: state.proofs,
    attempted: state.attempts,
    excluded: (name) => name === pinName || quarantine.has(name, checkedAtMs),
    transportDegraded: getDegradedTransportNodeNamesSnapshot(checkedAtMs),
    nowMs: checkedAtMs
  })
  const walk = await findReachableCandidate(candidates.map(({ name }) => name))
  if (walk.alive === undefined) {
    await warnOnce(
      'no-candidate',
      `pin ${pinName} ${cause}, none of ${walk.tested} candidate(s) reachable; keep it`
    )
    return 'no-candidate'
  }
  const admission = await admit(round, candidates, walk, walk.alive)
  if (admission.kind === 'refuse') {
    await warnOnce(
      'no-verified-candidate',
      `pin ${pinName} ${cause}, reachable candidate(s) were rejected by real agy requests (${admission.probed} judged); keep it`
    )
    return 'no-verified-candidate'
  }
  // 拨测与验证跨了几十秒到一分多钟，期间订阅可能已被切走：用旧订阅的节点写 provider 会污染新配置。
  if (!(await isRoundCurrent(round))) {
    await warnOnce(
      'round-stale',
      `pin ${pinName} ${cause}, but the profile changed meanwhile; keep it`
    )
    return 'round-stale'
  }

  const ordered = await convergeRoundProvider(round, admission.name)
  const landed = await selectPin(round, ordered, admission.name)
  if (landed !== admission.name) {
    await warnOnce(
      'switch-failed',
      `switching to ${admission.name} failed; keep ${landed ?? 'none'}`
    )
    return 'switch-failed'
  }

  const switchedAtMs = Date.now()
  switchLimiter.record(switchedAtMs)
  quarantine.add(pinName, switchedAtMs)
  // 旧 pin 的超时累计与全灭退避不属于新出口。
  clearAgyRepairBackoff(state)
  if (admission.basis === 'verified') {
    // 采纳前刚被真实请求验证过：不是未验证出口，下一次复测按周期来，不为它再多发一个请求。
    state.lastPinCheckMs = switchedAtMs
  } else {
    // 只确认过连得通（或有过放行但已隔了一阵）：标记为未验证，归零复测时间让下一拍就用真实 agy 请求给它定性。
    markAgyPinTentative(state)
    state.lastPinCheckMs = 0
  }
  await writeLog(formatGuardSwitchLog(pinName, cause, admission.name, walk.tested, admission.basis))
  // 切换前为保险同时留着旧的未验证 pin；现在组已经离开它，按新 pin 重新收敛，别让连不通的旧出口滞留在池里。
  await convergeRoundProvider(round)
  return 'switched'
}
