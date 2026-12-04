// [INPUT] 待巡检节点 · 已有缓存 · 依赖注入（单点探测 / 时钟） ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) ·
//         sparkleAgyProviderCore::agyProxyName/AgyNodeProbeRecord/AgyProbeVerdict/AgyProxyRecord (POS: agy provider 与分组配置) ·
//         sparkleAgyReputation::recordAgyVerdict/AgyVerdictMemory (POS: agy 节点声誉)
// [OUTPUT] runAgyAudit · shouldRepairAgyPin · shouldRetryTentativePin · isPinCheckDue · isTentativeRetryDue · isUpgradeScanDue · resolveAgyAuditBackoffMs · resolveProbeTimeoutMs · AGY_PIN_CHECK_INTERVAL_MS · AGY_TENTATIVE_RETRY_MS · AGY_UPGRADE_SCAN_INTERVAL_MS · AGY_DUTY_TICK_MS · AGY_HEADLESS_DEADLINE_MS · AGY_MIN_PROBE_TIMEOUT_MS · AGY_PIN_UNKNOWN_STREAK_LIMIT · AgyAuditOutcome · AgyInconclusiveCause · AgyAuditDeps · AgyAuditInput · AgyAuditResult
// [POS] agy 巡检状态机（纯编排，无 I/O）：决定哪些节点被测、何时中止、缓存如何演进，以及 pin 复测（含未验证出口无结论后的重试）与首选地区升级何时到期。
// I/O（单点探测、时钟）由调用方注入，便于用假探针验证「不可用不下结论 / 致命错误中止 / 预算超时」等分支。

import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import {
  agyProxyName,
  type AgyNodeProbeRecord,
  type AgyProbeVerdict,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import { recordAgyVerdict, type AgyVerdictMemory } from './sparkleAgyReputation'

/**
 * 没出结论（`unknown`）或探测手段不可用（`fatal`）的原因：写进日志，事后能分清同样是「没结论」的几种情形。
 * - `channel`：探测通道切不到这个节点（订阅里没有它、控制器不可用）；
 * - `cli-unavailable` / `not-signed-in` / `account-ineligible` / `probe-rejected`：agy CLI 起不来 / 探测账号没登录 /
 *   探测账号被 Google 拒绝使用（要先验证）/ CLI 拒绝了探测的调用方式；
 * - `token-refresh`：刷新登录令牌时出错，登录本身没被否定（出口连不上令牌端点，或 Google 瞬时故障）；
 * - `timeout`：探测超时；
 * - `http-<状态码>`：拿到了响应，但不是可定性的结论。
 */
export type AgyInconclusiveCause =
  | 'channel'
  | 'cli-unavailable'
  | 'not-signed-in'
  | 'account-ineligible'
  | 'probe-rejected'
  | 'token-refresh'
  | 'timeout'
  | `http-${number}`

export interface AgyAuditOutcome {
  verdict: AgyProbeVerdict
  rttMs: number
  /** 探测手段本身不可用（agy CLI 起不来、没登录、账号被拒绝使用、CLI 拒绝了探测的调用方式，或响应被判 `fatal`），继续巡检没有意义。 */
  fatal: boolean
  /** 没出结论或手段不可用时的原因；有结论（`usable` / `unusable`）时没有。 */
  cause?: AgyInconclusiveCause
}

export interface AgyAuditDeps {
  /** timeoutMs 已按截止时间收紧：探测不会拖过截止时间。 */
  probeNode: (nodeName: string, timeoutMs: number) => Promise<AgyAuditOutcome>
  now?: () => number
}

export interface AgyAuditInput {
  pending: readonly AgyProxyRecord[]
  cache: Map<string, AgyNodeProbeRecord>
  /** 整轮巡检预算；超时后剩余节点留待下一轮。 */
  budgetMs: number
  /** 单个节点探测的超时上限；慢 ≠ 坏，超时只记 unknown。 */
  probeTimeoutMs: number
  /** 绝对截止时间（ms）：剩余时间不够一次有意义的探测就不再开新的；省略表示不设限。 */
  deadlineAtMs?: number
  /** 修复扫描：拿到第一个 usable 就停，避免为了补全面把用户流量在更多候选节点之间来回拖。 */
  stopOnUsable?: boolean
  /** 本轮尝试过的节点（含超时这种不下结论的），供下一轮排序跳过、保证进度。 */
  attempted?: Map<string, number>
  /** 声誉记忆：探测判定出口可用的节点记进实战台账，判定不可用的记进被拒记忆并撤销台账（通过的探测不会抹掉被拒记忆）。 */
  reputation?: AgyVerdictMemory
}

export interface AgyAuditResult {
  probed: number
  usable: number
  aborted: boolean
  /** 因探测手段不可用而中止：一个节点也没测成，不代表池子里没有可用节点，也不是「全灭」。 */
  fatal: boolean
  /** 因截止时间到了而中止：没扫完候选，不代表池子里没有可用节点。 */
  outOfTime: boolean
  /** 本轮第一个判定可用的节点名；修复扫描用它作为最终选择。 */
  usableNode: string | null
}

/**
 * pin（当前钉住的节点）就地复测周期：只发 1 个最小请求（让 agy 回复 `OK`）、不切组、不断流。
 * 可用缓存 TTL 是 12h（sparkleAgyProbeCache），30 分钟一轮已有 24 倍余量；
 * 5 分钟一轮纯属浪费官方账号配额（实测 6.9k input/次）。
 */
export const AGY_PIN_CHECK_INTERVAL_MS = 30 * 60 * 1000

/** 常驻进程里「到期巡检」的节拍：每拍只读日志和状态（毫秒级），真正发探测请求的节奏由各自的到期时间决定。 */
export const AGY_DUTY_TICK_MS = 60 * 1000

/**
 * 无头调度进程从启动起必须收尾的时限：调度间隔 5 分钟，进程要在下一次被唤起之前退出，
 * 来不及的步骤留给下一次（状态落盘，不会丢）。
 */
export const AGY_HEADLESS_DEADLINE_MS = 210 * 1000

/** 低于这个时长的超时没有意义：CLI 冷启动加一次模型请求都跑不完，宁可不发。 */
export const AGY_MIN_PROBE_TIMEOUT_MS = 30 * 1000

/**
 * 一次探测在截止时间约束下能用的超时：不超过上限，也不超过截止前剩下的时间；
 * 剩下的时间不够一次有意义的探测时返回 undefined，调用方不发。
 */
export function resolveProbeTimeoutMs(
  limitMs: number,
  deadlineAtMs: number,
  nowMs: number
): number | undefined {
  const timeoutMs = Math.min(limitMs, deadlineAtMs - nowMs)
  return timeoutMs >= AGY_MIN_PROBE_TIMEOUT_MS ? timeoutMs : undefined
}

/** 距上次复测已满一个周期；系统时钟被回拨时按到期处理，不能因此永远不复测。 */
export function isPinCheckDue(lastCheckMs: number, nowMs: number): boolean {
  return nowMs < lastCheckMs || nowMs - lastCheckMs >= AGY_PIN_CHECK_INTERVAL_MS
}

/**
 * 存活守卫刚采纳、还没被真实请求定性的出口，复测没出结论时的重试间隔：
 * 它从没验证过，没有「已知可用」的底子，不该空等满一个复测周期才再测一次。
 */
export const AGY_TENTATIVE_RETRY_MS = 60 * 1000

/** 待办的重试到期了（0 = 没有待办）。 */
export function isTentativeRetryDue(retryAtMs: number, nowMs: number): boolean {
  return retryAtMs > 0 && nowMs >= retryAtMs
}

/** 首选地区升级扫描的最小间隔：pin 健康时没有换出口的紧迫性，而每次扫描都让官方 agy CLI 真实发请求、耗官方账号配额。 */
export const AGY_UPGRADE_SCAN_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 距上次升级扫描已满一个周期；时钟被回拨或从未扫描过（0）都按到期处理。 */
export function isUpgradeScanDue(lastScanMs: number, nowMs: number): boolean {
  return nowMs < lastScanMs || nowMs - lastScanMs >= AGY_UPGRADE_SCAN_INTERVAL_MS
}

/** pin 连续超时的容忍轮数：一次超时可能只是模型排队 / 上游整体变慢，连续两轮才认为出口不能用。 */
export const AGY_PIN_UNKNOWN_STREAK_LIMIT = 2

/**
 * pin 就地复测之后的处置：
 * - 明确 400 → 立即修复（此前已同节点复测一次排除账号轮转）；
 * - 没有 pin（组未生成 / 节点已从候选池消失）→ 立即修复；
 * - 超时 → 先累计轮次，连续 N 轮才修复，避免上游整体变慢时反复把生产出口拖去扫一遍；
 * - usable / fatal → 不修复（fatal 由调用方直接返回）。
 */
export function shouldRepairAgyPin(input: {
  pinVerdict: AgyProbeVerdict | null
  unknownStreak: number
}): boolean {
  if (input.pinVerdict === null || input.pinVerdict === 'unusable') {
    return true
  }
  if (input.pinVerdict === 'unknown') {
    return input.unknownStreak >= AGY_PIN_UNKNOWN_STREAK_LIMIT
  }
  return false
}

/**
 * 复测没出结论、出口又是刚采纳还没被真实请求定性的：一分钟后再测一次，而不是等满一个复测周期。
 * 只在连续无结论的轮数已累计（`> 0`，被生产证据否决的那轮不计）、又还没到修复门槛时重试：
 * 到了门槛就由 `shouldRepairAgyPin` 接手，所以重试至多一次，不会空转；已验证的 pin 照旧按周期复测。
 */
export function shouldRetryTentativePin(input: {
  pinVerdict: AgyProbeVerdict | null
  tentative: boolean
  unknownStreak: number
}): boolean {
  return (
    input.tentative &&
    input.pinVerdict === 'unknown' &&
    input.unknownStreak > 0 &&
    input.unknownStreak < AGY_PIN_UNKNOWN_STREAK_LIMIT
  )
}

/**
 * 连续"全灭"轮次的退避：实测 Google 的拒绝是带冷却窗口的，
 * 越密集重试窗口越长，所以全灭后要主动拉长下一轮间隔（1×/2×/3× 封顶）。
 */
export function resolveAgyAuditBackoffMs(
  intervalMs: number,
  consecutiveEmptyRounds: number
): number {
  const multiplier = Math.min(Math.max(consecutiveEmptyRounds, 0), 3)
  return intervalMs * multiplier
}

export async function runAgyAudit(
  input: AgyAuditInput,
  deps: AgyAuditDeps
): Promise<AgyAuditResult> {
  const now = deps.now ?? Date.now
  const startedAt = now()
  let probed = 0
  let usable = 0
  let usableNode: string | null = null

  const aborted = (reason: { outOfTime?: true; fatal?: true }): AgyAuditResult => ({
    probed,
    usable,
    aborted: true,
    outOfTime: reason.outOfTime === true,
    fatal: reason.fatal === true,
    usableNode
  })

  for (const proxy of input.pending) {
    if (now() - startedAt > input.budgetMs) {
      return aborted({})
    }
    const timeoutMs = resolveProbeTimeoutMs(
      input.probeTimeoutMs,
      input.deadlineAtMs ?? Number.POSITIVE_INFINITY,
      now()
    )
    if (timeoutMs === undefined) {
      return aborted({ outOfTime: true })
    }

    const name = agyProxyName(proxy)
    const fingerprint = computeProxyNodeFingerprint(proxy)
    const attemptedAtMs = now()
    const outcome = await deps.probeNode(name, timeoutMs)
    // 探测手段不可用时这个节点并没被测：记进「已试」会让下一轮的排序把它排到后面，手段修好后反而先测别的。
    if (outcome.fatal) {
      return aborted({ fatal: true })
    }
    input.attempted?.set(fingerprint, attemptedAtMs)
    // 超时等无法定性的结果不写缓存，避免把健康节点误判成不可用。
    if (outcome.verdict === 'unknown') {
      continue
    }

    const judgedAtMs = now()
    input.cache.set(fingerprint, {
      usable: outcome.verdict === 'usable',
      rttMs: outcome.rttMs,
      checkedAt: judgedAtMs
    })
    if (input.reputation) {
      recordAgyVerdict(input.reputation, proxy, outcome.verdict, judgedAtMs)
    }
    probed += 1
    if (outcome.verdict === 'usable') {
      usable += 1
      usableNode = name
      if (input.stopOnUsable) {
        break
      }
    }
  }

  return { probed, usable, aborted: false, outOfTime: false, fatal: false, usableNode }
}
