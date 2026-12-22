// [INPUT] @sparkle-core/cursorPoolNodeLossCore::formatCursorLossBadgeTooltip (POS: Cursor 节点近 72h 实损悬停文案纯函数)
// [OUTPUT] CursorLossBadge
// [POS] 代理页 Cursor 专用组节点卡片行内紧凑实损徽标：近 72h 零实损时不渲染，有实损时展示 `· 损 N`（已禁赛或待淘汰标红、其余标琥珀色），悬停展示近期损失明细。

import React from 'react'
import { formatCursorLossBadgeTooltip } from '@sparkle-core/cursorPoolNodeLossCore'

interface Props {
  summary: CursorPoolNodeLossSummary
}

const CursorLossBadge: React.FC<Props> = ({ summary }) => {
  if (summary.count72h <= 0) {
    return null
  }
  const isSevere = summary.degraded || summary.tier === 'bad'
  const colorClass = isSevere
    ? 'text-danger-600 dark:text-danger-400'
    : 'text-warning-600 dark:text-warning-400'

  return (
    <span
      className={`ml-1.5 font-medium ${colorClass}`}
      title={formatCursorLossBadgeTooltip(summary)}
    >
      · 损 {summary.count72h}
    </span>
  )
}

export default CursorLossBadge
