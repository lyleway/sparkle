// [INPUT] cursorNodeEvidenceDisconnect (POS: 真实客户端孤立断连的跨节点免责与联合去重纯逻辑) ·
//         cursorNodeEvidenceParse::CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceRoute::ATTRIBUTION_WINDOW_MS/POST_SWITCH_SETTLE_GRACE_MS/resolveClientDisconnectLeaf/updateGroupLastRoute/pruneExpiredRouteGrace (POS: 分组路由追踪与客户端断连归属纯逻辑) ·
//         cursorNodeEvidenceSchema (POS: 节点稳定度台账的数据结构与反序列化校验) ·
//         cursorNodeEvidenceScore::EVICTION_RETENTION_MS/SHORT_LIVED_UPTIME_MS/scoreNodeEvidence/isSolidEvidence/isHealthyReplacementEvidence/rankByEvidence (POS: 节点稳定度台账的双尺度评分与排序纯逻辑) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_DEDICATED_GROUP_NAMES/isCursorDedicatedGroupName/SINGLE_CURSOR_DEDICATED_GROUP_NAME (POS: Sparkle 分组命名唯一出处) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] EvidenceLedger · NodeTally · DialBurstState · GroupLastRoute · ActivePoolPin · PendingConfirmedDead · PendingProbeEviction · PoolEvictionRecord · RecentClientDisconnect · ScanPosition · EventWindow · EvidenceTier · NodeEvidence ·
//          BAD_RECENT_DAYS · CORRELATED_DISCONNECT_WINDOW_MS · DIAL_BURST_CAP_PER_WINDOW · EVICTION_FAILURE_WEIGHT · MIN_EVICTION_EVENTS_FOR_BAD · POST_SWITCH_SETTLE_GRACE_MS · EVICTION_CORROBORATION_WINDOW_MS · SAME_NODE_REPIN_FALSE_EVICTION_MS · SHORT_LIVED_UPTIME_MS · SHORT_LIVED_EVICTION_WINDOW_MS · SHORT_LIVED_EVICTION_THRESHOLD · DAILY_EVICTION_THRESHOLD · SOLID_MAX_EVICTIONS_72H · ISOLATED_DISCONNECT_RETIRE_THRESHOLD · ISOLATED_DISCONNECT_DEGRADED_THRESHOLD · GOOD_MAX_FAILURE_RATE · SINGLE_FAILURE_BUCKET2_MAX_RATE ·
//          emptyEvidenceLedger · openEventWindow · recordCursorLogEvent · pruneEvidenceLedger · scoreNodeEvidence · isSolidEvidence · isHealthyReplacementEvidence · rankByEvidence · parseEvidenceLedger
// [POS] 节点稳定度台账的状态与事件入账纯逻辑（v14）：把路由、拨号失败（30 秒单窗限额防并发端口放大误杀）、客户端断连（委托 cursorNodeEvidenceRoute 按组隔离并守卫 60 秒切叶站稳期，委托 cursorNodeEvidenceDisconnect 记录 ±60 秒跨节点群体波动免责且与强换 5 分钟联合去重的单节点孤立真实业务断连）与稳定池钉住/强换事件写入按日/滚动窗台账；
//       长寿（≥45 分钟）且前后 60 秒无真实业务故障佐证的纯探针强换先按 1x 轻权记账并挂 60 秒后验佐证窗，窗口内若本组出现真实断连或该节点拨号失败自动补升为 10x 重罚（绝不冤枉新节点），短命强换与 degraded switch 无条件计 10x；自动撤销 30 秒内同组同节点立刻回钉的本机断网误报；统一转出 schema 与 score 入口。

import {
  noteCorrelatedClientDisconnect,
  pruneClientDisconnects,
  recordIsolatedClientDisconnect,
  removeNearbyClientDisconnects
} from './cursorNodeEvidenceDisconnect'
import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import {
  ATTRIBUTION_WINDOW_MS,
  POST_SWITCH_SETTLE_GRACE_MS,
  pruneExpiredRouteGrace,
  resolveClientDisconnectLeaf,
  updateGroupLastRoute
} from './cursorNodeEvidenceRoute'
import type {
  DialBurstState,
  EvidenceLedger,
  NodeTally,
  PendingConfirmedDead,
  PoolEvictionRecord
} from './cursorNodeEvidenceSchema'
import { EVICTION_RETENTION_MS, SHORT_LIVED_UPTIME_MS } from './cursorNodeEvidenceScore'
import {
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAMES,
  isCursorDedicatedGroupName,
  SINGLE_CURSOR_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'

export { CORRELATED_DISCONNECT_WINDOW_MS } from './cursorNodeEvidenceDisconnect'
export { POST_SWITCH_SETTLE_GRACE_MS } from './cursorNodeEvidenceRoute'

export {
  emptyEvidenceLedger,
  parseEvidenceLedger,
  type ActivePoolPin,
  type DialBurstState,
  type EvidenceLedger,
  type GroupLastRoute,
  type NodeTally,
  type PendingConfirmedDead,
  type PendingProbeEviction,
  type PoolEvictionRecord,
  type RecentClientDisconnect,
  type ScanPosition
} from './cursorNodeEvidenceSchema'

export {
  BAD_RECENT_DAYS,
  DAILY_EVICTION_THRESHOLD,
  EVICTION_FAILURE_WEIGHT,
  GOOD_MAX_FAILURE_RATE,
  isHealthyReplacementEvidence,
  ISOLATED_DISCONNECT_DEGRADED_THRESHOLD,
  ISOLATED_DISCONNECT_RETIRE_THRESHOLD,
  isSolidEvidence,
  MIN_EVICTION_EVENTS_FOR_BAD,
  rankByEvidence,
  scoreNodeEvidence,
  SHORT_LIVED_EVICTION_THRESHOLD,
  SHORT_LIVED_EVICTION_WINDOW_MS,
  SHORT_LIVED_UPTIME_MS,
  SINGLE_FAILURE_BUCKET2_MAX_RATE,
  SOLID_MAX_EVICTIONS_72H,
  type EvidenceTier,
  type NodeEvidence
} from './cursorNodeEvidenceScore'

const DAY_MS = 24 * 60 * 60_000
const FAILURE_DEDUPE_MS = 30_000
const STARTUP_GRACE_MS = 60_000
const RETENTION_DAYS = 21
const FAILURE_MEMORY_PRUNE_SIZE = 128
const FUTURE_TOLERANCE_MS = 5 * 60_000
/** 单节点每个 30 秒突发窗最多记账 1 次拨号失败：把同一场闪断里并发多端口重试收口为 1 次独立故障，防止单次偶发闪断凑够多次失败误杀新节点。 */
export const DIAL_BURST_CAP_PER_WINDOW = 1
/** 同节点稳定池强换事件 5 分钟去重（合并 `confirmed dead` 与紧随其后的 `pinned Y (left X)`）。 */
const EVICTION_DEDUPE_MS = 5 * 60_000
/** `pin lost on X, confirmed dead` 后 30 秒内未切走而立刻重新 `pinned X`，属于本机断网/清路由误报，撤销该次强换记账。 */
export const SAME_NODE_REPIN_FALSE_EVICTION_MS = 30_000
/** 长寿纯探针强换的前后真实业务佐证窗口（±60 秒，与切叶站稳期对齐）：窗口内有真实断连或拨号失败即从 1x 升级为 10x 重罚。 */
export const EVICTION_CORROBORATION_WINDOW_MS = POST_SWITCH_SETTLE_GRACE_MS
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

function rollbackPoolEviction(
  ledger: EvidenceLedger,
  pinGroup: string,
  pending: PendingConfirmedDead
): void {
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
  const probe = ledger.pendingProbeEvictions[pinGroup]
  const wasUnescalatedLight =
    probe !== undefined &&
    probe.node === pending.node &&
    probe.atMs === pending.atMs &&
    !probe.escalated
  if (probe && probe.node === pending.node && probe.atMs === pending.atMs) {
    delete ledger.pendingProbeEvictions[pinGroup]
  }
  const tally = ledger.days[dayKey(pending.atMs)]?.[pending.node]
  if (!tally) {
    return
  }
  if (wasUnescalatedLight) {
    if (tally[1] > 0) {
      tally[1] -= 1
    }
  } else if (tally[2] > 0) {
    tally[2] -= 1
  }
}

function hasRecentNodeFailure(ledger: EvidenceLedger, node: string, atMs: number): boolean {
  const lastFailAt = ledger.lastNodeFailureAtMs[node]
  return (
    lastFailAt !== undefined &&
    atMs >= lastFailAt &&
    atMs - lastFailAt <= EVICTION_CORROBORATION_WINDOW_MS
  )
}

function escalatePendingProbeEviction(
  ledger: EvidenceLedger,
  group: string,
  atMs: number,
  node?: string
): string | undefined {
  const pending = ledger.pendingProbeEvictions[group]
  if (!pending) {
    return undefined
  }
  if (atMs < pending.atMs || atMs - pending.atMs > EVICTION_CORROBORATION_WINDOW_MS) {
    return undefined
  }
  if (node && pending.node !== node) {
    return undefined
  }
  if (!pending.escalated) {
    const tally = tallyOf(ledger, pending.atMs, pending.node)
    if (tally[1] > 0) {
      tally[1] -= 1
    }
    tally[2] += 1
    pending.escalated = true
  }
  return pending.node
}

function tryEscalateDisconnectEviction(
  ledger: EvidenceLedger,
  atMs: number,
  group?: string
): string | undefined {
  if (group) {
    return escalatePendingProbeEviction(ledger, group, atMs)
  }
  for (const candidateGroup of [
    ...CURSOR_DEDICATED_GROUP_NAMES,
    SINGLE_CURSOR_DEDICATED_GROUP_NAME
  ]) {
    const escalatedNode = escalatePendingProbeEviction(ledger, candidateGroup, atMs)
    if (escalatedNode) {
      return escalatedNode
    }
  }
  return undefined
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

  for (const [group, pending] of Object.entries(ledger.pendingConfirmedDeads)) {
    if (event.atMs - pending.atMs > SAME_NODE_REPIN_FALSE_EVICTION_MS) {
      delete ledger.pendingConfirmedDeads[group]
    }
  }
  for (const [group, pending] of Object.entries(ledger.pendingProbeEvictions)) {
    if (event.atMs - pending.atMs > EVICTION_CORROBORATION_WINDOW_MS) {
      delete ledger.pendingProbeEvictions[group]
    }
  }

  if (event.kind === 'startup') {
    ledger.lastStartupAtMs = Math.max(ledger.lastStartupAtMs, event.atMs)
    ledger.activePoolPins = {}
    ledger.pendingConfirmedDeads = {}
    ledger.pendingProbeEvictions = {}
    ledger.recentClientDisconnects = []
    return
  }

  if (event.kind === 'route') {
    const poolLeaf = originalNodeNameOf(event.leaf)
    const leaf = poolLeaf ?? event.leaf
    updateGroupLastRoute(ledger.lastRoute, event.group, leaf, event.atMs)
    tallyOf(ledger, event.atMs, leaf)[0] += 1
    const pinGroup = isCursorDedicatedGroupName(event.group)
      ? event.group
      : CURSOR_DEDICATED_GROUP_NAME
    const pending = ledger.pendingConfirmedDeads[pinGroup]
    if (poolLeaf && pending && poolLeaf !== pending.node) {
      delete ledger.pendingConfirmedDeads[pinGroup]
    }
    // 重启后若 cache.db 直接保留了固定节点，不会再输出 pinned 日志；用首条稳定池路由补全起算时间，且绝不覆盖已有在位起算。
    if (poolLeaf && !ledger.activePoolPins[pinGroup]) {
      ledger.activePoolPins[pinGroup] = { node: poolLeaf, atMs: event.atMs }
    }
    return
  }

  if (event.kind === 'pool-pin') {
    const pinGroup = event.group ?? CURSOR_DEDICATED_GROUP_NAME
    const leaf = originalNodeNameOf(event.node) ?? event.node
    const pending = ledger.pendingConfirmedDeads[pinGroup]
    if (
      pending &&
      pending.node === leaf &&
      event.atMs >= pending.atMs &&
      event.atMs - pending.atMs <= SAME_NODE_REPIN_FALSE_EVICTION_MS
    ) {
      rollbackPoolEviction(ledger, pinGroup, pending)
      ledger.activePoolPins[pinGroup] = { node: leaf, atMs: pending.previousPinAtMs ?? event.atMs }
      delete ledger.pendingConfirmedDeads[pinGroup]
      return
    }
    delete ledger.pendingConfirmedDeads[pinGroup]
    const prevPin = ledger.activePoolPins[pinGroup]
    if (prevPin?.node !== leaf) {
      const explicitSwitch = Boolean(event.switched) || prevPin !== undefined
      ledger.activePoolPins[pinGroup] = { node: leaf, atMs: event.atMs }
      updateGroupLastRoute(ledger.lastRoute, pinGroup, leaf, event.atMs, explicitSwitch)
    } else if (ledger.lastRoute[pinGroup]?.leaf !== leaf) {
      updateGroupLastRoute(ledger.lastRoute, pinGroup, leaf, event.atMs, Boolean(event.switched))
    }
    return
  }

  const inStartupGrace =
    ledger.lastStartupAtMs > 0 &&
    event.atMs >= ledger.lastStartupAtMs &&
    event.atMs - ledger.lastStartupAtMs <= STARTUP_GRACE_MS

  if (event.kind === 'pool-eviction') {
    const pinGroup = event.group ?? CURSOR_DEDICATED_GROUP_NAME
    const leaf = originalNodeNameOf(event.node) ?? event.node
    const nextLeaf = event.nextNode
      ? (originalNodeNameOf(event.nextNode) ?? event.nextNode)
      : undefined
    delete ledger.pendingConfirmedDeads[pinGroup]
    if (!inStartupGrace) {
      const pinned = ledger.activePoolPins[pinGroup]
      const shortLived: 0 | 1 =
        pinned?.node === leaf &&
        event.atMs >= pinned.atMs &&
        event.atMs - pinned.atMs < SHORT_LIVED_UPTIME_MS
          ? 1
          : 0
      if (recordPoolEviction(ledger.poolEvictions, leaf, event.atMs, shortLived)) {
        removeNearbyClientDisconnects(
          ledger.clientDisconnects,
          leaf,
          event.atMs,
          EVICTION_DEDUPE_MS
        )
        const corroborated =
          shortLived === 1 ||
          Boolean(event.degraded) ||
          hasRecentNodeFailure(ledger, leaf, event.atMs)
        if (corroborated) {
          tallyOf(ledger, event.atMs, leaf)[2] += 1
          delete ledger.pendingProbeEvictions[pinGroup]
        } else {
          tallyOf(ledger, event.atMs, leaf)[1] += 1
          ledger.pendingProbeEvictions[pinGroup] = { node: leaf, atMs: event.atMs }
        }
        if (event.confirmedDead && !nextLeaf) {
          ledger.pendingConfirmedDeads[pinGroup] = {
            node: leaf,
            atMs: event.atMs,
            ...(pinned?.node === leaf ? { previousPinAtMs: pinned.atMs } : {})
          }
        }
      }
    }
    if (nextLeaf) {
      updateGroupLastRoute(ledger.lastRoute, pinGroup, nextLeaf, event.atMs, leaf !== nextLeaf)
      ledger.activePoolPins[pinGroup] = { node: nextLeaf, atMs: event.atMs }
    } else if (ledger.activePoolPins[pinGroup]?.node === leaf) {
      delete ledger.activePoolPins[pinGroup]
    }
    return
  }

  if (inStartupGrace) {
    return
  }

  if (event.kind === 'client-disconnect') {
    const escalatedNode = tryEscalateDisconnectEviction(ledger, event.atMs, event.group)
    if (escalatedNode) {
      noteCorrelatedClientDisconnect(ledger, escalatedNode, event.atMs)
      return
    }
    const leaf = resolveClientDisconnectLeaf(
      ledger.lastRoute,
      ledger.activePoolPins,
      event.atMs,
      event.group
    )
    const dedupeKey = event.group
      ? `${CLIENT_DISCONNECT_KEY}:${event.group}`
      : CLIENT_DISCONNECT_KEY
    if (leaf && rememberConnectionFailure(ledger.recentFailures, dedupeKey, event.atMs)) {
      tallyOf(ledger, event.atMs, leaf)[1] += 1
      ledger.lastNodeFailureAtMs[leaf] = event.atMs
      recordIsolatedClientDisconnect(ledger, leaf, event.atMs)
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
    ledger.lastNodeFailureAtMs[last.leaf] = event.atMs
    escalatePendingProbeEviction(ledger, event.group, event.atMs, last.leaf)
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
  for (const [group, pending] of Object.entries(ledger.pendingConfirmedDeads)) {
    if (nowMs - pending.atMs > SAME_NODE_REPIN_FALSE_EVICTION_MS) {
      delete ledger.pendingConfirmedDeads[group]
    }
  }
  for (const [group, pending] of Object.entries(ledger.pendingProbeEvictions)) {
    if (nowMs - pending.atMs > EVICTION_CORROBORATION_WINDOW_MS) {
      delete ledger.pendingProbeEvictions[group]
    }
  }
  for (const [node, seenAt] of Object.entries(ledger.lastNodeFailureAtMs)) {
    if (nowMs - seenAt > EVICTION_CORROBORATION_WINDOW_MS * 2) {
      delete ledger.lastNodeFailureAtMs[node]
    }
  }
  pruneClientDisconnects(ledger, nowMs, EVICTION_RETENTION_MS, FUTURE_TOLERANCE_MS)
  pruneExpiredRouteGrace(ledger.lastRoute, nowMs)
  const minBucket = Math.floor((nowMs - FAILURE_DEDUPE_MS * 2) / FAILURE_DEDUPE_MS)
  for (const [node, state] of Object.entries(ledger.dialBurst)) {
    if (state[0] < minBucket) {
      delete ledger.dialBurst[node]
    }
  }
}
