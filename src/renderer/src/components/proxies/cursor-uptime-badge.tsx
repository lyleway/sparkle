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
  const parts = [`自 ${formatClockTime(status.sinceMs)} 起连续在位（未切换节点，不代表测速健康）`]
  if (typeof status.deadStrikes === 'number' && typeof status.deadStrikesToEvict === 'number') {
    parts.push(
      status.deadStrikes > 0
        ? `池内连续判死 ${status.deadStrikes}/${status.deadStrikesToEvict} 轮（达 ${status.deadStrikesToEvict} 轮淘汰）`
        : `池内体检 0/${status.deadStrikesToEvict} 轮判死`
    )
  }
  if (typeof status.attempts === 'number' && status.attempts > 0) {
    const fails = status.failures ?? 0
    const pct = ((status.failureRate ?? 0) * 100).toFixed(2)
    parts.push(`近期 ${status.attempts} 次 / ${fails} 失败 (${pct}%)`)
  }
  return parts.join(' · ')
}

const CursorUptimeBadge: React.FC<Props> = ({ status }) => {
  if (status.sinceMs <= 0) {
    return null
  }
  const label = formatContinuousDuration(Date.now() - status.sinceMs)
  return (
    <span className="ml-1.5 text-foreground-500" title={buildTooltip(status)}>
      · 在位 {label}
    </span>
  )
}

export default CursorUptimeBadge
