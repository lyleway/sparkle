// [INPUT] @sparkle-core/cursorStablePoolHealthCore::formatContinuousDuration/formatCursorUptimeTooltip (POS: 连续运行时长与台账实绩悬停文案纯函数)
// [OUTPUT] CursorUptimeBadge
// [POS] `🎯 Cursor 专用` 当前激活节点卡片的紧凑连续运行时长徽章：显示本次连续在位时长，悬停展示起始时刻、稳定度分档、缓存台账实绩与 24h 实损。

import React from 'react'
import {
  formatContinuousDuration,
  formatCursorUptimeTooltip
} from '@sparkle-core/cursorStablePoolHealthCore'

interface Props {
  status: CursorPoolStatus
}

const CursorUptimeBadge: React.FC<Props> = ({ status }) => {
  if (status.sinceMs <= 0) {
    return null
  }
  const label = formatContinuousDuration(Date.now() - status.sinceMs)
  return (
    <span
      className="ml-1.5 text-success-600 dark:text-success-400"
      title={formatCursorUptimeTooltip(status)}
    >
      · 连续 {label}
    </span>
  )
}

export default CursorUptimeBadge
