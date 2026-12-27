// [INPUT] @sparkle-core/cursorPoolNodeLossCore::formatCursorLossBadgeTooltip (POS: Cursor 节点近 72h 实损悬停文案纯函数)
// [OUTPUT] CursorLossBadge
// [POS] 代理页 Cursor 专用组节点卡片行内紧凑实损/宕机徽标：近 72h 零实损且零宕机时不渲染，有业务实损展示 `· 损 N`，仅传输宕机展示 `· 宕 M`（已禁赛或待淘汰标红、其余标琥珀色），悬停展示近期明细。

import React from 'react'
import { formatCursorLossBadgeTooltip } from '@sparkle-core/cursorPoolNodeLossCore'

interface Props {
  summary: CursorPoolNodeLossSummary
}

const CursorLossBadge: React.FC<Props> = ({ summary }) => {
  const outages72h = summary.outageCount72h ?? 0
  if (summary.count72h <= 0 && outages72h <= 0) {
    return null
  }
  const isSevere = summary.degraded || summary.tier === 'bad'
  const colorClass = isSevere
    ? 'text-danger-600 dark:text-danger-400'
    : 'text-warning-600 dark:text-warning-400'
  const badgeText =
    summary.count72h > 0 && outages72h > 0
      ? `· 损 ${summary.count72h}/宕 ${outages72h}`
      : summary.count72h > 0
        ? `· 损 ${summary.count72h}`
        : `· 宕 ${outages72h}`

  return (
    <span
      className={`ml-1.5 font-medium ${colorClass}`}
      title={formatCursorLossBadgeTooltip(summary)}
    >
      {badgeText}
    </span>
  )
}

export default CursorLossBadge
