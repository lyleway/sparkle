// [INPUT] cursorNodeEvidenceDisconnect (POS: 真实客户端孤立断连的跨节点免责与联合去重纯逻辑) ·
//         cursorNodeEvidenceEviction (POS: 稳定池强换的佐证分流、后验升格、回滚与宕机波段幂等记录纯逻辑) ·
//         cursorNodeEvidenceParse::CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceRoute::ATTRIBUTION_WINDOW_MS/CONNECTION_BIRTH_SWITCH_MARGIN_MS/POST_SWITCH_SETTLE_GRACE_MS/CoreCoverageSpan/isImmediatePreviousRouteLeaf/isInCoreCoverage/isUncoveredColdDisconnect/mergeCoreCoverageSpans/recordRouteHistoryTransition/resolveClientDisconnectLeaf/updateGroupLastRoute/pruneExpiredRouteGrace/pruneRouteHistory (POS: 分组路由追踪与按建连时刻断连归属纯逻辑) ·
//         cursorNodeEvidenceSchema (POS: 节点稳定度台账的数据结构与反序列化校验) ·
//         cursorNodeEvidenceScore::EVICTION_RETENTION_MS/scoreNodeEvidence/isSolidEvidence/isHealthyReplacementEvidence/rankByEvidence/sortByEvidence (POS: 节点稳定度台账的双尺度评分与排序纯逻辑) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_DEDICATED_GROUP_NAMES/isCursorDedicatedGroupName/SINGLE_CURSOR_DEDICATED_GROUP_NAME (POS: Sparkle 分组命名唯一出处) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑) ·
//         proxyTransportOutageCore::ProxyTransportOutageTracker (POS: 全系统代理传输层宕机波段追踪器) ·
//         tcpDialFailureCore::LOCAL_NETWORK_GRACE_MS (POS: 本机 IPv4 断网恢复宽限窗唯一出处)
// [OUTPUT] EvidenceLedger · NodeTally · DialBurstState · GroupLastRoute · RouteHistoryEntry · ActivePoolPin · PendingConfirmedDead · PendingProbeEviction · RecentClientDisconnect · ScanPosition · EventWindow · EvidenceTier · NodeEvidence ·
//          BAD_RECENT_DAYS · PROVEN_EVICTION_COOLDOWN_DAYS · CORRELATED_DISCONNECT_WINDOW_MS · DISCONNECT_DIAG_EXONERATE_WINDOW_MS · CONNECTION_BIRTH_SWITCH_MARGIN_MS · DIAL_BURST_CAP_PER_WINDOW · EVICTION_FAILURE_WEIGHT · LOCAL_NETWORK_GRACE_MS · MIN_EVICTION_EVENTS_FOR_BAD · BAD_HIGH_RISK_LOWER_BOUND · BAD_SMALL_SAMPLE_MIN_ATTEMPTS · BAD_EXTREME_RATE_MIN_ATTEMPTS · BAD_EXTREME_FAILURE_RATE · MAX_HEALTHY_HEAD_TIMEOUTS_72H · VERIFIED_ZERO_LOSS_MIN_ATTEMPTS · VERIFIED_ZERO_LOSS_MAX_UPPER_BOUND · POST_SWITCH_SETTLE_GRACE_MS · EVICTION_CORROBORATION_WINDOW_MS · SAME_NODE_REPIN_FALSE_EVICTION_MS · LOSS_WINDOW_24H_MS · BAD_LOSS_THRESHOLD_24H · BAD_LOSS_THRESHOLD_72H · BAD_OUTAGE_THRESHOLD_24H · BAD_OUTAGE_THRESHOLD_72H · SOLID_MAX_LOSSES_72H · EVICTION_RETENTION_MS · GOOD_MAX_FAILURE_RATE · SINGLE_FAILURE_BUCKET2_MAX_RATE ·
//          emptyEvidenceLedger · openEventWindow · recordCursorLogEvent · recordOutageEpisode · pruneEvidenceLedger · hasActiveBurstBan · isOutageDegradedEvidence · scoreNodeEvidence · isSolidEvidence · isHealthyReplacementEvidence · rankByEvidence · sortByEvidence · parseEvidenceLedger
// [POS] 节点稳定度台账的事件分发与窗口门禁纯逻辑（v21）：把路由（同步维护按组切叶历史 `routeHistory`）、拨号失败（优先端点精确归因消除切后误杀，30 秒单窗限额防并发端口放大，守卫本机断网 30 秒恢复宽限窗）、内核体检二次响应超时（`head-timeout`，5 分钟去重写入 `headTimeouts` 保留 72 小时）、全系统代理传输层宕机波段与稳定池 3 轮连死踢出（统一幂等写入 `outageEpisodes`）、客户端断连（优先按 `bornAtMs` 回溯真实建连节点、±60 秒跨节点免责、滞留老连接防双记与 `disconnect diag` `node=alive`/`peer=failed` 90 秒单条回溯免责并清零匹配 `lastNodeFailureAtMs`）与稳定池钉住/强换事件写入台账，并统一转出 schema 与 score 入口。

import {
  exonerateClientDisconnects,
  isPreEvictionLingeringDisconnect,
  noteCorrelatedClientDisconnect,
  pruneClientDisconnects,
  recordIsolatedClientDisconnect
} from './cursorNodeEvidenceDisconnect'
import {
  EVICTION_CORROBORATION_WINDOW_MS,
  escalatePendingProbeEviction,
  pruneEvictionState,
  recordOutageEpisode,
  recordPoolEvictionEvent,
  rollbackPoolEviction,
  SAME_NODE_REPIN_FALSE_EVICTION_MS,
  tryEscalateDisconnectEviction
} from './cursorNodeEvidenceEviction'
import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import {
  ATTRIBUTION_WINDOW_MS,
  CONNECTION_BIRTH_SWITCH_MARGIN_MS,
  isImmediatePreviousRouteLeaf,
  isInCoreCoverage,
  isUncoveredColdDisconnect,
  mergeCoreCoverageSpans,
  pruneExpiredRouteGrace,
  pruneRouteHistory,
  recordRouteHistoryTransition,
  resolveClientDisconnectLeaf,
  updateGroupLastRoute,
  type CoreCoverageSpan
} from './cursorNodeEvidenceRoute'
import type { DialBurstState, EvidenceLedger, NodeTally } from './cursorNodeEvidenceSchema'
import { EVICTION_RETENTION_MS } from './cursorNodeEvidenceScore'
import { CURSOR_DEDICATED_GROUP_NAME, isCursorDedicatedGroupName } from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'
import type { ProxyTransportOutageTracker } from './proxyTransportOutageCore'
import { LOCAL_NETWORK_GRACE_MS } from './tcpDialFailureCore'

export { LOCAL_NETWORK_GRACE_MS, recordOutageEpisode }

export {
  CORRELATED_DISCONNECT_WINDOW_MS,
  DISCONNECT_DIAG_EXONERATE_WINDOW_MS
} from './cursorNodeEvidenceDisconnect'
export {
  EVICTION_CORROBORATION_WINDOW_MS,
  SAME_NODE_REPIN_FALSE_EVICTION_MS
} from './cursorNodeEvidenceEviction'
export {
  CONNECTION_BIRTH_SWITCH_MARGIN_MS,
  POST_SWITCH_SETTLE_GRACE_MS,
  type CoreCoverageSpan
} from './cursorNodeEvidenceRoute'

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
  type RecentClientDisconnect,
  type RouteHistoryEntry,
  type ScanPosition
} from './cursorNodeEvidenceSchema'

export {
  BAD_HIGH_RISK_LOWER_BOUND,
  BAD_EXTREME_FAILURE_RATE,
  BAD_EXTREME_RATE_MIN_ATTEMPTS,
  BAD_LOSS_THRESHOLD_24H,
  BAD_LOSS_THRESHOLD_72H,
  BAD_OUTAGE_THRESHOLD_24H,
  BAD_OUTAGE_THRESHOLD_72H,
  BAD_RECENT_DAYS,
  BAD_SMALL_SAMPLE_MIN_ATTEMPTS,
  EVICTION_FAILURE_WEIGHT,
  EVICTION_RETENTION_MS,
  GOOD_MAX_FAILURE_RATE,
  hasActiveBurstBan,
  isHealthyReplacementEvidence,
  isOutageDegradedEvidence,
  isSolidEvidence,
  LOSS_WINDOW_24H_MS,
  MAX_HEALTHY_HEAD_TIMEOUTS_72H,
  MIN_EVICTION_EVENTS_FOR_BAD,
  PROVEN_EVICTION_COOLDOWN_DAYS,
  rankByEvidence,
  scoreNodeEvidence,
  SINGLE_FAILURE_BUCKET2_MAX_RATE,
  SOLID_MAX_LOSSES_72H,
  sortByEvidence,
  VERIFIED_ZERO_LOSS_MAX_UPPER_BOUND,
  VERIFIED_ZERO_LOSS_MIN_ATTEMPTS,
  type EvidenceTier,
  type NodeEvidence
} from './cursorNodeEvidenceScore'

const DAY_MS = 24 * 60 * 60_000
const FAILURE_DEDUPE_MS = 30_000
const HEAD_TIMEOUT_DEDUPE_MS = 5 * 60_000
const STARTUP_GRACE_MS = 60_000
const RETENTION_DAYS = 21
const FAILURE_MEMORY_PRUNE_SIZE = 128
const FUTURE_TOLERANCE_MS = 5 * 60_000
/** 单节点每个 30 秒突发窗最多记账 1 次拨号失败：把同一场闪断里并发多端口重试收口为 1 次独立故障，防止单次偶发闪断凑够多次失败误杀新节点。 */
export const DIAL_BURST_CAP_PER_WINDOW = 1
/** 客户端侧断连（多会话同刻因同一次卡死一起 socket_reset）共用一个 30 秒去重键，一次卡死只记 1 次失败。 */
const CLIENT_DISCONNECT_KEY = '__cursor_client_disconnect__'

/** 一轮扫描接受的事件时间区间 `(floorMs, ceilingMs]`；冷重建时附带现存 `core-*.log` 连续覆盖区间 `coreCoverageSpans`。 */
export interface EventWindow {
  readonly floorMs: number
  readonly ceilingMs: number
  readonly coreCoverageSpans?: readonly CoreCoverageSpan[]
}

/**
 * 开始一轮扫描时确定接受哪些事件：下沿是此刻的水位线，上沿只比时钟宽一点。
 * 水位线已经超前于时钟时作废，避免错误时钟永久冻结台账；仅冷重建（`watermarkMs === 0`）启用 `coreCoverageSpans` 防裁剪断层误归因。
 */
export function openEventWindow(
  ledger: EvidenceLedger,
  nowMs: number,
  rawCoreCoverageSpans?: readonly CoreCoverageSpan[]
): EventWindow {
  const ceilingMs = nowMs + FUTURE_TOLERANCE_MS
  if (ledger.watermarkMs > ceilingMs) {
    ledger.watermarkMs = 0
  }
  const merged =
    ledger.watermarkMs === 0 && rawCoreCoverageSpans && rawCoreCoverageSpans.length > 0
      ? mergeCoreCoverageSpans(rawCoreCoverageSpans, ceilingMs)
      : []
  return {
    floorMs: ledger.watermarkMs,
    ceilingMs,
    ...(merged.length > 0 ? { coreCoverageSpans: merged } : {})
  }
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

/**
 * 事件按时间顺序喂入；窗口之外的事件整条忽略：不晚于下沿的已记过账，晚于上沿的时间戳不可信。
 * 稳定池里的节点是订阅节点的内联副本，记账一律记回订阅原名。
 */
export function recordCursorLogEvent(
  ledger: EvidenceLedger,
  event: CursorLogEvent,
  window: EventWindow,
  outageTracker?: ProxyTransportOutageTracker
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
    outageTracker?.reset()
    return
  }

  if (event.kind === 'local-network-down') {
    ledger.lastLocalNetworkDownAtMs = Math.max(ledger.lastLocalNetworkDownAtMs, event.atMs)
    return
  }

  if (event.kind === 'route') {
    const poolLeaf = originalNodeNameOf(event.leaf)
    const leaf = poolLeaf ?? event.leaf
    const dedicatedGroup = isCursorDedicatedGroupName(event.group)
    const pinGroup = dedicatedGroup ? event.group : CURSOR_DEDICATED_GROUP_NAME
    const activePin = dedicatedGroup ? ledger.activePoolPins[pinGroup] : undefined
    // 切叶后 5 秒内由旧出口在途拨号完成的路由只记暴露计数，绝不倒写 lastRoute/routeHistory 掩盖新切叶基线。
    const isInFlightPreSwitchRoute =
      activePin !== undefined &&
      activePin.node !== leaf &&
      event.atMs >= activePin.atMs &&
      event.atMs - activePin.atMs <= CONNECTION_BIRTH_SWITCH_MARGIN_MS &&
      isImmediatePreviousRouteLeaf(ledger.routeHistory, event.group, activePin.node, leaf)
    if (!isInFlightPreSwitchRoute) {
      updateGroupLastRoute(ledger.lastRoute, event.group, leaf, event.atMs)
      recordRouteHistoryTransition(ledger.routeHistory, event.group, leaf, event.atMs)
    }
    tallyOf(ledger, event.atMs, leaf)[0] += 1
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

  const canSeedRoute = isInCoreCoverage(window.coreCoverageSpans, event.atMs)
  const recordGroupRoute = (group: string, leaf: string, explicitSwitch = false): void => {
    if (!canSeedRoute) return
    updateGroupLastRoute(ledger.lastRoute, group, leaf, event.atMs, explicitSwitch)
    recordRouteHistoryTransition(ledger.routeHistory, group, leaf, event.atMs)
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
      if (ledger.lastRoute[pinGroup]?.leaf !== leaf) recordGroupRoute(pinGroup, leaf)
      delete ledger.pendingConfirmedDeads[pinGroup]
      return
    }
    delete ledger.pendingConfirmedDeads[pinGroup]
    const prevPin = ledger.activePoolPins[pinGroup]
    if (prevPin?.node !== leaf) {
      const explicitSwitch = Boolean(event.switched) || prevPin !== undefined
      ledger.activePoolPins[pinGroup] = { node: leaf, atMs: event.atMs }
      recordGroupRoute(pinGroup, leaf, explicitSwitch)
    } else if (ledger.lastRoute[pinGroup]?.leaf !== leaf) {
      recordGroupRoute(pinGroup, leaf, Boolean(event.switched))
    }
    return
  }

  const inStartupGrace =
    ledger.lastStartupAtMs > 0 &&
    event.atMs >= ledger.lastStartupAtMs &&
    event.atMs - ledger.lastStartupAtMs <= STARTUP_GRACE_MS
  const inLocalNetworkGrace =
    ledger.lastLocalNetworkDownAtMs > 0 &&
    event.atMs >= ledger.lastLocalNetworkDownAtMs &&
    event.atMs - ledger.lastLocalNetworkDownAtMs <= LOCAL_NETWORK_GRACE_MS
  const inGrace = inStartupGrace || inLocalNetworkGrace

  if (event.kind === 'pool-eviction') {
    const pinGroup = event.group ?? CURSOR_DEDICATED_GROUP_NAME
    const leaf = originalNodeNameOf(event.node) ?? event.node
    const nextLeaf = event.nextNode
      ? (originalNodeNameOf(event.nextNode) ?? event.nextNode)
      : undefined
    delete ledger.pendingConfirmedDeads[pinGroup]
    if (!inGrace) {
      recordPoolEvictionEvent(ledger, pinGroup, leaf, event.atMs, {
        degraded: event.degraded,
        confirmedDead: event.confirmedDead,
        hasNextLeaf: nextLeaf !== undefined
      })
    }
    if (nextLeaf) {
      recordGroupRoute(pinGroup, nextLeaf, leaf !== nextLeaf)
      ledger.activePoolPins[pinGroup] = { node: nextLeaf, atMs: event.atMs }
    } else if (ledger.activePoolPins[pinGroup]?.node === leaf) {
      delete ledger.activePoolPins[pinGroup]
    }
    return
  }

  if (inGrace) {
    return
  }

  if (event.kind === 'pool-dead-eviction') {
    for (const rawNode of event.nodes) {
      const leaf = originalNodeNameOf(rawNode) ?? rawNode
      recordOutageEpisode(ledger, leaf, event.atMs)
    }
    return
  }

  if (event.kind === 'pool-disconnect-diag') {
    if (event.nodeAlive || event.peerAlive === false) {
      const leaf = originalNodeNameOf(event.node) ?? event.node
      const exonerated = exonerateClientDisconnects(ledger.clientDisconnects, leaf, event.atMs)
      for (const ts of exonerated) {
        const tally = ledger.days[dayKey(ts)]?.[leaf]
        if (tally && tally[1] > 0) {
          tally[1] -= 1
        }
        if (ledger.lastNodeFailureAtMs[leaf] === ts) {
          delete ledger.lastNodeFailureAtMs[leaf]
        }
      }
    }
    return
  }

  if (event.kind === 'transport-dial-failure') {
    const res = outageTracker?.recordFailure(event.observation)
    if (res?.episodeTriggered) {
      recordOutageEpisode(ledger, res.episodeTriggered.node, res.episodeTriggered.atMs)
    }
    return
  }

  if (event.kind === 'head-timeout') {
    const leaf = originalNodeNameOf(event.node) ?? event.node
    const list = (ledger.headTimeouts[leaf] ??= [])
    if (!list.some((prev) => Math.abs(event.atMs - prev) < HEAD_TIMEOUT_DEDUPE_MS)) {
      list.push(event.atMs)
    }
    return
  }

  if (event.kind === 'client-disconnect') {
    if (isUncoveredColdDisconnect(ledger.lastRoute, ledger.routeHistory, event.atMs, event.group, event.bornAtMs, window.coreCoverageSpans)) {
      return
    }
    const escalatedNode = tryEscalateDisconnectEviction(
      ledger,
      event.atMs,
      event.group,
      event.bornAtMs
    )
    if (escalatedNode) {
      noteCorrelatedClientDisconnect(ledger, escalatedNode, event.atMs)
      return
    }
    const leaf = resolveClientDisconnectLeaf(
      ledger.lastRoute,
      ledger.activePoolPins,
      event.atMs,
      event.group,
      event.bornAtMs,
      ledger.routeHistory
    )
    const dedupeKey =
      event.group && leaf
        ? `${CLIENT_DISCONNECT_KEY}:${event.group}:${leaf}`
        : event.group
          ? `${CLIENT_DISCONNECT_KEY}:${event.group}`
          : CLIENT_DISCONNECT_KEY
    if (leaf && rememberConnectionFailure(ledger.recentFailures, dedupeKey, event.atMs)) {
      if (isPreEvictionLingeringDisconnect(ledger.poolEvictions[leaf], event.atMs, event.bornAtMs)) {
        noteCorrelatedClientDisconnect(ledger, leaf, event.atMs)
        return
      }
      tallyOf(ledger, event.atMs, leaf)[1] += 1
      ledger.lastNodeFailureAtMs[leaf] = event.atMs
      recordIsolatedClientDisconnect(ledger, leaf, event.atMs, event.bornAtMs)
    }
    return
  }

  if (event.transportObservation && outageTracker) {
    const res = outageTracker.recordFailure(event.transportObservation)
    if (res.episodeTriggered) {
      recordOutageEpisode(ledger, res.episodeTriggered.node, res.episodeTriggered.atMs)
    }
  }

  const exactLeaf = event.exactNode ? (originalNodeNameOf(event.exactNode) ?? event.exactNode) : undefined
  let targetLeaf = exactLeaf
  if (!targetLeaf) {
    const last = ledger.lastRoute[event.group]
    if (!last) {
      return
    }
    const age = event.atMs - last.atMs
    if (age < 0 || age > ATTRIBUTION_WINDOW_MS) {
      return
    }
    targetLeaf = last.leaf
  }
  if (
    rememberConnectionFailure(ledger.recentFailures, event.connection, event.atMs) &&
    allowDialBurst(ledger.dialBurst, targetLeaf, event.atMs)
  ) {
    tallyOf(ledger, event.atMs, targetLeaf)[1] += 1
    ledger.lastNodeFailureAtMs[targetLeaf] = event.atMs
    escalatePendingProbeEviction(ledger, event.group, event.atMs, targetLeaf)
  }
}

export function pruneEvidenceLedger(ledger: EvidenceLedger, nowMs: number): void {
  const oldestDay = dayKey(nowMs - RETENTION_DAYS * DAY_MS)
  for (const day of Object.keys(ledger.days)) {
    if (day < oldestDay) {
      delete ledger.days[day]
    }
  }
  pruneEvictionState(ledger, nowMs, EVICTION_RETENTION_MS, FUTURE_TOLERANCE_MS)
  pruneClientDisconnects(ledger, nowMs, EVICTION_RETENTION_MS, FUTURE_TOLERANCE_MS)
  const headFloor = nowMs - EVICTION_RETENTION_MS
  const headCeiling = nowMs + FUTURE_TOLERANCE_MS
  for (const [node, list] of Object.entries(ledger.headTimeouts)) {
    const kept = list.filter((atMs) => atMs >= headFloor && atMs <= headCeiling)
    if (kept.length > 0) {
      ledger.headTimeouts[node] = kept
    } else {
      delete ledger.headTimeouts[node]
    }
  }
  pruneExpiredRouteGrace(ledger.lastRoute, nowMs)
  pruneRouteHistory(ledger.routeHistory, nowMs, EVICTION_RETENTION_MS, FUTURE_TOLERANCE_MS)
  const minBucket = Math.floor((nowMs - FAILURE_DEDUPE_MS * 2) / FAILURE_DEDUPE_MS)
  for (const [node, state] of Object.entries(ledger.dialBurst)) {
    if (state[0] < minBucket) {
      delete ledger.dialBurst[node]
    }
  }
}
