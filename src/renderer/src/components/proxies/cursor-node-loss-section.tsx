// [INPUT] @heroui-v3/react::Chip/Separator (POS: 详情浮层统一主题组件) ·
//         @sparkle-core/cursorPoolNodeLossCore::formatCursorLossKindLabel/formatCursorLossTimestamp/resolveCursorNodeLossStatus (POS: 节点近 72h 实损状态与时间线纯格式化函数)
// [OUTPUT] CursorNodeLossSection
// [POS] 节点详情浮窗内 Cursor 专用组专属的「Cursor 72h 实损」分区：展示稳定度状态标签、24h/72h 真实损失计数与最近最多 5 条倒序实损时间线。

import { Chip, Separator } from '@heroui-v3/react'
import {
  formatCursorLossKindLabel,
  formatCursorLossTimestamp,
  resolveCursorNodeLossStatus
} from '@sparkle-core/cursorPoolNodeLossCore'
import React from 'react'

interface Props {
  summary: CursorPoolNodeLossSummary | null
}

function lossKindColorClass(kind: CursorNodeLossKind): string {
  return kind === 'eviction' || kind === 'outage' ? 'text-danger' : 'text-warning'
}

const CursorNodeLossSection: React.FC<Props> = ({ summary }) => {
  const status = summary
    ? resolveCursorNodeLossStatus(summary)
    : { label: '观察中', color: 'default' as const }
  const outages72h = summary?.outageCount72h ?? 0
  const totalEvents = (summary?.count72h ?? 0) + outages72h

  return (
    <>
      <Separator variant="tertiary" />
      <div className="px-3 pt-2 pb-2.5">
        <div className="flex items-center justify-between gap-2 mb-1.5">
          <span className="text-[10px] text-muted">Cursor 72h 实损</span>
          <Chip color={status.color} variant="soft" size="sm">
            {status.label}
          </Chip>
        </div>
        {!summary ? (
          <span className="text-[10px] text-muted/60">暂无台账记录</span>
        ) : totalEvents === 0 ? (
          <span className="text-[10px] text-success">72h 零实损</span>
        ) : (
          <>
            <div className="text-[10px] text-muted mb-1">
              24h {summary.count24h} 次 · 72h {summary.count72h} 次
              {outages72h > 0 ? ` · 宕机 ${outages72h} 次` : ''}
            </div>
            <div className="flex flex-col gap-0.5">
              {summary.recentLosses.map((event, index) => (
                <div
                  key={`${event.atMs}-${event.kind}-${index}`}
                  className="flex items-center justify-between gap-2 text-[10px]"
                >
                  <span className="font-mono text-muted">
                    {formatCursorLossTimestamp(event.atMs)}
                  </span>
                  <span className={lossKindColorClass(event.kind)}>
                    {formatCursorLossKindLabel(event.kind)}
                  </span>
                </div>
              ))}
              {totalEvents > summary.recentLosses.length && (
                <div className="text-[10px] text-muted/60 mt-0.5">
                  …等共 {totalEvents} 次
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </>
  )
}

export default CursorNodeLossSection
