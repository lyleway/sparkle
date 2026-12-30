// [INPUT] cursorNodeEvidenceCore::EVICTION_CORROBORATION_WINDOW_MS/NodeEvidence (POS: 后验佐证窗口常量与证据类型) ·
//         cursorNodeEvidenceStore::getCachedCursorNodeEvidence/getCachedCursorNodeLosses/getCachedGroupLastSwitchAtMs/refreshCursorNodeEvidence/warmCursorNodeEvidenceCache (POS: 节点稳定度台账内存只读缓存、预热与增量刷新) ·
//         cursorProxyGroup::CursorDedicatedGroupName (POS: Sparkle 分组命名类型) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池原名剥离) ·
//         cursorStablePoolHealthCore::CursorPoolHealthTracker (POS: Cursor 稳定池单组状态追踪器) ·
//         cursorStablePoolRetireCore::isFrequentDeadEvidence (POS: 节点稳定度确凿劣化判定单一事实源) ·
//         proxyProbeQualityCore::ProbeQualitySummary (POS: 节点实时探活历史质量判定)
// [OUTPUT] EVICTION_REFRESH_DELAY_MS · DIAG_EXONERATION_REFRESH_DELAY_MS · warmCursorEvidenceCache · getCursorEvidenceMap · getCachedGroupLastSwitchAtMs · setCachedPoolProbeQuality · getCachedPoolProbeQuality · isCursorNodeEvidenceDegraded · collectDegradedOriginalNames · registerCursorEvidenceRefreshListener · cancelPostFailoverEvidenceRefresh · schedulePostFailoverEvidenceRefresh · scheduleDiagExonerationEvidenceRefresh · buildCursorPoolStatus
// [POS] Cursor 稳定池运行时的离线台账只读视图、启动缓存预热与切换/免责后去抖补刷辅助（稳态零写盘零定时器）：
//       与 `cursorStablePoolHealthRuntime` 协作，把启动 JSON 预热、切换后 65 秒证据补刷、孤立断流免责后 2 秒即时补刷与代理页零磁盘读快照从主切换执行器中解耦。

import { EVICTION_CORROBORATION_WINDOW_MS, type NodeEvidence } from './cursorNodeEvidenceCore'
import {
  getCachedCursorNodeEvidence,
  getCachedCursorNodeLosses,
  getCachedGroupLastSwitchAtMs,
  refreshCursorNodeEvidence,
  warmCursorNodeEvidenceCache
} from './cursorNodeEvidenceStore'

export { getCachedGroupLastSwitchAtMs }
export const warmCursorEvidenceCache = warmCursorNodeEvidenceCache
import type { CursorDedicatedGroupName } from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'
import type { CursorPoolHealthTracker } from './cursorStablePoolHealthCore'
import { isFrequentDeadEvidence } from './cursorStablePoolRetireCore'
import type { ProbeQualitySummary } from './proxyProbeQualityCore'

/** failover 后跨过 60 秒后验佐证窗再增量补刷一次台账（+5 秒日志落盘余量），把实损感知盲窗从 30 分钟压到 65 秒。 */
export const EVICTION_REFRESH_DELAY_MS = EVICTION_CORROBORATION_WINDOW_MS + 5_000

/** `disconnect diag` 产出免责结论（`node=alive` / `peer=failed`）后 2 秒防抖补刷台账，将误判 `bad` 悬空盲窗从 30 分钟压到秒级。 */
export const DIAG_EXONERATION_REFRESH_DELAY_MS = 2_000

let postFailoverRefreshTimer: NodeJS.Timeout | undefined
let postFailoverRefreshDueAtMs = 0
let pendingFollowUpDelayMs: number | undefined
let evidenceRefreshListener: (() => void) | undefined
let cachedProbeQuality: ReadonlyMap<string, ProbeQualitySummary> = new Map()

/** 更新主进程内存中的实时探活质量快照，供 Pin 疏散与故障切换 O(1) 同步避让滑坡席位。 */
export function setCachedPoolProbeQuality(
  quality: ReadonlyMap<string, ProbeQualitySummary>
): void {
  cachedProbeQuality = quality
}

/** 读取主进程内存中最新缓存的节点探活质量快照（零磁盘 IO）。 */
export function getCachedPoolProbeQuality(): ReadonlyMap<string, ProbeQualitySummary> {
  return cachedProbeQuality
}

function mergeFollowUpDelay(current: number | undefined, next: number): number {
  return current === undefined ? next : Math.min(current, next)
}

/** 注册台账补刷完成监听，供 Pin 运行时在切后 65s 补刷落盘后立即无损疏散新晋劣化席位。 */
export function registerCursorEvidenceRefreshListener(
  listener: (() => void) | undefined
): void {
  evidenceRefreshListener = listener
}

/** 读取主进程内存中已缓存的节点稳定度证据（零磁盘 IO），供同轮防撞与选路复用同一快照。 */
export function getCursorEvidenceMap(
  nowMs: number = Date.now()
): ReadonlyMap<string, NodeEvidence> {
  return getCachedCursorNodeEvidence(nowMs)
}

/** 查询池节点在离线稳定度台账或实时探活质量中是否已确凿劣化（纯内存 O(1) 读，供三组防撞协调跳过待淘汰坏席位）。 */
export function isCursorNodeEvidenceDegraded(
  poolNode: string,
  nowMs: number = Date.now()
): boolean {
  const originalName = originalNodeNameOf(poolNode)
  if (!originalName) {
    return false
  }
  return isFrequentDeadEvidence(
    getCachedCursorNodeEvidence(nowMs).get(originalName),
    cachedProbeQuality.get(originalName)
  )
}

export function collectDegradedOriginalNames(
  evidence: ReadonlyMap<string, NodeEvidence>,
  probeQuality: ReadonlyMap<string, ProbeQualitySummary> = cachedProbeQuality
): ReadonlySet<string> {
  const degraded = new Set<string>()
  const names = new Set<string>([...evidence.keys(), ...probeQuality.keys()])
  for (const name of names) {
    if (isFrequentDeadEvidence(evidence.get(name), probeQuality.get(name))) {
      degraded.add(name)
    }
  }
  return degraded
}

/** 取消尚未触发的 failover / 免责证据补刷定时器（供测试收尾清理）。 */
export function cancelPostFailoverEvidenceRefresh(): void {
  if (postFailoverRefreshTimer) {
    clearTimeout(postFailoverRefreshTimer)
    postFailoverRefreshTimer = undefined
  }
  postFailoverRefreshDueAtMs = 0
  pendingFollowUpDelayMs = undefined
}

function scheduleEvidenceRefreshIn(delayMs: number): void {
  const targetAtMs = Date.now() + delayMs
  if (postFailoverRefreshTimer) {
    // 若已有更晚的定时器（如 65s failover 补刷）而新到达更急的 2s 免责补刷，提前至 2s 并保留被挤占的剩余窗口作为后续复刷
    if (targetAtMs < postFailoverRefreshDueAtMs) {
      const remainingLaterMs = Math.max(delayMs, postFailoverRefreshDueAtMs - targetAtMs)
      clearTimeout(postFailoverRefreshTimer)
      postFailoverRefreshTimer = undefined
      pendingFollowUpDelayMs = mergeFollowUpDelay(pendingFollowUpDelayMs, remainingLaterMs)
    } else {
      pendingFollowUpDelayMs = mergeFollowUpDelay(pendingFollowUpDelayMs, delayMs)
      return
    }
  }
  postFailoverRefreshDueAtMs = targetAtMs
  postFailoverRefreshTimer = setTimeout(() => {
    postFailoverRefreshTimer = undefined
    postFailoverRefreshDueAtMs = 0
    const followUpDelay = pendingFollowUpDelayMs
    pendingFollowUpDelayMs = undefined
    void refreshCursorNodeEvidence(Date.now())
      .then(() => {
        evidenceRefreshListener?.()
      })
      .catch(() => undefined)
      .finally(() => {
        const nextDelay =
          followUpDelay !== undefined
            ? mergeFollowUpDelay(pendingFollowUpDelayMs, followUpDelay)
            : pendingFollowUpDelayMs
        pendingFollowUpDelayMs = undefined
        if (nextDelay !== undefined) {
          scheduleEvidenceRefreshIn(nextDelay)
        }
      })
  }, delayMs)
  postFailoverRefreshTimer.unref()
}

export function schedulePostFailoverEvidenceRefresh(): void {
  scheduleEvidenceRefreshIn(EVICTION_REFRESH_DELAY_MS)
}

/** 孤立断流双探测实测免责后 2 秒防抖补刷内存台账，避免健康老牌 TCP 误背 `bad` 标签等待 30 分钟。 */
export function scheduleDiagExonerationEvidenceRefresh(): void {
  scheduleEvidenceRefreshIn(DIAG_EXONERATION_REFRESH_DELAY_MS)
}

/** 代理页 IPC 零磁盘读快照组装：直接读取主进程内存中各 Cursor 专用组的连续运行时长、缓存台账实绩与各节点近 72h 真实损失记录。 */
export function buildCursorPoolStatus(
  trackers: ReadonlyMap<CursorDedicatedGroupName, CursorPoolHealthTracker>,
  nowMs: number = Date.now()
): CursorPoolSnapshot {
  const evidenceMap = getCachedCursorNodeEvidence(nowMs)
  const groups: CursorPoolStatusMap = {}
  for (const [group, tracker] of trackers) {
    const snap = tracker.snapshot()
    if (!snap.activeNode || snap.sinceMs <= 0) {
      groups[group] = { activeNode: '', originalName: '', sinceMs: 0 }
      continue
    }
    const ev = evidenceMap.get(snap.originalName)
    groups[group] = {
      activeNode: snap.activeNode,
      originalName: snap.originalName,
      sinceMs: snap.sinceMs,
      ...(ev
        ? {
            attempts: Math.round(ev.attempts),
            failures: Math.round(ev.attempts * ev.failureRate),
            failureRate: ev.failureRate,
            tier: ev.tier,
            ...(ev.evictions24h !== undefined ? { evictions24h: ev.evictions24h } : {}),
            ...(ev.clientDisconnects24h !== undefined
              ? { clientDisconnects24h: ev.clientDisconnects24h }
              : {}),
            ...(ev.outages24h && ev.outages24h > 0 ? { outages24h: ev.outages24h } : {})
          }
        : {})
    }
  }
  return { groups, nodes: getCachedCursorNodeLosses(nowMs, evidenceMap) }
}
