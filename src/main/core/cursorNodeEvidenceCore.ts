// [INPUT] cursorNodeEvidenceParse::CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceSchema (POS: 节点稳定度台账的数据结构与反序列化校验) ·
//         cursorNodeEvidenceScore::EVICTION_RETENTION_MS/SHORT_LIVED_UPTIME_MS/scoreNodeEvidence/rankByEvidence (POS: 节点稳定度台账的双尺度评分与排序纯逻辑) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME (POS: Sparkle 分组命名唯一出处) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] EvidenceLedger · NodeTally · DialBurstState · GroupLastRoute · ActivePoolPin · PendingConfirmedDead · PoolEvictionRecord · ScanPosition · EventWindow · EvidenceTier · NodeEvidence ·
//          BAD_RECENT_DAYS · DIAL_BURST_CAP_PER_WINDOW · EVICTION_FAILURE_WEIGHT · MIN_EVICTION_EVENTS_FOR_BAD · POST_SWITCH_SETTLE_GRACE_MS · SAME_NODE_REPIN_FALSE_EVICTION_MS · SHORT_LIVED_UPTIME_MS · SHORT_LIVED_EVICTION_WINDOW_MS · SHORT_LIVED_EVICTION_THRESHOLD · GOOD_MAX_FAILURE_RATE · SINGLE_FAILURE_BUCKET2_MAX_RATE ·
//          emptyEvidenceLedger · openEventWindow · recordCursorLogEvent · pruneEvidenceLedger · scoreNodeEvidence · rankByEvidence · parseEvidenceLedger
// [POS] 节点稳定度台账的状态与事件入账纯逻辑（v11）：把路由、拨号失败（30 秒单窗限额防并发端口放大误杀）、客户端断连（优先归属活跃的 `🎯 Cursor 专用` 防跨组串台，且切叶后 60 秒站稳期内静默丢弃防双向误伤）与稳定池钉住/强换事件写入按日/滚动窗台账，
//       强换同步计入按日三元组与近 72 小时短命标记（按真实在位时长 < 45 分钟核算），并自动撤销 30 秒内同节点立刻回钉的本机断网误报；提供裁剪与水位线，数据结构/校验由 cursorNodeEvidenceSchema、评分排序由 cursorNodeEvidenceScore 承担并由此统一对外导出。

import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import type {
  DialBurstState,
  EvidenceLedger,
  GroupLastRoute,
  NodeTally,
  PendingConfirmedDead,
  PoolEvictionRecord
} from './cursorNodeEvidenceSchema'
import { EVICTION_RETENTION_MS, SHORT_LIVED_UPTIME_MS } from './cursorNodeEvidenceScore'
import { CURSOR_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'

export {
  emptyEvidenceLedger,
  parseEvidenceLedger,
  type ActivePoolPin,
  type DialBurstState,
  type EvidenceLedger,
  type GroupLastRoute,
  type NodeTally,
  type PendingConfirmedDead,
  type PoolEvictionRecord,
  type ScanPosition
} from './cursorNodeEvidenceSchema'

export {
  BAD_RECENT_DAYS,
  EVICTION_FAILURE_WEIGHT,
  GOOD_MAX_FAILURE_RATE,
  MIN_EVICTION_EVENTS_FOR_BAD,
  rankByEvidence,
  scoreNodeEvidence,
  SHORT_LIVED_EVICTION_THRESHOLD,
  SHORT_LIVED_EVICTION_WINDOW_MS,
  SHORT_LIVED_UPTIME_MS,
  SINGLE_FAILURE_BUCKET2_MAX_RATE,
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
/** `pin lost on X, confirmed dead` 后 30 秒内未切走而立刻重新 `pinned X`，属于本机断网/清路由误报，撤销该次强换记账。 */
export const SAME_NODE_REPIN_FALSE_EVICTION_MS = 30_000
/** 切换出口后 60 秒站稳期（与 `CURSOR_HEALTH_SETTLE_MS` 对齐）：此窗口内到达的客户端断连既不冤枉接盘新节点，也不盲猜甩锅旧节点，静默丢弃。 */
export const POST_SWITCH_SETTLE_GRACE_MS = 60_000
/** 客户端侧断连（多会话同刻因同一次卡死一起 socket_reset）共用一个 30 秒去重键，一次卡死只记 1 次失败。 */
const CLIENT_DISCONNECT_KEY = '__cursor_client_disconnect__'

/** 一轮扫描接受的事件时间区间 `(floorMs, ceilingMs]`。 */
export interface EventWindow {
  readonly floorMs: number
  readonly ceilingMs: number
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
  return (day[node] ??= [0, 0, 0])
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

function recordPoolEviction(
  evictions: Record<string, PoolEvictionRecord[]>,
  node: string,
  atMs: number,
  shortLived: 0 | 1
): boolean {
  const list = (evictions[node] ??= [])
  const last = list[list.length - 1]
  if (last !== undefined && Math.abs(atMs - last[0]) < EVICTION_DEDUPE_MS) {
    return false
  }
  list.push([atMs, shortLived])
  return true
}

function rollbackPoolEviction(ledger: EvidenceLedger, pending: PendingConfirmedDead): void {
  const list = ledger.poolEvictions[pending.node]
  if (list) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i][0] === pending.atMs) {
        list.splice(i, 1)
        break
      }
    }
    if (list.length === 0) {
      delete ledger.poolEvictions[pending.node]
    }
  }
  const tally = ledger.days[dayKey(pending.atMs)]?.[pending.node]
  if (tally && tally[2] > 0) {
    tally[2] -= 1
  }
}

function isWithinAttributionWindow(route: GroupLastRoute, atMs: number): boolean {
  const age = atMs - route.atMs
  return age >= 0 && age <= ATTRIBUTION_WINDOW_MS
}

function isInPostSwitchSettleGrace(route: GroupLastRoute, atMs: number): boolean {
  return (
    route.switchedAtMs !== undefined &&
    atMs >= route.switchedAtMs &&
    atMs - route.switchedAtMs <= POST_SWITCH_SETTLE_GRACE_MS
  )
}

/**
 * 优先归属 120 秒内活跃的 `🎯 Cursor 专用`（隔离浏览器或外围轮询经 `🤖 OpenAI` 访问 `cursor.com` 导致的跨组串台）；
 * 仅当专组未启用/不活跃时，回退至其余分组中时间最新的活跃出口。若所选分组正处于切叶后 60 秒站稳期则返回 `undefined` 静默丢弃。
 */
function resolveClientDisconnectLeaf(
  lastRoute: Readonly<Record<string, GroupLastRoute>>,
  atMs: number
): string | undefined {
  const dedicated = lastRoute[CURSOR_DEDICATED_GROUP_NAME]
  let chosen: GroupLastRoute | undefined =
    dedicated && isWithinAttributionWindow(dedicated, atMs) ? dedicated : undefined
  if (!chosen) {
    for (const route of Object.values(lastRoute)) {
      if (isWithinAttributionWindow(route, atMs) && (!chosen || route.atMs > chosen.atMs)) {
        chosen = route
      }
    }
  }
  if (!chosen || isInPostSwitchSettleGrace(chosen, atMs)) {
    return undefined
  }
  return chosen.leaf
}

function updateGroupLastRoute(
  lastRoute: Record<string, GroupLastRoute>,
  group: string,
  leaf: string,
  atMs: number
): void {
  const previous = lastRoute[group]
  let switchedAtMs: number | undefined
  if (previous && previous.leaf !== leaf) {
    switchedAtMs = atMs
  } else if (
    previous?.switchedAtMs !== undefined &&
    atMs >= previous.switchedAtMs &&
    atMs - previous.switchedAtMs <= POST_SWITCH_SETTLE_GRACE_MS
  ) {
    switchedAtMs = previous.switchedAtMs
  }
  lastRoute[group] = {
    leaf,
    atMs,
    ...(switchedAtMs !== undefined ? { switchedAtMs } : {})
  }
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

  if (
    ledger.pendingConfirmedDead &&
    event.atMs - ledger.pendingConfirmedDead.atMs > SAME_NODE_REPIN_FALSE_EVICTION_MS
  ) {
    ledger.pendingConfirmedDead = undefined
  }

  if (event.kind === 'startup') {
    ledger.lastStartupAtMs = Math.max(ledger.lastStartupAtMs, event.atMs)
    ledger.activePoolPin = undefined
    ledger.pendingConfirmedDead = undefined
    return
  }

  if (event.kind === 'route') {
    const poolLeaf = originalNodeNameOf(event.leaf)
    const leaf = poolLeaf ?? event.leaf
    updateGroupLastRoute(ledger.lastRoute, event.group, leaf, event.atMs)
    tallyOf(ledger, event.atMs, leaf)[0] += 1
    if (poolLeaf && ledger.pendingConfirmedDead && poolLeaf !== ledger.pendingConfirmedDead.node) {
      ledger.pendingConfirmedDead = undefined
    }
    // 重启后若 cache.db 直接保留了固定节点，不会再输出 pinned 日志；用首条稳定池路由补全起算时间，且绝不覆盖已有在位起算。
    if (poolLeaf && !ledger.activePoolPin) {
      ledger.activePoolPin = { node: poolLeaf, atMs: event.atMs }
    }
    return
  }

  if (event.kind === 'pool-pin') {
    const leaf = originalNodeNameOf(event.node) ?? event.node
    const pending = ledger.pendingConfirmedDead
    if (
      pending &&
      pending.node === leaf &&
      event.atMs >= pending.atMs &&
      event.atMs - pending.atMs <= SAME_NODE_REPIN_FALSE_EVICTION_MS
    ) {
      rollbackPoolEviction(ledger, pending)
      ledger.activePoolPin = { node: leaf, atMs: pending.previousPinAtMs ?? event.atMs }
      ledger.pendingConfirmedDead = undefined
      return
    }
    ledger.pendingConfirmedDead = undefined
    if (ledger.activePoolPin?.node !== leaf) {
      ledger.activePoolPin = { node: leaf, atMs: event.atMs }
    }
    return
  }

  const inStartupGrace =
    ledger.lastStartupAtMs > 0 &&
    event.atMs >= ledger.lastStartupAtMs &&
    event.atMs - ledger.lastStartupAtMs <= STARTUP_GRACE_MS

  if (event.kind === 'pool-eviction') {
    const leaf = originalNodeNameOf(event.node) ?? event.node
    const nextLeaf = event.nextNode
      ? (originalNodeNameOf(event.nextNode) ?? event.nextNode)
      : undefined
    ledger.pendingConfirmedDead = undefined
    if (!inStartupGrace) {
      const pinned = ledger.activePoolPin
      const shortLived: 0 | 1 =
        pinned?.node === leaf &&
        event.atMs >= pinned.atMs &&
        event.atMs - pinned.atMs < SHORT_LIVED_UPTIME_MS
          ? 1
          : 0
      if (recordPoolEviction(ledger.poolEvictions, leaf, event.atMs, shortLived)) {
        tallyOf(ledger, event.atMs, leaf)[2] += 1
        if (event.confirmedDead && !nextLeaf) {
          ledger.pendingConfirmedDead = {
            node: leaf,
            atMs: event.atMs,
            ...(pinned?.node === leaf ? { previousPinAtMs: pinned.atMs } : {})
          }
        }
      }
    }
    if (nextLeaf) {
      updateGroupLastRoute(ledger.lastRoute, CURSOR_DEDICATED_GROUP_NAME, nextLeaf, event.atMs)
      ledger.activePoolPin = { node: nextLeaf, atMs: event.atMs }
    } else if (ledger.activePoolPin?.node === leaf) {
      ledger.activePoolPin = undefined
    }
    return
  }

  if (inStartupGrace) {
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
  for (const [node, records] of Object.entries(ledger.poolEvictions)) {
    const kept = records.filter(([atMs]) => atMs >= evictionFloor && atMs <= evictionCeiling)
    if (kept.length > 0) {
      ledger.poolEvictions[node] = kept
    } else {
      delete ledger.poolEvictions[node]
    }
  }
  if (
    ledger.pendingConfirmedDead &&
    nowMs - ledger.pendingConfirmedDead.atMs > SAME_NODE_REPIN_FALSE_EVICTION_MS
  ) {
    ledger.pendingConfirmedDead = undefined
  }
  for (const [group, route] of Object.entries(ledger.lastRoute)) {
    if (
      route.switchedAtMs !== undefined &&
      nowMs - route.switchedAtMs > POST_SWITCH_SETTLE_GRACE_MS
    ) {
      ledger.lastRoute[group] = { leaf: route.leaf, atMs: route.atMs }
    }
  }
  const minBucket = Math.floor((nowMs - FAILURE_DEDUPE_MS * 2) / FAILURE_DEDUPE_MS)
  for (const [node, state] of Object.entries(ledger.dialBurst)) {
    if (state[0] < minBucket) {
      delete ledger.dialBurst[node]
    }
  }
}
