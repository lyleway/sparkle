// [INPUT] 一轮巡检上下文 · agy 组操作 · 探测缓存 ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) ·
//         sparkleAgyEvidenceCore::AgyProductionVerdict (POS: agy 出口生产证据) ·
//         sparkleAgyGroupControl::probeSingleNode (POS: agy 组操作) ·
//         sparkleAgyProbeCache::saveSparkleAgyProbeCache (POS: agy 探测缓存读写) ·
//         sparkleAgyProbeCore::resolveProbeTimeoutMs/AgyAuditOutcome (POS: agy 巡检状态机) ·
//         sparkleAgyProbeSnapshot::syncAgyProbeSnapshot (POS: agy 展示快照) ·
//         sparkleAgyProviderCore::AgyProbeVerdict/AgyProxyRecord (POS: agy provider 与分组配置) ·
//         sparkleAgyReputation::recordAgyVerdict (POS: agy 节点声誉) ·
//         sparkleAgyRound::convergeRoundProvider/selectPin/AgyRound (POS: agy 一轮巡检上下文) ·
//         sparkleAgyState::clearAgyRepairBackoff/confirmAgyPin (POS: agy 巡检状态持久化) ·
//         systemPowerGuard::getSystemPowerEpoch/isPowerEpochStillValid (POS: 全局电源与网络就绪守卫) ·
//         utils/bestEffortLog::bestEffortLog (POS: 永不 reject 的日志包装) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] checkPin · keepPin · PinCheck
// [POS] pin 就地复测与保留：不切组、不关连接、不影响正在进行的会话。
// 复测结论写入探测缓存、实战台账与被拒记忆（出了定论即清除存活守卫采纳出口的「未验证」标记），出了定论就落盘缓存——
// 每一轮都从磁盘重读缓存，通过了却没落盘的复测等于没做，缓存有效期不会从它算起；
// 复测只是超时、而生产流量刚证明这个出口没问题时，这一轮不计入连续超时。
// 每次真实复测都留一行日志（结论、没出结论的原因、出口是否未验证、生产证据、连续无结论的轮数）：
// 事后要还原复测做了几次、几次没出结论、为什么没出结论，只能读它。

import { bestEffortLog } from '../utils/bestEffortLog'
import { appendAppLog } from '../utils/log'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import type { AgyProductionVerdict } from './sparkleAgyEvidenceCore'
import { probeSingleNode } from './sparkleAgyGroupControl'
import { saveSparkleAgyProbeCache } from './sparkleAgyProbeCache'
import { resolveProbeTimeoutMs, type AgyAuditOutcome } from './sparkleAgyProbeCore'
import { syncAgyProbeSnapshot } from './sparkleAgyProbeSnapshot'
import type { AgyProbeVerdict, AgyProxyRecord } from './sparkleAgyProviderCore'
import { recordAgyVerdict } from './sparkleAgyReputation'
import { convergeRoundProvider, selectPin, type AgyRound } from './sparkleAgyRound'
import { clearAgyRepairBackoff, confirmAgyPin } from './sparkleAgyState'
import { getSystemPowerEpoch, isPowerEpochStillValid } from './systemPowerGuard'

/**
 * pin 复测的探测超时：agy CLI 冷启动 + 模型排队可能超过 30s，给足 90s。
 * 慢 ≠ 坏；超时只记 unknown，不把节点判死。
 */
const PIN_PROBE_TIMEOUT_MS = 90_000

// 日志只用于诊断：写不出（磁盘满 / 权限）不能让复测的记账与后续修复跟着中断。
const writeLog = bestEffortLog(appendAppLog)

/**
 * pin 复测结论：
 * - `verdict`：探测出结论；null 表示没有 pin 可测；
 * - `fatal`：agy CLI 不可用（起不来 / 没登录），继续巡检没有意义，本轮放弃；
 * - `no-time`：离截止时间太近，没发探测（也就没有结论），留给下一次。
 */
export type PinCheck =
  | { kind: 'verdict'; verdict: AgyProbeVerdict | null }
  | { kind: 'fatal' }
  | { kind: 'no-time' }

/** 离截止时间太近、发不出一次有意义的探测时返回 undefined。 */
async function probePinOnce(
  pinName: string,
  deadlineAtMs: number
): Promise<AgyAuditOutcome | undefined> {
  const timeoutMs = resolveProbeTimeoutMs(PIN_PROBE_TIMEOUT_MS, deadlineAtMs, Date.now())
  return timeoutMs === undefined ? undefined : probeSingleNode(pinName, timeoutMs)
}

/** 400 可能是账号轮转造成的：同节点再确认一次，两次都 400 才认定节点被拒。 */
async function probePin(
  pinName: string,
  deadlineAtMs: number
): Promise<AgyAuditOutcome | undefined> {
  const first = await probePinOnce(pinName, deadlineAtMs)
  return first?.verdict === 'unusable' ? probePinOnce(pinName, deadlineAtMs) : first
}

/** 写入 pin 的复测结论：探测缓存，以及声誉（可用刷新实战台账，被拒记入被拒记忆并撤销放行）。 */
function recordPinOutcome(round: AgyRound, proxy: AgyProxyRecord, outcome: AgyAuditOutcome): void {
  const nowMs = Date.now()
  round.cache.set(computeProxyNodeFingerprint(proxy), {
    usable: outcome.verdict === 'usable',
    rttMs: outcome.rttMs,
    checkedAt: nowMs
  })
  recordAgyVerdict(round.state, proxy, outcome.verdict, nowMs)
}

/** 一次真实复测留一行：`tentative` 是复测时出口是否还没被真实请求定性，`streak` 是记账之后连续无结论的轮数。 */
async function logPinCheck(
  pinName: string,
  outcome: AgyAuditOutcome,
  context: { tentative: boolean; production: AgyProductionVerdict; streak: number }
): Promise<void> {
  const result = outcome.fatal ? 'fatal' : outcome.verdict
  const cause = outcome.cause ? ` cause=${outcome.cause}` : ''
  const { tentative, production, streak } = context
  await writeLog(
    `[SparkleAgyProbe]: pin check ${pinName} result=${result}${cause} rtt=${outcome.rttMs}ms tentative=${tentative ? 'yes' : 'no'} production=${production} streak=${streak}\n`
  )
}

/**
 * pin 就地复测；超时不复测，按轮次累计（上游整体变慢时不能反复把生产出口拖去扫一遍）。
 * 否决权只给含糊的超时：生产流量刚在这个出口上正常工作（`healthy`）时，探测超时只说明探测没跑通，累计清零；
 * 明确的 400 是 Google 对这个出口的直接回答，生产证据不能推翻它。
 */
export async function checkPin(
  round: AgyRound,
  production: AgyProductionVerdict,
  deadlineAtMs: number
): Promise<PinCheck> {
  const startEpoch = getSystemPowerEpoch()
  if (!isPowerEpochStillValid(startEpoch)) {
    return { kind: 'no-time' }
  }
  const { cache, proxies, pinName, pinProxy, state } = round
  if (!pinName || !pinProxy) {
    state.pinUnknownStreak = 0
    return { kind: 'verdict', verdict: null }
  }

  const outcome = await probePin(pinName, deadlineAtMs)
  if (!outcome || !isPowerEpochStillValid(startEpoch)) {
    return { kind: 'no-time' }
  }
  // 定论会清掉未验证标记，日志要记复测当时的样子。
  const tentative = state.pin?.tentative === true
  if (outcome.fatal) {
    await logPinCheck(pinName, outcome, { tentative, production, streak: state.pinUnknownStreak })
    return { kind: 'fatal' }
  }
  if (outcome.verdict !== 'unknown') {
    recordPinOutcome(round, pinProxy, outcome)
    // 真实 agy 请求给了定论：存活守卫采纳的出口到此不再是「只连得通」的未验证状态。
    confirmAgyPin(state)
    await saveSparkleAgyProbeCache(cache)
  }
  syncAgyProbeSnapshot(cache, proxies)
  state.pinUnknownStreak =
    outcome.verdict === 'unknown' && production !== 'healthy' ? state.pinUnknownStreak + 1 : 0
  await logPinCheck(pinName, outcome, { tentative, production, streak: state.pinUnknownStreak })
  return { kind: 'verdict', verdict: outcome.verdict }
}

/**
 * pin 没被判不可用：按缓存收敛 provider；只有实测可用才算恢复。
 * 仅超时一轮就清掉退避的话，紧随其后的 400 会绕过退避立刻再扫一遍。
 */
export async function keepPin(round: AgyRound, pinVerdict: AgyProbeVerdict | null): Promise<void> {
  const { state } = round
  const ordered = await convergeRoundProvider(round)
  await selectPin(round, ordered, round.pinName)
  if (pinVerdict !== 'usable') {
    return
  }
  clearAgyRepairBackoff(state)
  if (state.phase !== 'healthy') {
    await appendAppLog(
      `[SparkleAgyProbe]: pin ${round.pinName ?? 'n/a'} healthy again, pool=${ordered.length}\n`
    )
    state.phase = 'healthy'
  }
}
