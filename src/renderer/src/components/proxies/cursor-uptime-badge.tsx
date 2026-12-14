// [INPUT] @sparkle-core/cursorStablePoolHealthCore::formatContinuousDuration (POS: 连续运行时长格式化纯函数)
// [OUTPUT] CursorUptimeBadge
// [POS] `🎯 Cursor 专用` 当前激活节点卡片的紧凑连续运行时长徽章：显示本次连续在位时长，悬停展示起始时刻与缓存台账实绩。

import React from 'react'
import { formatContinuousDuration } from '@sparkle-core/cursorStablePoolHealthCore'

interface Props {
  status: CursorPoolStatus
}

function formatClockTime(atMs: number): string {
  const date = new Date(atMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function buildTooltip(status: CursorPoolStatus): string {
  const since = `自 ${formatClockTime(status.sinceMs)} 起连续运行`
  if (typeof status.attempts !== 'number' || status.attempts <= 0) {
    return since
  }
  const fails = status.failures ?? 0
  const pct = ((status.failureRate ?? 0) * 100).toFixed(2)
  return `${since} · 近期 ${status.attempts} 次 / ${fails} 失败 (${pct}%)`
}

const CursorUptimeBadge: React.FC<Props> = ({ status }) => {
  if (status.sinceMs <= 0) {
    return null
  }
  const label = formatContinuousDuration(Date.now() - status.sinceMs)
  return (
    <span className="ml-1.5 text-success-600 dark:text-success-400" title={buildTooltip(status)}>
      · 连续 {label}
    </span>
  )
}

export default CursorUptimeBadge
