// [INPUT] cursorNodeEvidenceDisconnect::removeNearbyClientDisconnects (POS: 真实客户端孤立断连联合去重) ·
//         cursorNodeEvidenceRoute::CONNECTION_BIRTH_SWITCH_MARGIN_MS/POST_SWITCH_SETTLE_GRACE_MS (POS: 切叶站稳、握手重叠与佐证窗口常量) ·
//         cursorNodeEvidenceSchema::EvidenceLedger/NodeTally/PendingConfirmedDead (POS: 节点稳定度台账的数据结构) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/SINGLE_CURSOR_DEDICATED_GROUP_NAME (POS: Cursor 专用组清单) ·
//         proxyTransportOutageCore::OUTAGE_EPISODE_MERGE_MS (POS: 同节点宕机波段 60 分钟归并窗)
// [OUTPUT] EVICTION_DEDUPE_MS · SAME_NODE_REPIN_FALSE_EVICTION_MS · EVICTION_CORROBORATION_WINDOW_MS ·
//          hasRecentNodeFailure · recordPoolEvictionEvent · recordOutageEpisode · escalatePendingProbeEviction ·
//          tryEscalateDisconnectEviction · rollbackPoolEviction · pruneEvictionState
// [POS] 节点稳定度台账的稳定池强换状态机纯逻辑：严格以真实业务故障损失为准——
//       仅经真实故障（degraded switch 或 ±60 秒内真实客户端断连/拨号失败）佐证的强换才落入 `poolEvictions` 并计 10x；
//       未佐证纯探针强换零预扣分、零记账，仅挂 60 秒后验佐证窗（窗内命中真实故障即补升为实损，否则静默过期）；
//       同时负责 5 分钟成对日志去重、30 秒同节点回钉误报回滚及状态窗裁剪。

import { removeNearbyClientDisconnects } from './cursorNodeEvidenceDisconnect'
import {
  CONNECTION_BIRTH_SWITCH_MARGIN_MS,
  POST_SWITCH_SETTLE_GRACE_MS
} from './cursorNodeEvidenceRoute'
import type { EvidenceLedger, NodeTally, PendingConfirmedDead } from './cursorNodeEvidenceSchema'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  SINGLE_CURSOR_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { OUTAGE_EPISODE_MERGE_MS } from './proxyTransportOutageCore'

/** 同节点稳定池强换事件 5 分钟去重（合并 `confirmed dead` 与紧随其后的 `pinned Y (left X)`）。 */
export const EVICTION_DEDUPE_MS = 5 * 60_000

/** `pin lost on X, confirmed dead` 后 30 秒内未切走而立刻重新 `pinned X`，属于本机断网/清路由误报，撤销该次强换记账。 */
export const SAME_NODE_REPIN_FALSE_EVICTION_MS = 30_000

/** 纯探针强换的前后真实业务佐证窗口（±60 秒，与切叶站稳期对齐）：窗口内有真实断连或拨号失败即升格为实损强换（`tally[2] += 1`）并写入 `poolEvictions`。 */
export const EVICTION_CORROBORATION_WINDOW_MS = POST_SWITCH_SETTLE_GRACE_MS

const dayKey = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10)

function tallyOf(ledger: EvidenceLedger, atMs: number, node: string): NodeTally {
  const day = (ledger.days[dayKey(atMs)] ??= {})
  return (day[node] ??= [0, 0, 0])
}

function appendCorroboratedEviction(
  evictions: Record<string, number[]>,
  node: string,
  atMs: number
): boolean {
  const list = (evictions[node] ??= [])
  if (list.some((prevAtMs) => Math.abs(atMs - prevAtMs) < EVICTION_DEDUPE_MS)) {
    return false
  }
  list.push(atMs)
  return true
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
  return Boolean(recorded?.some((prevAtMs) => Math.abs(atMs - prevAtMs) < EVICTION_DEDUPE_MS))
}

export function hasRecentNodeFailure(ledger: EvidenceLedger, node: string, atMs: number): boolean {
  const lastFailAt = ledger.lastNodeFailureAtMs[node]
  return (
    lastFailAt !== undefined &&
    atMs >= lastFailAt &&
    atMs - lastFailAt <= EVICTION_CORROBORATION_WINDOW_MS
  )
}

/** 60 秒后验佐证命中：把未佐证纯探针强换升格为实损强换（`tally[2] += 1`）并写入 `poolEvictions`（幂等，单次强换只升格一次）。 */
export function escalatePendingProbeEviction(
  ledger: EvidenceLedger,
  group: string,
  atMs: number,
  node?: string,
  bornAtMs?: number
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
  // 若该断连明确出生在强换发生 5 秒之后，属于继任新节点的新连接，绝不能用来补升旧节点的纯探针强换。
  if (
    !node &&
    bornAtMs !== undefined &&
    Number.isFinite(bornAtMs) &&
    bornAtMs > pending.atMs + CONNECTION_BIRTH_SWITCH_MARGIN_MS
  ) {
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
    tallyOf(ledger, pending.atMs, pending.node)[2] += 1
    appendCorroboratedEviction(ledger.poolEvictions, pending.node, pending.atMs)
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
  group?: string,
  bornAtMs?: number
): string | undefined {
  if (group) {
    return escalatePendingProbeEviction(ledger, group, atMs, undefined, bornAtMs)
  }
  for (const candidateGroup of [
    ...CURSOR_DEDICATED_GROUP_NAMES,
    SINGLE_CURSOR_DEDICATED_GROUP_NAME
  ]) {
    const escalatedNode = escalatePendingProbeEviction(
      ledger,
      candidateGroup,
      atMs,
      undefined,
      bornAtMs
    )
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
 * 只有经过真实故障佐证的强换才落入 `poolEvictions` 与 10x；纯探针强换零预扣分，仅挂 60 秒观察窗。
 */
export function recordPoolEvictionEvent(
  ledger: EvidenceLedger,
  pinGroup: string,
  leaf: string,
  atMs: number,
  options: PoolEvictionBookingOptions
): void {
  const pinned = ledger.activePoolPins[pinGroup]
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
    appendCorroboratedEviction(ledger.poolEvictions, leaf, atMs)
    removeNearbyClientDisconnects(ledger.clientDisconnects, leaf, atMs, EVICTION_DEDUPE_MS)
    tallyOf(ledger, atMs, leaf)[2] += 1
    delete ledger.pendingProbeEvictions[pinGroup]
  } else {
    ledger.pendingProbeEvictions[pinGroup] = { node: leaf, atMs }
  }

  if (options.confirmedDead && !options.hasNextLeaf) {
    ledger.pendingConfirmedDeads[pinGroup] = {
      node: leaf,
      atMs,
      ...(pinned?.node === leaf ? { previousPinAtMs: pinned.atMs } : {})
    }
  }
}

/** 30 秒内同组同节点回钉（本机断网/清路由误报）：撤销已入账的实损强换或待观察的纯探针窗口。 */
export function rollbackPoolEviction(
  ledger: EvidenceLedger,
  pinGroup: string,
  pending: PendingConfirmedDead
): void {
  let removedCorroborated = false
  const list = ledger.poolEvictions[pending.node]
  if (list) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i] === pending.atMs) {
        list.splice(i, 1)
        removedCorroborated = true
        break
      }
    }
    if (list.length === 0) {
      delete ledger.poolEvictions[pending.node]
    }
  }

  const probe = ledger.pendingProbeEvictions[pinGroup]
  if (probe && probe.node === pending.node && probe.atMs === pending.atMs) {
    delete ledger.pendingProbeEvictions[pinGroup]
  }
  if (!removedCorroborated) {
    return
  }
  const tally = ledger.days[dayKey(pending.atMs)]?.[pending.node]
  if (tally && tally[2] > 0) {
    tally[2] -= 1
  }
}

/**
 * 幂等记录一次节点宕机波段（全系统传输层建连崩溃波段或稳定池连续 3 轮探活死亡踢出）：
 * 60 分钟内双向去重，确保实时总线入账、离线核心日志补扫与 app 日志探活踢出永不把同一场宕机双记为 2 次。
 */
export function recordOutageEpisode(
  ledger: EvidenceLedger,
  node: string,
  atMs: number
): boolean {
  if (!node || !Number.isFinite(atMs) || atMs <= 0) {
    return false
  }
  const list = (ledger.outageEpisodes[node] ??= [])
  if (list.some((prevAtMs) => Math.abs(atMs - prevAtMs) <= OUTAGE_EPISODE_MERGE_MS)) {
    return false
  }
  list.push(atMs)
  list.sort((a, b) => a - b)
  return true
}

export function pruneEvictionState(
  ledger: EvidenceLedger,
  nowMs: number,
  evictionRetentionMs: number,
  futureToleranceMs: number
): void {
  const evictionFloor = nowMs - evictionRetentionMs
  const ceiling = nowMs + futureToleranceMs
  for (const [node, records] of Object.entries(ledger.poolEvictions)) {
    const kept = records.filter((atMs) => atMs >= evictionFloor && atMs <= ceiling)
    if (kept.length > 0) {
      ledger.poolEvictions[node] = kept
    } else {
      delete ledger.poolEvictions[node]
    }
  }
  for (const [node, records] of Object.entries(ledger.outageEpisodes)) {
    const kept = records.filter((atMs) => atMs >= evictionFloor && atMs <= ceiling)
    if (kept.length > 0) {
      ledger.outageEpisodes[node] = kept
    } else {
      delete ledger.outageEpisodes[node]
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
