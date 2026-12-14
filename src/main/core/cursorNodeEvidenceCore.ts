// [INPUT] cursorNodeEvidenceParse::CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] EvidenceLedger · NodeTally · ScanPosition · EventWindow · PendingFailure · OtherFailureRecord · EvidenceTier · NodeEvidence · emptyEvidenceLedger ·
//          openEventWindow · recordCursorLogEvent · flushPendingFailures · pruneEvidenceLedger · scoreNodeEvidence · rankByEvidence ·
//          parseEvidenceLedger
// [POS] 节点稳定度台账的纯逻辑：把 Cursor 流量的「路由 / 拨号失败」事件按日累计到节点上，
// 再按半衰期加权成每个节点的失败率与分档，供稳定池挑座位时优先已被证明稳定的节点、排除已被证明不稳的节点。
//
// 为什么按「最近一次成功路由」归属失败：失败行只有最外层分组名，没有节点；成功路由行是拨号成功之后才打的，
// 所以某分组最近一次成功路由所在的节点，就是它此刻在用、也最可能拨号失败的节点。
//
// 为什么失败要延迟 60 秒结算：系统性故障（内核重启/装包、上游或大网整体中断）会让多个代理组同时失败，
// 暂存 60 秒待前后 ±60 秒启动标记与其它组去重失败齐备后再结算，避免把无辜在位节点误判成 bad。
// 为什么记时间水位线：日志服务会从头部原地裁剪核心日志，水位线让重读幂等；超前于时钟的水位线作废，防冻结台账。

import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import { originalNodeNameOf } from './cursorStablePoolCore'

const DAY_MS = 24 * 60 * 60_000
const ATTRIBUTION_WINDOW_MS = 120_000
const FAILURE_DEDUPE_MS = 30_000
const SYSTEMIC_WINDOW_MS = 60_000
const STARTUP_DEDUPE_MS = 5_000
const SYSTEMIC_MIN_OTHER_FAILURES = 5
const SYSTEMIC_MIN_OTHER_GROUPS = 2
const HALF_LIFE_DAYS = 7
const RETENTION_DAYS = 21
const WILSON_Z = 1.96
const PROVEN_MAX_FAILURE_RATE = 0.002
const BAD_MIN_FAILURE_RATE = 0.005
const MIN_FAILURES_FOR_BAD = 3
const FAILURE_MEMORY_PRUNE_SIZE = 128
const FUTURE_TOLERANCE_MS = 5 * 60_000

export type NodeTally = [routed: number, failed: number]

/** 一份核心日志已经读到哪里，以及读它时文件开头长什么样。 */
export interface ScanPosition {
  /** 已消费的字节数，只落在换行之后。 */
  offset: number
  /** 文件开头的指纹：日志被从头部裁剪后开头必然不同，此时 offset 指向的已是别的内容，不能再信。 */
  head: string
}

export interface PendingFailure {
  readonly atMs: number
  readonly group: string
  readonly leaf: string
}

export interface OtherFailureRecord {
  readonly atMs: number
  readonly group: string
}

export interface EvidenceLedger {
  readonly version: 3
  /** UTC 日期 → 订阅原名 → [成功路由数, 归属到该节点的失败连接数]。 */
  days: Record<string, Record<string, NodeTally>>
  /** 分组名 → 它最近一次成功路由的节点与时间，失败归属就看它。 */
  lastRoute: Record<string, { leaf: string; atMs: number }>
  /** 连接 → 最近一次记账的失败时间，用来合并同一连接的重复失败行。 */
  recentFailures: Record<string, number>
  /** 其它目标连接 → 最近一次失败时间，用于对系统性旁证做同口径去重。 */
  recentOtherFailures: Record<string, number>
  /** 待过 ±60 秒系统性核验的 Cursor 失败。 */
  pendingFailures: PendingFailure[]
  /** 近期其它分组的去重失败，作为系统性故障旁证。 */
  otherFailures: OtherFailureRecord[]
  /** 近期内核启动时间戳，用于剔除重启/装包宽限窗内的失败。 */
  recentStartups: number[]
  /** 已入账事件的最晚时间戳（毫秒）：不晚于它的事件都记过账，重读日志时据此跳过。 */
  watermarkMs: number
  /** 核心日志文件名 → 读取位置。 */
  scanned: Record<string, ScanPosition>
}

/** 一轮扫描接受的事件时间区间 `(floorMs, ceilingMs]`。 */
export interface EventWindow {
  readonly floorMs: number
  readonly ceilingMs: number
}

/** `unknown` 是没有结论：没有记录、样本太少，或者失败率落在两条线之间。 */
export type EvidenceTier = 'proven' | 'unknown' | 'bad'

export interface NodeEvidence {
  readonly tier: EvidenceTier
  /** 半衰期加权后的失败率。 */
  readonly failureRate: number
  /** 半衰期加权后的尝试次数。 */
  readonly attempts: number
}

export function emptyEvidenceLedger(): EvidenceLedger {
  return {
    version: 3,
    days: {},
    lastRoute: {},
    recentFailures: {},
    recentOtherFailures: {},
    pendingFailures: [],
    otherFailures: [],
    recentStartups: [],
    watermarkMs: 0,
    scanned: {}
  }
}

/**
 * 开始一轮扫描时确定接受哪些事件：下沿是此刻的水位线，上沿只比时钟宽一点。下沿必须在扫描开始时定下来、
 * 整轮不变——同一毫秒里常有好几行，若随扫描推进，同一毫秒的后几行会被误当成已记过账。
 * 水位线已经超前于时钟时作废，避免错误时钟永久冻结台账。
 */
export function openEventWindow(ledger: EvidenceLedger, nowMs: number): EventWindow {
  const ceilingMs = nowMs + FUTURE_TOLERANCE_MS
  if (ledger.watermarkMs > ceilingMs) {
    ledger.watermarkMs = 0
  }
  return { floorMs: ledger.watermarkMs, ceilingMs }
}

const dayKey = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10)

function tallyOf(ledger: EvidenceLedger, atMs: number, node: string): NodeTally {
  const day = (ledger.days[dayKey(atMs)] ??= {})
  return (day[node] ??= [0, 0])
}

function rememberConnectionFailure(
  memory: Record<string, number>,
  connection: string,
  atMs: number
): boolean {
  const previous = memory[connection]
  if (previous !== undefined && atMs - previous < FAILURE_DEDUPE_MS) {
    return false
  }
  memory[connection] = atMs
  if (Object.keys(memory).length > FAILURE_MEMORY_PRUNE_SIZE) {
    for (const [key, seenAt] of Object.entries(memory)) {
      if (atMs - seenAt >= FAILURE_DEDUPE_MS) {
        delete memory[key]
      }
    }
  }
  return true
}

function isSystemicFailure(ledger: EvidenceLedger, failure: PendingFailure): boolean {
  if (
    ledger.recentStartups.some(
      (startedAt) => Math.abs(failure.atMs - startedAt) <= SYSTEMIC_WINDOW_MS
    )
  ) {
    return true
  }
  const otherGroups = new Set<string>()
  let otherCount = 0
  for (const record of ledger.otherFailures) {
    if (Math.abs(record.atMs - failure.atMs) > SYSTEMIC_WINDOW_MS) {
      continue
    }
    if (record.group !== failure.group) {
      otherCount += 1
      otherGroups.add(record.group)
    }
  }
  return otherCount >= SYSTEMIC_MIN_OTHER_FAILURES && otherGroups.size >= SYSTEMIC_MIN_OTHER_GROUPS
}

/** 结算所有已过 `+60 秒` 观察窗的待定失败，并裁剪不再需要的旁证窗口。 */
export function flushPendingFailures(ledger: EvidenceLedger, upToMs: number): void {
  const cutoffMs = upToMs - SYSTEMIC_WINDOW_MS
  if (ledger.pendingFailures.length > 0) {
    const remaining: PendingFailure[] = []
    for (const item of ledger.pendingFailures) {
      if (item.atMs > cutoffMs) {
        remaining.push(item)
        continue
      }
      if (!isSystemicFailure(ledger, item)) {
        tallyOf(ledger, item.atMs, item.leaf)[1] += 1
      }
    }
    ledger.pendingFailures = remaining
  }

  const oldestPendingMs = ledger.pendingFailures.reduce(
    (min, item) => Math.min(min, item.atMs),
    upToMs
  )
  const keepAfterMs = Math.min(oldestPendingMs, upToMs) - SYSTEMIC_WINDOW_MS
  if (ledger.otherFailures.length > 0 && ledger.otherFailures[0].atMs < keepAfterMs) {
    ledger.otherFailures = ledger.otherFailures.filter((item) => item.atMs >= keepAfterMs)
  }
  if (ledger.recentStartups.length > 0 && ledger.recentStartups[0] < keepAfterMs) {
    ledger.recentStartups = ledger.recentStartups.filter((startedAt) => startedAt >= keepAfterMs)
  }
}

/**
 * 事件按日志顺序喂入（日志是追加写的）；窗口之外的事件整条忽略：不晚于下沿的已记过账，晚于上沿的时间戳不可信。
 * 稳定池里的节点是订阅节点的内联副本，记账一律记回订阅原名。
 */
export function recordCursorLogEvent(
  ledger: EvidenceLedger,
  event: CursorLogEvent,
  window: EventWindow
): void {
  if (event.atMs <= window.floorMs || event.atMs > window.ceilingMs) {
    return
  }
  ledger.watermarkMs = Math.max(ledger.watermarkMs, event.atMs)

  if (event.kind === 'startup') {
    const lastStartup = ledger.recentStartups.at(-1)
    if (lastStartup === undefined || event.atMs - lastStartup >= STARTUP_DEDUPE_MS) {
      ledger.recentStartups.push(event.atMs)
    }
    flushPendingFailures(ledger, event.atMs)
    return
  }

  if (event.kind === 'other-failure') {
    if (rememberConnectionFailure(ledger.recentOtherFailures, event.connection, event.atMs)) {
      ledger.otherFailures.push({ atMs: event.atMs, group: event.group })
    }
    flushPendingFailures(ledger, event.atMs)
    return
  }

  if (event.kind === 'route') {
    const leaf = originalNodeNameOf(event.leaf) ?? event.leaf
    ledger.lastRoute[event.group] = { leaf, atMs: event.atMs }
    tallyOf(ledger, event.atMs, leaf)[0] += 1
    flushPendingFailures(ledger, event.atMs)
    return
  }

  const last = ledger.lastRoute[event.group]
  if (!last) {
    flushPendingFailures(ledger, event.atMs)
    return
  }
  const age = event.atMs - last.atMs
  if (age < 0 || age > ATTRIBUTION_WINDOW_MS) {
    flushPendingFailures(ledger, event.atMs)
    return
  }
  if (rememberConnectionFailure(ledger.recentFailures, event.connection, event.atMs)) {
    ledger.pendingFailures.push({ atMs: event.atMs, group: event.group, leaf: last.leaf })
  }
  flushPendingFailures(ledger, event.atMs)
}

export function pruneEvidenceLedger(ledger: EvidenceLedger, nowMs: number): void {
  const oldestDay = dayKey(nowMs - RETENTION_DAYS * DAY_MS)
  for (const day of Object.keys(ledger.days)) {
    if (day < oldestDay) {
      delete ledger.days[day]
    }
  }
}

function wilsonInterval(failures: number, attempts: number): [lower: number, upper: number] {
  if (attempts <= 0) {
    return [0, 1]
  }
  const rate = failures / attempts
  const squared = WILSON_Z ** 2
  const denominator = 1 + squared / attempts
  const center = rate + squared / (2 * attempts)
  const margin =
    WILSON_Z * Math.sqrt((rate * (1 - rate)) / attempts + squared / (4 * attempts ** 2))
  return [
    Math.max(0, (center - margin) / denominator),
    Math.min(1, (center + margin) / denominator)
  ]
}

function classify(attempts: number, failed: number): EvidenceTier {
  const [lower, upper] = wilsonInterval(failed, attempts)
  if (failed >= MIN_FAILURES_FOR_BAD && lower >= BAD_MIN_FAILURE_RATE) {
    return 'bad'
  }
  return upper <= PROVEN_MAX_FAILURE_RATE ? 'proven' : 'unknown'
}

/** 订阅原名 → 稳定度证据；从未出现在台账里的节点不在结果中（视同 unknown）。 */
export function scoreNodeEvidence(
  ledger: EvidenceLedger,
  nowMs: number
): ReadonlyMap<string, NodeEvidence> {
  const routed = new Map<string, number>()
  const failed = new Map<string, number>()
  for (const [day, nodes] of Object.entries(ledger.days)) {
    const ageDays = Math.max(0, (nowMs - Date.parse(`${day}T12:00:00Z`)) / DAY_MS)
    const weight = 0.5 ** (ageDays / HALF_LIFE_DAYS)
    for (const [node, [ok, bad]] of Object.entries(nodes)) {
      routed.set(node, (routed.get(node) ?? 0) + ok * weight)
      failed.set(node, (failed.get(node) ?? 0) + bad * weight)
    }
  }

  const scores = new Map<string, NodeEvidence>()
  for (const [node, ok] of routed) {
    const bad = failed.get(node) ?? 0
    const attempts = ok + bad
    const failureRate = attempts > 0 ? bad / attempts : 0
    scores.set(node, { tier: classify(attempts, bad), failureRate, attempts })
  }
  return scores
}

/**
 * 按稳定度证据重排座位候选：已被证明稳定的排最前，已被证明不稳的不进池，其余（含没有证据的）保持传入的相对顺序。
 * 没有证据的节点不惩罚：新节点没有机会攒记录，一律排除只会让池永远用老面孔。
 */
export function rankByEvidence(
  names: readonly string[],
  evidence: ReadonlyMap<string, NodeEvidence>
): string[] {
  const proven: string[] = []
  const rest: string[] = []
  for (const name of names) {
    const tier = evidence.get(name)?.tier
    if (tier === 'bad') {
      continue
    }
    ;(tier === 'proven' ? proven : rest).push(name)
  }
  return [...proven, ...rest]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isTally = (value: unknown): value is NodeTally =>
  Array.isArray(value) && value.length === 2 && value.every(isCount)

const isRoute = (value: unknown): boolean =>
  isRecord(value) && typeof value.leaf === 'string' && isCount(value.atMs)

const isScanPosition = (value: unknown): value is ScanPosition =>
  isRecord(value) && isCount(value.offset) && typeof value.head === 'string'

const isPendingFailure = (value: unknown): value is PendingFailure =>
  isRecord(value) &&
  isCount(value.atMs) &&
  typeof value.group === 'string' &&
  typeof value.leaf === 'string'

function parseOtherFailureRecord(value: unknown): value is OtherFailureRecord {
  return isRecord(value) && isCount(value.atMs) && typeof value.group === 'string'
}

/** 落盘内容可能被截断或来自别的版本：任何一处对不上就整份当作没有，由核心日志重新回填。 */
export function parseEvidenceLedger(value: unknown): EvidenceLedger | undefined {
  if (!isRecord(value) || value.version !== 3) {
    return undefined
  }
  const {
    days,
    lastRoute,
    recentFailures,
    recentOtherFailures,
    pendingFailures,
    otherFailures,
    recentStartups,
    watermarkMs,
    scanned
  } = value
  const valid =
    isRecord(days) &&
    Object.values(days).every((nodes) => isRecord(nodes) && Object.values(nodes).every(isTally)) &&
    isRecord(lastRoute) &&
    Object.values(lastRoute).every(isRoute) &&
    isRecord(recentFailures) &&
    Object.values(recentFailures).every(isCount) &&
    isRecord(recentOtherFailures) &&
    Object.values(recentOtherFailures).every(isCount) &&
    Array.isArray(pendingFailures) &&
    pendingFailures.every(isPendingFailure) &&
    Array.isArray(otherFailures) &&
    otherFailures.every(parseOtherFailureRecord) &&
    Array.isArray(recentStartups) &&
    recentStartups.every(isCount) &&
    isCount(watermarkMs) &&
    isRecord(scanned) &&
    Object.values(scanned).every(isScanPosition)
  return valid ? (value as unknown as EvidenceLedger) : undefined
}
