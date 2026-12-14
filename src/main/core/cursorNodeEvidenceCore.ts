// [INPUT] cursorNodeEvidenceParse::CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceScore::EVICTION_RETENTION_MS/scoreNodeEvidence/rankByEvidence (POS: 节点稳定度台账的评分与排序纯逻辑) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] EvidenceLedger · NodeTally · DialBurstState · ScanPosition · EventWindow · EvidenceTier · NodeEvidence ·
//          BAD_RECENT_DAYS · DIAL_BURST_CAP_PER_WINDOW · EVICTION_BAD_THRESHOLD · EVICTION_BAD_WINDOW_MS · GOOD_MAX_FAILURE_RATE ·
//          emptyEvidenceLedger · openEventWindow · recordCursorLogEvent · pruneEvidenceLedger · scoreNodeEvidence · rankByEvidence · parseEvidenceLedger
// [POS] 节点稳定度台账的状态与事件入账纯逻辑：把路由、拨号失败（30 秒单窗限额防并发端口放大误杀）、客户端断连与稳定池强换事件写入按日/滚动窗台账，并提供裁剪、水位线与反序列化校验；评分与排序由 cursorNodeEvidenceScore 承担并由此统一对外导出。

import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import { EVICTION_RETENTION_MS } from './cursorNodeEvidenceScore'
import { originalNodeNameOf } from './cursorStablePoolCore'

export {
  BAD_RECENT_DAYS,
  EVICTION_BAD_THRESHOLD,
  EVICTION_BAD_WINDOW_MS,
  GOOD_MAX_FAILURE_RATE,
  rankByEvidence,
  scoreNodeEvidence,
  type EvidenceTier,
  type NodeEvidence
} from './cursorNodeEvidenceScore'

const DAY_MS = 24 * 60 * 60_000
const ATTRIBUTION_WINDOW_MS = 120_000
const FAILURE_DEDUPE_MS = 30_000
const STARTUP_GRACE_MS = 60_000
const RETENTION_DAYS = 21
const FAILURE_MEMORY_PRUNE_SIZE = 128
const FUTURE_TOLERANCE_MS = 5 * 60_000
/** 单节点每个 30 秒突发窗最多记账的拨号失败数：防并发多端口把单次短时波动放大误杀，同时等于 bad 最低失败数不漏杀低流量坏节点。 */
export const DIAL_BURST_CAP_PER_WINDOW = 3
/** 同节点稳定池强换事件 5 分钟去重（合并 `confirmed dead` 与紧随其后的 `pinned Y (left X)`）。 */
const EVICTION_DEDUPE_MS = 5 * 60_000
/** 客户端侧断连（多会话同刻因同一次卡死一起 socket_reset）共用一个 30 秒去重键，一次卡死只记 1 次失败。 */
const CLIENT_DISCONNECT_KEY = '__cursor_client_disconnect__'

export type NodeTally = [routed: number, failed: number]
export type DialBurstState = [bucket: number, count: number]

/** 一份日志已经读到哪里，以及读它时文件开头长什么样。 */
export interface ScanPosition {
  /** 已消费的字节数，只落在换行之后。 */
  offset: number
  /** 文件开头的指纹：日志被从头部裁剪后开头必然不同，此时 offset 指向的已是别的内容，不能再信。 */
  head: string
}

export interface EvidenceLedger {
  readonly version: 7
  /** UTC 日期 → 订阅原名 → [成功路由数, 归属到该节点的失败连接数]。 */
  days: Record<string, Record<string, NodeTally>>
  /** 分组名 → 它最近一次成功路由的节点与时间，失败归属就看它。 */
  lastRoute: Record<string, { leaf: string; atMs: number }>
  /** 连接 → 最近一次记账的失败时间，用来合并同一连接的重复失败行。 */
  recentFailures: Record<string, number>
  /** 订阅原名 → 当前 30 秒突发窗 `[窗号, 已记账拨号失败数]`，避免并发多端口把单次闪断放大几十倍。 */
  dialBurst: Record<string, DialBurstState>
  /** 订阅原名 → 近 72 小时稳定池强制换出毫秒时间戳（5 分钟去重，供滚动 24h/72h 精确判定）。 */
  poolEvictions: Record<string, number[]>
  /** 最近一次内核启动时间戳（毫秒）：之后 {@link STARTUP_GRACE_MS} 内的失败属于重启冲击，不记到节点头上。 */
  lastStartupAtMs: number
  /** 已入账事件的最晚时间戳（毫秒）：不晚于它的事件都记过账，重读日志时据此跳过。 */
  watermarkMs: number
  /** 日志文件名 → 读取位置。 */
  scanned: Record<string, ScanPosition>
}

/** 一轮扫描接受的事件时间区间 `(floorMs, ceilingMs]`。 */
export interface EventWindow {
  readonly floorMs: number
  readonly ceilingMs: number
}

export function emptyEvidenceLedger(): EvidenceLedger {
  return {
    version: 7,
    days: {},
    lastRoute: {},
    recentFailures: {},
    dialBurst: {},
    poolEvictions: {},
    lastStartupAtMs: 0,
    watermarkMs: 0,
    scanned: {}
  }
}

/**
 * 开始一轮扫描时确定接受哪些事件：下沿是此刻的水位线，上沿只比时钟宽一点。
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

function allowDialBurst(
  memory: Record<string, DialBurstState>,
  leaf: string,
  atMs: number
): boolean {
  const bucket = Math.floor(atMs / FAILURE_DEDUPE_MS)
  const current = memory[leaf]
  if (!current || current[0] !== bucket) {
    memory[leaf] = [bucket, 1]
    return true
  }
  if (current[1] >= DIAL_BURST_CAP_PER_WINDOW) {
    return false
  }
  current[1] += 1
  return true
}

function recordPoolEviction(evictions: Record<string, number[]>, node: string, atMs: number): void {
  const list = (evictions[node] ??= [])
  const last = list[list.length - 1]
  if (last !== undefined && Math.abs(atMs - last) < EVICTION_DEDUPE_MS) {
    return
  }
  list.push(atMs)
}

function resolveClientDisconnectLeaf(
  lastRoute: Readonly<Record<string, { leaf: string; atMs: number }>>,
  atMs: number
): string | undefined {
  let bestLeaf: string | undefined
  let bestAt = -1
  for (const route of Object.values(lastRoute)) {
    const age = atMs - route.atMs
    if (age >= 0 && age <= ATTRIBUTION_WINDOW_MS && route.atMs > bestAt) {
      bestAt = route.atMs
      bestLeaf = route.leaf
    }
  }
  return bestLeaf
}

/**
 * 事件按时间顺序喂入；窗口之外的事件整条忽略：不晚于下沿的已记过账，晚于上沿的时间戳不可信。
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

  if (event.kind === 'pool-eviction') {
    const leaf = originalNodeNameOf(event.node) ?? event.node
    recordPoolEviction(ledger.poolEvictions, leaf, event.atMs)
    return
  }

  if (event.kind === 'client-disconnect') {
    const leaf = resolveClientDisconnectLeaf(ledger.lastRoute, event.atMs)
    if (
      leaf &&
      rememberConnectionFailure(ledger.recentFailures, CLIENT_DISCONNECT_KEY, event.atMs)
    ) {
      tallyOf(ledger, event.atMs, leaf)[1] += 1
    }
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
  if (
    rememberConnectionFailure(ledger.recentFailures, event.connection, event.atMs) &&
    allowDialBurst(ledger.dialBurst, last.leaf, event.atMs)
  ) {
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
  const evictionFloor = nowMs - EVICTION_RETENTION_MS
  const evictionCeiling = nowMs + FUTURE_TOLERANCE_MS
  for (const [node, times] of Object.entries(ledger.poolEvictions)) {
    const kept = times.filter((atMs) => atMs >= evictionFloor && atMs <= evictionCeiling)
    if (kept.length > 0) {
      ledger.poolEvictions[node] = kept
    } else {
      delete ledger.poolEvictions[node]
    }
  }
  const minBucket = Math.floor((nowMs - FAILURE_DEDUPE_MS * 2) / FAILURE_DEDUPE_MS)
  for (const [node, state] of Object.entries(ledger.dialBurst)) {
    if (state[0] < minBucket) {
      delete ledger.dialBurst[node]
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isTally = (value: unknown): value is NodeTally =>
  Array.isArray(value) && value.length === 2 && value.every(isCount)

const isTimestampList = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every(isCount)

const isRoute = (value: unknown): boolean =>
  isRecord(value) && typeof value.leaf === 'string' && isCount(value.atMs)

const isScanPosition = (value: unknown): value is ScanPosition =>
  isRecord(value) && isCount(value.offset) && typeof value.head === 'string'

/** 落盘内容可能被截断或来自别的版本：任何一处对不上就整份当作没有，由日志重新回填。 */
export function parseEvidenceLedger(value: unknown): EvidenceLedger | undefined {
  if (!isRecord(value) || value.version !== 7) {
    return undefined
  }
  const {
    days,
    lastRoute,
    recentFailures,
    dialBurst,
    poolEvictions,
    lastStartupAtMs,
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
    isRecord(dialBurst) &&
    Object.values(dialBurst).every(isTally) &&
    isRecord(poolEvictions) &&
    Object.values(poolEvictions).every(isTimestampList) &&
    isCount(lastStartupAtMs) &&
    isCount(watermarkMs) &&
    isRecord(scanned) &&
    Object.values(scanned).every(isScanPosition)
  return valid ? (value as unknown as EvidenceLedger) : undefined
}
