// [INPUT] @renderer/hooks/use-probe-warmup::useProbeWarmup (POS: 内核启动测速预热标志订阅)
// [OUTPUT] ProbeWarmupChip: 页头冷启动测速预热轻提示组件
// [POS] 代理页页头提示：在后台冷启动批量排序期间展示轻提示，不遮盖各节点卡片的真实状态。
import { Chip, Spinner, Tooltip } from '@heroui/react'
import React from 'react'
import { useProbeWarmup } from '@renderer/hooks/use-probe-warmup'

/** 内核刚启动、批量测速未完成时的页头提示；窗口结束后不渲染。 */
const ProbeWarmupChip: React.FC = () => {
  const warmingUp = useProbeWarmup()
  if (!warmingUp) return null

  return (
    <Tooltip content="内核刚启动，后台正在补全延迟排序。下方节点均展示真实状态，可正常切换。">
      <Chip
        size="sm"
        variant="flat"
        color="warning"
        className="app-nodrag"
        startContent={<Spinner size="sm" color="warning" className="scale-75" />}
      >
        测速预热中
      </Chip>
    </Tooltip>
  )
}

export default ProbeWarmupChip
