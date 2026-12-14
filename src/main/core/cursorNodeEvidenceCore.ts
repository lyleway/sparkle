// [INPUT] cursorNodeEvidenceParse::CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] EvidenceLedger · NodeTally · ScanPosition · EventWindow · EvidenceTier · NodeEvidence · emptyEvidenceLedger ·
//          openEventWindow · recordCursorLogEvent · pruneEvidenceLedger · scoreNodeEvidence · rankByEvidence ·
//          parseEvidenceLedger
// [POS] 节点稳定度台账的纯逻辑：把 Cursor 流量的「路由 / 拨号失败」事件按日累计到节点上，
// 再按半衰期加权成每个节点的失败率与分档，供稳定池挑座位时优先已被证明稳定的节点、排除已被证明不稳的节点。
//
// 为什么按「最近一次成功路由」归属失败：失败行只有最外层分组名，没有节点；成功路由行是拨号成功之后才打的，
// 所以某分组最近一次成功路由所在的节点，就是它此刻在用、也最可能拨号失败的节点。
//
// 为什么豁免内核启动后 60 秒内的失败：内核重启/装包重载会瞬间切断连接并产生集中拨号失败，与节点质量无关；
// 不做「多分组同时失败」豁免：同一出口常同时服务多个分组，单节点掉线即可触发多分组报错，反而会洗白坏节点。
// 为什么记时间水位线：日志服务会从头部原地裁剪核心日志，水位线让重读幂等；超前于时钟的水位线作废，防冻结台账。

import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import { originalNodeNameOf } from './cursorStablePoolCore'

const DAY_MS = 24 * 60 * 60_000
const ATTRIBUTION_WINDOW_MS = 120_000
const FAILURE_DEDUPE_MS = 30_000
const STARTUP_GRACE_MS = 60_000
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

export interface EvidenceLedger {
  readonly version: 4
  /** UTC 日期 → 订阅原名 → [成功路由数, 归属到该节点的失败连接数]。 */
  days: Record<string, Record<string, NodeTally>>
  /** 分组名 → 它最近一次成功路由的节点与时间，失败归属就看它。 */
  lastRoute: Record<string, { leaf: string; atMs: number }>
  /** 连接 → 最近一次记账的失败时间，用来合并同一连接的重复失败行。 */
  recentFailures: Record<string, number>
  /** 最近一次内核启动时间戳（毫秒）：之后 {@link STARTUP_GRACE_MS} 内的失败属于重启冲击，不记到节点头上。 */
  lastStartupAtMs: number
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
    version: 4,
    days: {},
    lastRoute: {},
    recentFailures: {},
    lastStartupAtMs: 0,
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
    ledger.lastStartupAtMs = Math.max(ledger.lastStartupAtMs, event.atMs)
    return
  }

  if (event.kind === 'route') {
    const leaf = originalNodeNameOf(event.leaf) ?? event.leaf
    ledger.lastRoute[event.group] = { leaf, atMs: event.atMs }
    tallyOf(ledger, event.atMs, leaf)[0] += 1
    return
  }

  if (
    ledger.lastStartupAtMs > 0 &&
    event.atMs >= ledger.lastStartupAtMs &&
    event.atMs - ledger.lastStartupAtMs <= STARTUP_GRACE_MS
  ) {
    return
  }

  const last = ledger.lastRoute[event.group]
  if (!last) {
    return
  }
  const age = event.atMs - last.atMs
  if (age < 0 || age > ATTRIBUTION_WINDOW_MS) {
    return
  }
  if (rememberConnectionFailure(ledger.recentFailures, event.connection, event.atMs)) {
    tallyOf(ledger, event.atMs, last.leaf)[1] += 1
  }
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

/** 落盘内容可能被截断或来自别的版本：任何一处对不上就整份当作没有，由核心日志重新回填。 */
export function parseEvidenceLedger(value: unknown): EvidenceLedger | undefined {
  if (!isRecord(value) || value.version !== 4) {
    return undefined
  }
  const { days, lastRoute, recentFailures, lastStartupAtMs, watermarkMs, scanned } = value
  const valid =
    isRecord(days) &&
    Object.values(days).every((nodes) => isRecord(nodes) && Object.values(nodes).every(isTally)) &&
    isRecord(lastRoute) &&
    Object.values(lastRoute).every(isRoute) &&
    isRecord(recentFailures) &&
    Object.values(recentFailures).every(isCount) &&
    isCount(lastStartupAtMs) &&
    isCount(watermarkMs) &&
    isRecord(scanned) &&
    Object.values(scanned).every(isScanPosition)
  return valid ? (value as unknown as EvidenceLedger) : undefined
}
