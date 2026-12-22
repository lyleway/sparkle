// [INPUT] cursorNodeEvidenceSchema::EvidenceLedger (POS: 稳定度台账纯数据结构) ·
//         cursorNodeEvidenceScore::EVICTION_RETENTION_MS/LOSS_WINDOW_24H_MS/isSolidEvidence/NodeEvidence (POS: 72h/24h 窗口常量与准稳健判定) ·
//         cursorStablePoolRetireCore::isFrequentDeadEvidence (POS: 在位安全淘汰确凿劣化判定单一事实源)
// [OUTPUT] MAX_RECENT_LOSS_EVENTS · CursorNodeLossStatusColor · CursorNodeLossStatusBadge · buildCursorNodeLossSummaries · resolveCursorNodeLossStatus · formatCursorLossKindLabel · formatCursorLossTimestamp · formatCursorLossBadgeTooltip
// [POS] 代理页 Cursor 专用组节点「近 72h 真实损失记录」的纯汇总与格式化逻辑（零 IO、零时钟，主进程与渲染进程共用）：
//       从内存台账合并近 72h 的真实故障强切与单节点孤立真实断连，按时间倒序保留最近 5 条，
//       并复用 isSolidEvidence / isFrequentDeadEvidence 单一事实源输出卡片徽标与悬停时间线文案。

import type { EvidenceLedger } from './cursorNodeEvidenceSchema'
import {
  EVICTION_RETENTION_MS,
  isSolidEvidence,
  LOSS_WINDOW_24H_MS,
  type NodeEvidence
} from './cursorNodeEvidenceScore'
import { isFrequentDeadEvidence } from './cursorStablePoolRetireCore'

/** 悬停明细最多展示的近期真实损失条数。 */
export const MAX_RECENT_LOSS_EVENTS = 5

const FUTURE_TOLERANCE_MS = 5 * 60_000

export type CursorNodeLossStatusColor = 'success' | 'accent' | 'warning' | 'danger' | 'default'

export interface CursorNodeLossStatusBadge {
  readonly label: string
  readonly color: CursorNodeLossStatusColor
}

const LOSS_KIND_LABELS: Record<CursorNodeLossKind, string> = {
  eviction: '真实故障强切',
  disconnect: '真实断流',
  outage: '节点宕机'
}

const LOSS_KIND_SORT_ORDER: Record<CursorNodeLossKind, number> = {
  eviction: 0,
  disconnect: 1,
  outage: 2
}

function isWithinWindow(atMs: number, nowMs: number, windowMs: number): boolean {
  const age = nowMs - atMs
  return age >= -FUTURE_TOLERANCE_MS && age <= windowMs
}

function collectNodeEvents(
  ledger: EvidenceLedger,
  node: string,
  nowMs: number
): {
  readonly businessEvents: CursorNodeLossEvent[]
  readonly outageEvents: CursorNodeLossEvent[]
  readonly combined: CursorNodeLossEvent[]
} {
  const businessEvents: CursorNodeLossEvent[] = []
  const outageEvents: CursorNodeLossEvent[] = []
  for (const atMs of ledger.poolEvictions[node] ?? []) {
    if (isWithinWindow(atMs, nowMs, EVICTION_RETENTION_MS)) {
      businessEvents.push({ atMs, kind: 'eviction' })
    }
  }
  for (const atMs of ledger.clientDisconnects[node] ?? []) {
    if (isWithinWindow(atMs, nowMs, EVICTION_RETENTION_MS)) {
      businessEvents.push({ atMs, kind: 'disconnect' })
    }
  }
  for (const atMs of ledger.outageEpisodes[node] ?? []) {
    if (isWithinWindow(atMs, nowMs, EVICTION_RETENTION_MS)) {
      outageEvents.push({ atMs, kind: 'outage' })
    }
  }
  const combined = [...businessEvents, ...outageEvents].sort(
    (a, b) => b.atMs - a.atMs || LOSS_KIND_SORT_ORDER[a.kind] - LOSS_KIND_SORT_ORDER[b.kind]
  )
  return { businessEvents, outageEvents, combined }
}

/** 从内存台账组装按订阅原名索引的近 72h Cursor 真实损失与节点宕机摘要映射（零 IO）。 */
export function buildCursorNodeLossSummaries(
  ledger: EvidenceLedger,
  evidenceMap: ReadonlyMap<string, NodeEvidence>,
  nowMs: number
): Record<string, CursorPoolNodeLossSummary> {
  const names = new Set<string>([
    ...evidenceMap.keys(),
    ...Object.keys(ledger.poolEvictions),
    ...Object.keys(ledger.clientDisconnects),
    ...Object.keys(ledger.outageEpisodes)
  ])
  const result: Record<string, CursorPoolNodeLossSummary> = {}
  for (const name of names) {
    const ev = evidenceMap.get(name)
    const { businessEvents, outageEvents, combined } = collectNodeEvents(ledger, name, nowMs)
    if (!ev && combined.length === 0) {
      continue
    }
    const count24h = businessEvents.filter((event) =>
      isWithinWindow(event.atMs, nowMs, LOSS_WINDOW_24H_MS)
    ).length
    const outageCount24h = outageEvents.filter((event) =>
      isWithinWindow(event.atMs, nowMs, LOSS_WINDOW_24H_MS)
    ).length
    result[name] = {
      tier: ev?.tier ?? 'unknown',
      solid: isSolidEvidence(ev),
      degraded: isFrequentDeadEvidence(ev),
      count24h,
      count72h: businessEvents.length,
      ...(outageEvents.length > 0
        ? { outageCount24h, outageCount72h: outageEvents.length }
        : {}),
      recentLosses: combined.slice(0, MAX_RECENT_LOSS_EVENTS)
    }
  }
  return result
}

/** 根据节点台账实绩生成状态标签与语义色（单一事实源）。 */
export function resolveCursorNodeLossStatus(
  summary: CursorPoolNodeLossSummary
): CursorNodeLossStatusBadge {
  if (summary.tier === 'bad') {
    return { label: '已禁赛', color: 'danger' }
  }
  if (summary.degraded) {
    return { label: '待淘汰', color: 'danger' }
  }
  if (summary.tier === 'proven') {
    return { label: '金牌', color: 'success' }
  }
  if (summary.solid) {
    return { label: '准稳健', color: 'accent' }
  }
  return { label: '观察中', color: 'default' }
}

/** 真实损失事件的人话标签。 */
export function formatCursorLossKindLabel(kind: CursorNodeLossKind): string {
  return LOSS_KIND_LABELS[kind]
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** 将毫秒时间戳格式化为紧凑本地时间 `MM-DD HH:mm`。 */
export function formatCursorLossTimestamp(atMs: number): string {
  const date = new Date(atMs)
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** 组装卡片行内实损/宕机徽标的悬停纯文本摘要（标题 + 最近明细）。 */
export function formatCursorLossBadgeTooltip(summary: CursorPoolNodeLossSummary): string {
  const status = resolveCursorNodeLossStatus(summary)
  const outages72h = summary.outageCount72h ?? 0
  const outages24h = summary.outageCount24h ?? 0
  const header =
    summary.count72h === 0 && outages72h > 0
      ? `近 72h 节点宕机 ${outages72h} 次（24h ${outages24h} 次 · ${status.label}）`
      : `近 72h 真实损失 ${summary.count72h} 次（24h ${summary.count24h} 次${outages72h > 0 ? ` · 节点宕机 ${outages72h} 次` : ''} · ${status.label}）`
  const totalEvents = summary.count72h + outages72h
  const lines = [
    header,
    ...summary.recentLosses.map(
      (event) => `${formatCursorLossTimestamp(event.atMs)} · ${formatCursorLossKindLabel(event.kind)}`
    )
  ]
  if (totalEvents > summary.recentLosses.length) {
    lines.push(`…等共 ${totalEvents} 次`)
  }
  return lines.join('\n')
}
