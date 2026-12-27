// [INPUT] @sparkle-core/cursorStablePoolHealthCore::formatContinuousDuration/formatCursorUptimeTooltip (POS: 连续运行时长与台账实绩悬停文案纯函数)
// [OUTPUT] CursorUptimeBadge
// [POS] `🎯 Cursor 专用` 当前激活节点卡片的紧凑连续在位时长徽章（中性色，不代表测速健康）：悬停展示起始时刻、池内连续判死轮次、稳定度分档、缓存台账实绩与 24h 实损。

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
    <span className="ml-1.5 text-foreground-500" title={formatCursorUptimeTooltip(status)}>
      · 在位 {label}
    </span>
  )
}

export default CursorUptimeBadge
