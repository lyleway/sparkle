// [INPUT] cursorNodeEvidenceSchema::EvidenceLedger (POS: 稳定度台账纯数据结构) ·
//         cursorNodeEvidenceScore::EVICTION_RETENTION_MS/SHORT_LIVED_EVICTION_WINDOW_MS/isSolidEvidence/NodeEvidence (POS: 72h/24h 窗口常量与准稳健判定) ·
//         cursorStablePoolRetireCore::isFrequentDeadEvidence (POS: 在位安全淘汰确凿劣化判定单一事实源)
// [OUTPUT] MAX_RECENT_LOSS_EVENTS · CursorNodeLossStatusColor · CursorNodeLossStatusBadge · buildCursorNodeLossSummaries · resolveCursorNodeLossStatus · formatCursorLossKindLabel · formatCursorLossTimestamp · formatCursorLossBadgeTooltip
// [POS] 代理页 Cursor 专用组节点「近 72h 真实损失记录」的纯汇总与格式化逻辑（零 IO、零时钟，主进程与渲染进程共用）：
//       从内存台账合并近 72h 的实损强换（区分 <45m 短命强切与普通实损强切）与单节点孤立真实断连，按时间倒序保留最近 5 条，
//       并复用 isSolidEvidence / isFrequentDeadEvidence 单一事实源输出卡片徽标与悬停时间线文案。

import type { EvidenceLedger } from './cursorNodeEvidenceSchema'
import {
  EVICTION_RETENTION_MS,
  isSolidEvidence,
  SHORT_LIVED_EVICTION_WINDOW_MS,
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
  'short-eviction': '短命强切',
  eviction: '实损强切',
  disconnect: '真实断流'
}

const LOSS_KIND_SORT_ORDER: Record<CursorNodeLossKind, number> = {
  'short-eviction': 0,
  eviction: 1,
  disconnect: 2
}

function isWithinWindow(atMs: number, nowMs: number, windowMs: number): boolean {
  const age = nowMs - atMs
  return age >= -FUTURE_TOLERANCE_MS && age <= windowMs
}

function collectNodeLossEvents(
  ledger: EvidenceLedger,
  node: string,
  nowMs: number
): CursorNodeLossEvent[] {
  const events: CursorNodeLossEvent[] = []
  for (const [atMs, shortLived] of ledger.poolEvictions[node] ?? []) {
    if (isWithinWindow(atMs, nowMs, EVICTION_RETENTION_MS)) {
      events.push({ atMs, kind: shortLived === 1 ? 'short-eviction' : 'eviction' })
    }
  }
  for (const atMs of ledger.clientDisconnects[node] ?? []) {
    if (isWithinWindow(atMs, nowMs, EVICTION_RETENTION_MS)) {
      events.push({ atMs, kind: 'disconnect' })
    }
  }
  events.sort(
    (a, b) => b.atMs - a.atMs || LOSS_KIND_SORT_ORDER[a.kind] - LOSS_KIND_SORT_ORDER[b.kind]
  )
  return events
}

/** 从内存台账组装按订阅原名索引的近 72h Cursor 真实损失摘要映射（零 IO）。 */
export function buildCursorNodeLossSummaries(
  ledger: EvidenceLedger,
  evidenceMap: ReadonlyMap<string, NodeEvidence>,
  nowMs: number
): Record<string, CursorPoolNodeLossSummary> {
  const names = new Set<string>([
    ...evidenceMap.keys(),
    ...Object.keys(ledger.poolEvictions),
    ...Object.keys(ledger.clientDisconnects)
  ])
  const result: Record<string, CursorPoolNodeLossSummary> = {}
  for (const name of names) {
    const ev = evidenceMap.get(name)
    const events = collectNodeLossEvents(ledger, name, nowMs)
    if (!ev && events.length === 0) {
      continue
    }
    const count24h = events.filter((event) =>
      isWithinWindow(event.atMs, nowMs, SHORT_LIVED_EVICTION_WINDOW_MS)
    ).length
    result[name] = {
      tier: ev?.tier ?? 'unknown',
      solid: isSolidEvidence(ev),
      degraded: isFrequentDeadEvidence(ev),
      count24h,
      count72h: events.length,
      recentLosses: events.slice(0, MAX_RECENT_LOSS_EVENTS)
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

/** 组装卡片行内实损徽标的悬停纯文本摘要（标题 + 最近明细）。 */
export function formatCursorLossBadgeTooltip(summary: CursorPoolNodeLossSummary): string {
  const status = resolveCursorNodeLossStatus(summary)
  const header = `近 72h 真实损失 ${summary.count72h} 次（24h ${summary.count24h} 次 · ${status.label}）`
  const lines = [
    header,
    ...summary.recentLosses.map(
      (event) => `${formatCursorLossTimestamp(event.atMs)} · ${formatCursorLossKindLabel(event.kind)}`
    )
  ]
  if (summary.count72h > summary.recentLosses.length) {
    lines.push(`…等共 ${summary.count72h} 次`)
  }
  return lines.join('\n')
}
