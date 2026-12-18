// [INPUT] cursorNodeEvidenceDisconnect::removeNearbyClientDisconnects (POS: 真实客户端孤立断连联合去重) ·
//         cursorNodeEvidenceRoute::POST_SWITCH_SETTLE_GRACE_MS (POS: 切叶站稳与佐证窗口常量) ·
//         cursorNodeEvidenceSchema::EvidenceLedger/NodeTally/PendingConfirmedDead/PoolEvictionRecord (POS: 节点稳定度台账的数据结构) ·
//         cursorNodeEvidenceScore::SHORT_LIVED_UPTIME_MS (POS: 短命在位时长底线) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/SINGLE_CURSOR_DEDICATED_GROUP_NAME (POS: Cursor 专用组清单)
// [OUTPUT] EVICTION_DEDUPE_MS · SAME_NODE_REPIN_FALSE_EVICTION_MS · EVICTION_CORROBORATION_WINDOW_MS ·
//          hasRecentNodeFailure · recordPoolEvictionEvent · escalatePendingProbeEviction ·
//          tryEscalateDisconnectEviction · rollbackPoolEviction · pruneEvictionState
// [POS] 节点稳定度台账的稳定池强换状态机纯逻辑：严格区分真实业务故障佐证强换与未佐证纯探针强换——
//       仅经真实故障（degraded switch 或 ±60 秒内真实客户端断连/拨号失败）佐证的强换才落入 `poolEvictions` 并计 10x；
//       未佐证纯探针强换仅按 1x 轻权记账并挂 60 秒后验佐证窗（其中短命探针死另记 24h 短命警戒时间戳以保留连死熔断，不污染实损强换计数）；
//       同时负责 5 分钟成对日志去重、30 秒同节点回钉误报回滚及状态窗裁剪。

import { removeNearbyClientDisconnects } from './cursorNodeEvidenceDisconnect'
import { POST_SWITCH_SETTLE_GRACE_MS } from './cursorNodeEvidenceRoute'
import type {
  EvidenceLedger,
  NodeTally,
  PendingConfirmedDead,
  PoolEvictionRecord
} from './cursorNodeEvidenceSchema'
import { SHORT_LIVED_UPTIME_MS } from './cursorNodeEvidenceScore'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  SINGLE_CURSOR_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'

/** 同节点稳定池强换事件 5 分钟去重（合并 `confirmed dead` 与紧随其后的 `pinned Y (left X)`）。 */
export const EVICTION_DEDUPE_MS = 5 * 60_000

/** `pin lost on X, confirmed dead` 后 30 秒内未切走而立刻重新 `pinned X`，属于本机断网/清路由误报，撤销该次强换记账。 */
export const SAME_NODE_REPIN_FALSE_EVICTION_MS = 30_000

/** 纯探针强换的前后真实业务佐证窗口（±60 秒，与切叶站稳期对齐）：窗口内有真实断连或拨号失败即从 1x 升级为 10x 并正式写入 `poolEvictions`。 */
export const EVICTION_CORROBORATION_WINDOW_MS = POST_SWITCH_SETTLE_GRACE_MS

const dayKey = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10)

function tallyOf(ledger: EvidenceLedger, atMs: number, node: string): NodeTally {
  const day = (ledger.days[dayKey(atMs)] ??= {})
  return (day[node] ??= [0, 0, 0])
}

function appendCorroboratedEviction(
  evictions: Record<string, PoolEvictionRecord[]>,
  node: string,
  atMs: number,
  shortLived: 0 | 1
): boolean {
  const list = (evictions[node] ??= [])
  if (list.some(([prevAtMs]) => Math.abs(atMs - prevAtMs) < EVICTION_DEDUPE_MS)) {
    return false
  }
  list.push([atMs, shortLived])
  return true
}

function appendShortLivedProbeEviction(
  probes: Record<string, number[]>,
  node: string,
  atMs: number
): void {
  const list = (probes[node] ??= [])
  if (list.some((prevAtMs) => Math.abs(atMs - prevAtMs) < EVICTION_DEDUPE_MS)) {
    return
  }
  list.push(atMs)
}

function removeShortLivedProbeEviction(
  probes: Record<string, number[]>,
  node: string,
  atMs: number
): void {
  const list = probes[node]
  if (!list) {
    return
  }
  const kept = list.filter((ts) => ts !== atMs)
  if (kept.length > 0) {
    probes[node] = kept
  } else {
    delete probes[node]
  }
}

function findRecentPendingProbeGroup(
  ledger: EvidenceLedger,
  node: string,
  atMs: number
): string | undefined {
  for (const [group, pending] of Object.entries(ledger.pendingProbeEvictions)) {
    if (pending.node === node && Math.abs(atMs - pending.atMs) < EVICTION_DEDUPE_MS) {
      return group
    }
  }
  return undefined
}

function isDuplicateEviction(ledger: EvidenceLedger, node: string, atMs: number): boolean {
  const recorded = ledger.poolEvictions[node]
  if (recorded?.some(([prevAtMs]) => Math.abs(atMs - prevAtMs) < EVICTION_DEDUPE_MS)) {
    return true
  }
  const shortProbes = ledger.shortLivedProbeEvictions[node]
  if (shortProbes?.some((prevAtMs) => Math.abs(atMs - prevAtMs) < EVICTION_DEDUPE_MS)) {
    return true
  }
  return false
}

export function hasRecentNodeFailure(ledger: EvidenceLedger, node: string, atMs: number): boolean {
  const lastFailAt = ledger.lastNodeFailureAtMs[node]
  return (
    lastFailAt !== undefined &&
    atMs >= lastFailAt &&
    atMs - lastFailAt <= EVICTION_CORROBORATION_WINDOW_MS
  )
}

/** 60 秒后验佐证命中：把 1x 纯探针强换升格为 10x 实损并正式写入 `poolEvictions`（幂等，单次强换只升格一次）。 */
export function escalatePendingProbeEviction(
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
  // 若本组已切至其他节点且新节点已站稳（无站稳期标记或已过 60 秒站稳期），此刻的客户端断连归属新节点，绝不能被旧节点的残留佐证窗吞掉。
  const currentRoute = ledger.lastRoute[group]
  if (
    !node &&
    currentRoute &&
    currentRoute.leaf !== pending.node &&
    (currentRoute.switchedAtMs === undefined ||
      atMs - currentRoute.switchedAtMs > POST_SWITCH_SETTLE_GRACE_MS)
  ) {
    delete ledger.pendingProbeEvictions[group]
    return undefined
  }
  if (!pending.escalated) {
    const tally = tallyOf(ledger, pending.atMs, pending.node)
    if (tally[1] > 0) {
      tally[1] -= 1
    }
    tally[2] += 1
    removeShortLivedProbeEviction(ledger.shortLivedProbeEvictions, pending.node, pending.atMs)
    appendCorroboratedEviction(ledger.poolEvictions, pending.node, pending.atMs, pending.shortLived)
    removeNearbyClientDisconnects(
      ledger.clientDisconnects,
      pending.node,
      pending.atMs,
      EVICTION_DEDUPE_MS
    )
    pending.escalated = true
  }
  return pending.node
}

export function tryEscalateDisconnectEviction(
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

export interface PoolEvictionBookingOptions {
  readonly degraded?: boolean
  readonly confirmedDead?: boolean
  readonly hasNextLeaf: boolean
}

/**
 * 记账一条稳定池强换事件（含成对日志去重、佐证分流与回钉撤销追踪）。
 * 只有经过真实故障佐证的强换才落入 `poolEvictions` 与 10x；纯探针强换仅记 1x 并挂 60 秒观察窗。
 */
export function recordPoolEvictionEvent(
  ledger: EvidenceLedger,
  pinGroup: string,
  leaf: string,
  atMs: number,
  options: PoolEvictionBookingOptions
): void {
  const pinned = ledger.activePoolPins[pinGroup]
  const shortLived: 0 | 1 =
    pinned?.node === leaf && atMs >= pinned.atMs && atMs - pinned.atMs < SHORT_LIVED_UPTIME_MS
      ? 1
      : 0
  const corroborated = Boolean(options.degraded) || hasRecentNodeFailure(ledger, leaf, atMs)

  const pendingGroup = findRecentPendingProbeGroup(ledger, leaf, atMs)
  if (pendingGroup !== undefined) {
    if (corroborated) {
      escalatePendingProbeEviction(ledger, pendingGroup, atMs, leaf)
    }
    return
  }
  if (isDuplicateEviction(ledger, leaf, atMs)) {
    return
  }

  if (corroborated) {
    appendCorroboratedEviction(ledger.poolEvictions, leaf, atMs, shortLived)
    removeNearbyClientDisconnects(ledger.clientDisconnects, leaf, atMs, EVICTION_DEDUPE_MS)
    tallyOf(ledger, atMs, leaf)[2] += 1
    delete ledger.pendingProbeEvictions[pinGroup]
  } else {
    tallyOf(ledger, atMs, leaf)[1] += 1
    ledger.pendingProbeEvictions[pinGroup] = { node: leaf, atMs, shortLived }
    if (shortLived === 1) {
      appendShortLivedProbeEviction(ledger.shortLivedProbeEvictions, leaf, atMs)
    }
  }

  if (options.confirmedDead && !options.hasNextLeaf) {
    ledger.pendingConfirmedDeads[pinGroup] = {
      node: leaf,
      atMs,
      ...(pinned?.node === leaf ? { previousPinAtMs: pinned.atMs } : {})
    }
  }
}

/** 30 秒内同组同节点回钉（本机断网/清路由误报）：对称回滚已实损或未升格的纯探针强换记账。 */
export function rollbackPoolEviction(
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
  removeShortLivedProbeEviction(ledger.shortLivedProbeEvictions, pending.node, pending.atMs)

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

export function pruneEvictionState(
  ledger: EvidenceLedger,
  nowMs: number,
  evictionRetentionMs: number,
  shortLivedWindowMs: number,
  futureToleranceMs: number
): void {
  const evictionFloor = nowMs - evictionRetentionMs
  const ceiling = nowMs + futureToleranceMs
  for (const [node, records] of Object.entries(ledger.poolEvictions)) {
    const kept = records.filter(([atMs]) => atMs >= evictionFloor && atMs <= ceiling)
    if (kept.length > 0) {
      ledger.poolEvictions[node] = kept
    } else {
      delete ledger.poolEvictions[node]
    }
  }
  const shortFloor = nowMs - shortLivedWindowMs
  for (const [node, records] of Object.entries(ledger.shortLivedProbeEvictions)) {
    const kept = records.filter((atMs) => atMs >= shortFloor && atMs <= ceiling)
    if (kept.length > 0) {
      ledger.shortLivedProbeEvictions[node] = kept
    } else {
      delete ledger.shortLivedProbeEvictions[node]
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
}
