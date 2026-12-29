// [INPUT] cursorNodeEvidenceRoute::CONNECTION_BIRTH_SWITCH_MARGIN_MS (POS: 切叶握手重叠余量常量) ·
//         cursorNodeEvidenceSchema::EvidenceLedger/RecentClientDisconnect (POS: 节点稳定度台账的数据结构)
// [OUTPUT] CORRELATED_DISCONNECT_WINDOW_MS · ISOLATED_DISCONNECT_DEDUPE_MS · DISCONNECT_DIAG_EXONERATE_WINDOW_MS · isPreEvictionLingeringDisconnect · noteCorrelatedClientDisconnect · recordIsolatedClientDisconnect · exonerateClientDisconnects · removeNearbyClientDisconnects · pruneClientDisconnects
// [POS] 节点稳定度台账的真实客户端孤立断连追踪纯逻辑：负责 ±60 秒跨节点群体波动双向免责（后到断连同步回溯撤销先到节点记录）、
//       孤立断连实测诊断（`disconnect diag` 判 `node=alive` 或 `peer=failed`）90 秒窗单条最近匹配回溯免责、
//       与稳定池真实故障强切（poolEvictions）5 分钟联合去重及强切前滞留老连接（bornAtMs <= evAtMs + 5s）防同事故双记，以及 72 小时保留窗与 2 分钟滑动关联窗裁剪。

import { CONNECTION_BIRTH_SWITCH_MARGIN_MS } from './cursorNodeEvidenceRoute'
import type { EvidenceLedger, RecentClientDisconnect } from './cursorNodeEvidenceSchema'

/** ±60 秒内不同节点同时出现真实客户端断连视为共享本地/上游群体波动，免责不计为单节点长连接杀手罪证。 */
export const CORRELATED_DISCONNECT_WINDOW_MS = 60_000

/** 同节点孤立断连之间及与稳定池强换之间的联合去重窗口（5 分钟），避免多标签并发或同次故障双重记账。 */
export const ISOLATED_DISCONNECT_DEDUPE_MS = 5 * 60_000

/** 孤立断连诊断（`disconnect diag`）回溯免责窗口（90 秒，覆盖最坏轮询 + 静默 + 双槽排队 + 双探针延迟；每次仅撤销最近 1 条匹配断连，绝不跨免责多次独立事故）。 */
export const DISCONNECT_DIAG_EXONERATE_WINDOW_MS = 90_000
const DISCONNECT_DIAG_BEFORE_TOLERANCE_MS = 5_000

function pruneRecentWindow(
  recent: RecentClientDisconnect[],
  atMs: number,
  windowMs: number
): RecentClientDisconnect[] {
  return recent.filter((item) => atMs - item.atMs <= windowMs && item.atMs - atMs <= windowMs)
}

function appendRecentUnique(recent: RecentClientDisconnect[], node: string, atMs: number): void {
  if (!recent.some((item) => item.node === node && item.atMs === atMs)) {
    recent.push({ node, atMs })
  }
}

function clearCorrelatedPeerRecords(
  ledger: EvidenceLedger,
  node: string,
  atMs: number
): boolean {
  let correlated = false
  for (const item of ledger.recentClientDisconnects) {
    if (item.node === node || Math.abs(atMs - item.atMs) > CORRELATED_DISCONNECT_WINDOW_MS) {
      continue
    }
    correlated = true
    removeNearbyClientDisconnects(
      ledger.clientDisconnects,
      item.node,
      atMs,
      CORRELATED_DISCONNECT_WINDOW_MS
    )
  }
  return correlated
}

/**
 * 仅向关联窗口登记一条已由强换吸收的客户端断连（不新增孤立断连记录），
 * 确保 ±60 秒内其他节点随后断连时能识别跨节点群体波动并回溯免责。
 */
export function noteCorrelatedClientDisconnect(
  ledger: EvidenceLedger,
  node: string,
  atMs: number
): void {
  ledger.recentClientDisconnects = pruneRecentWindow(
    ledger.recentClientDisconnects,
    atMs,
    CORRELATED_DISCONNECT_WINDOW_MS
  )
  clearCorrelatedPeerRecords(ledger, node, atMs)
  appendRecentUnique(ledger.recentClientDisconnects, node, atMs)
}

/** 判断一条断连是否属于某次真实故障强切之前就已建立的滞留老连接（强切后超时不应重复记成第 2 次独立实损）。 */
export function isPreEvictionLingeringDisconnect(
  evictions: readonly number[] | undefined,
  atMs: number,
  bornAtMs?: number
): boolean {
  if (!evictions || evictions.length === 0 || bornAtMs === undefined || !Number.isFinite(bornAtMs)) {
    return false
  }
  return evictions.some(
    (evAtMs) => atMs >= evAtMs && bornAtMs <= evAtMs + CONNECTION_BIRTH_SWITCH_MARGIN_MS
  )
}

/**
 * 记录一条独立真实客户端传输断连：
 * 1) 若 ±60 秒内存在不同节点断连，判定为跨节点群体波动，回溯撤销他节点记录且本条不落账；
 * 2) 若同节点 5 分钟内已有强换/孤立断连，或该连接出生在某次强换之前并在强换后才断流，归并到同一次事故防双记；
 * 3) 否则落入 `ledger.clientDisconnects[node]`。
 */
export function recordIsolatedClientDisconnect(
  ledger: EvidenceLedger,
  node: string,
  atMs: number,
  bornAtMs?: number
): boolean {
  ledger.recentClientDisconnects = pruneRecentWindow(
    ledger.recentClientDisconnects,
    atMs,
    CORRELATED_DISCONNECT_WINDOW_MS
  )
  const correlated = clearCorrelatedPeerRecords(ledger, node, atMs)
  appendRecentUnique(ledger.recentClientDisconnects, node, atMs)
  if (correlated) {
    return false
  }
  const evictions = ledger.poolEvictions[node]
  if (
    evictions?.some((evAtMs) => Math.abs(atMs - evAtMs) < ISOLATED_DISCONNECT_DEDUPE_MS) ||
    isPreEvictionLingeringDisconnect(evictions, atMs, bornAtMs)
  ) {
    return false
  }
  const list = (ledger.clientDisconnects[node] ??= [])
  if (list.some((prevAtMs) => Math.abs(atMs - prevAtMs) < ISOLATED_DISCONNECT_DEDUPE_MS)) {
    return false
  }
  list.push(atMs)
  return true
}

/** 当 `disconnect diag` 实测证明节点存活或同行节点同挂（共享链路波动）时，回溯撤销窗口内最近 1 条已落账的孤立断连并返回被撤销时间戳（供回减天级失败计数与清理残留 `lastNodeFailureAtMs`）。 */
export function exonerateClientDisconnects(
  clientDisconnects: Record<string, number[]>,
  node: string,
  diagAtMs: number,
  windowMs: number = DISCONNECT_DIAG_EXONERATE_WINDOW_MS
): number[] {
  const list = clientDisconnects[node]
  if (!list || list.length === 0) {
    return []
  }
  let bestIndex = -1
  let bestTs = Number.NEGATIVE_INFINITY
  for (let i = 0; i < list.length; i += 1) {
    const ts = list[i]
    const delta = diagAtMs - ts
    if (delta >= -DISCONNECT_DIAG_BEFORE_TOLERANCE_MS && delta <= windowMs && ts >= bestTs) {
      bestTs = ts
      bestIndex = i
    }
  }
  if (bestIndex === -1) {
    return []
  }
  const removed = list[bestIndex]
  const kept = list.filter((_, idx) => idx !== bestIndex)
  if (kept.length > 0) {
    clientDisconnects[node] = kept
  } else {
    delete clientDisconnects[node]
  }
  return [removed]
}

/** 当同节点随后记入强换或触发群体波动免责时，移除窗口内已落账的孤立断连时间戳。 */
export function removeNearbyClientDisconnects(
  clientDisconnects: Record<string, number[]>,
  node: string,
  atMs: number,
  windowMs: number
): void {
  const list = clientDisconnects[node]
  if (!list) {
    return
  }
  const kept = list.filter((ts) => Math.abs(atMs - ts) > windowMs)
  if (kept.length > 0) {
    clientDisconnects[node] = kept
  } else {
    delete clientDisconnects[node]
  }
}

/** 裁剪超出 72 小时保留窗的孤立断连记录与超出 2 分钟的关联滑动窗。 */
export function pruneClientDisconnects(
  ledger: EvidenceLedger,
  nowMs: number,
  retentionMs: number,
  futureToleranceMs: number
): void {
  const floor = nowMs - retentionMs
  const ceiling = nowMs + futureToleranceMs
  for (const [node, list] of Object.entries(ledger.clientDisconnects)) {
    const kept = list.filter((atMs) => atMs >= floor && atMs <= ceiling)
    if (kept.length > 0) {
      ledger.clientDisconnects[node] = kept
    } else {
      delete ledger.clientDisconnects[node]
    }
  }
  const recentFloor = nowMs - CORRELATED_DISCONNECT_WINDOW_MS * 2
  ledger.recentClientDisconnects = ledger.recentClientDisconnects.filter(
    (item) => item.atMs >= recentFloor && item.atMs <= ceiling
  )
}
