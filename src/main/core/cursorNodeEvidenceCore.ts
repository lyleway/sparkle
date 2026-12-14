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
// 不取时间窗里占多数的节点：节点出问题的时刻往往正是分组切换的时刻，窗口里节点混杂、没有多数，
// 多数法会恰好丢掉最该记账的失败。实测 120 秒窗口能归属 86% 的失败；超出窗口的失败（分组此前已空闲）不记账，
// 宁可少算也不乱算。
//
// 为什么台账自己记一条时间水位线：核心日志由服务在内核运行期间从头部原地裁剪，按字节位置续读会失准——
// 裁剪后保留下来的旧行会被整段重读，重复计入成功路由而失败被合并，失败率被稀释、坏节点可能被误判为稳定。
// 日志是追加写的，事件时间单调（实测乱序只有 0.019%、最多相差 263 毫秒），所以「不晚于水位线的事件已记过账」
// 让任何重读都是幂等的。水位线只在时间戳可信时才认：被错误时钟推到未来的水位线会把台账永久冻结，必须作废。
// 不碰 IO 与时钟，日志读取与落盘在 cursorNodeEvidenceStore。

import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import { originalNodeNameOf } from './cursorStablePoolCore'

const DAY_MS = 24 * 60 * 60_000
/** 失败发生前这么久之内的最近一次路由，才认定为失败时在用的节点。 */
const ATTRIBUTION_WINDOW_MS = 120_000
/** 同一条连接的拨号重试会连续打出多行；这个窗口内同一连接的失败只算一次。 */
const FAILURE_DEDUPE_MS = 30_000
/** 半衰期：节点的状况会变，一周前的记录权重减半。 */
const HALF_LIFE_DAYS = 7
/** 超过这个天数的日账直接丢弃，此时权重已不足 13%。 */
const RETENTION_DAYS = 21

/** Wilson 区间的置信水平（双侧 95%）：小样本给出宽区间，零失败时上界也不会塌成 0。 */
const WILSON_Z = 1.96
/** 失败率的置信上界不超过它才算「已证明稳定」：样本不够大时上界降不到这条线，自然证明不了。 */
const PROVEN_MAX_FAILURE_RATE = 0.002
/** 失败率的置信下界达到它才算「已证明不稳」：比稳定线高出数倍，偶发波动够不着。 */
const BAD_MIN_FAILURE_RATE = 0.005
/** 置信下界即使过线，失败也要攒够这么多次才判不稳：一两次失败可能只是网络抖动。 */
const MIN_FAILURES_FOR_BAD = 3
/** 失败记忆超过这个条数时顺手清掉已过期的项，免得台账无限增长。 */
const FAILURE_MEMORY_PRUNE_SIZE = 128
/** 日志时间戳允许比当前时钟超前这么多；再超前的事件不可信，不入账也不推水位线。 */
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
  readonly version: 2
  /** UTC 日期 → 订阅原名 → [成功路由数, 归属到该节点的失败连接数]。 */
  days: Record<string, Record<string, NodeTally>>
  /** 分组名 → 它最近一次成功路由的节点与时间，失败归属就看它。 */
  lastRoute: Record<string, { leaf: string; atMs: number }>
  /** 连接 → 最近一次记账的失败时间，用来合并同一连接的重复失败行。 */
  recentFailures: Record<string, number>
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
  return { version: 2, days: {}, lastRoute: {}, recentFailures: {}, watermarkMs: 0, scanned: {} }
}

/**
 * 开始一轮扫描时确定接受哪些事件：下沿是此刻的水位线，上沿只比时钟宽一点。下沿必须在扫描开始时定下来、
 * 整轮不变——同一毫秒里常有好几行（实测 2.6%），若随扫描推进，同一毫秒的后几行会被误当成已记过账。
 * 水位线已经超前于时钟，说明它是被错误的时钟推上去的：继续认它，真实事件全会被当成旧账，台账从此冻结，
 * 所以作废；代价只是之后若恰好又要重读被裁剪的日志，最近一小段可能重复入账一次。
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

function rememberFailure(ledger: EvidenceLedger, connection: string, atMs: number): boolean {
  const previous = ledger.recentFailures[connection]
  if (previous !== undefined && atMs - previous < FAILURE_DEDUPE_MS) {
    return false
  }
  ledger.recentFailures[connection] = atMs
  if (Object.keys(ledger.recentFailures).length > FAILURE_MEMORY_PRUNE_SIZE) {
    for (const [key, seenAt] of Object.entries(ledger.recentFailures)) {
      if (atMs - seenAt >= FAILURE_DEDUPE_MS) {
        delete ledger.recentFailures[key]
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

  if (event.kind === 'route') {
    const leaf = originalNodeNameOf(event.leaf) ?? event.leaf
    ledger.lastRoute[event.group] = { leaf, atMs: event.atMs }
    tallyOf(ledger, event.atMs, leaf)[0] += 1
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
  if (rememberFailure(ledger, event.connection, event.atMs)) {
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
  if (!isRecord(value) || value.version !== 2) {
    return undefined
  }
  const { days, lastRoute, recentFailures, watermarkMs, scanned } = value
  const valid =
    isRecord(days) &&
    Object.values(days).every((nodes) => isRecord(nodes) && Object.values(nodes).every(isTally)) &&
    isRecord(lastRoute) &&
    Object.values(lastRoute).every(isRoute) &&
    isRecord(recentFailures) &&
    Object.values(recentFailures).every(isCount) &&
    isCount(watermarkMs) &&
    isRecord(scanned) &&
    Object.values(scanned).every(isScanPosition)
  return valid ? (value as unknown as EvidenceLedger) : undefined
}
