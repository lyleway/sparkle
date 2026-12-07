import { Tooltip } from '@heroui/react'
import dayjs from 'dayjs'
import React from 'react'
import { useStaleMergeSources } from '@renderer/hooks/use-stale-merge-sources'
import {
  mergeProfileUpdateCardLabel,
  mergeProfileUpdateTooltipLabel,
  subscriptionUpdateCardLabel,
  subscriptionUpdateTooltipLabel
} from '@sparkle-core/profileSubscriptionDisplayCore'
import { staleSubscription, type StaleSubscription } from '@sparkle-core/subscriptionStalenessCore'

interface Props {
  item: ProfileItem
  /** 侧栏卡片面积小，悬浮提示等一会儿再弹出，避免鼠标掠过时遮住卡片。 */
  tooltipDelay?: number
}

function updateTexts(
  item: ProfileItem,
  staleSources: readonly StaleSubscription[]
): { label: string; tooltip: string } {
  const relativeLabel = dayjs(item.updated).fromNow()
  if (item.merge) {
    return {
      label: mergeProfileUpdateCardLabel(item.updated, relativeLabel, staleSources),
      tooltip: mergeProfileUpdateTooltipLabel(item.updated, staleSources)
    }
  }
  const stale = staleSubscription(item, Date.now())
  return {
    label: subscriptionUpdateCardLabel(
      item.updated,
      relativeLabel,
      item.updateTime,
      item.interval,
      stale
    ),
    tooltip: subscriptionUpdateTooltipLabel(item.updated, item.updateTime, item.interval, stale)
  }
}

/**
 * 订阅卡片上的更新时间行：合并订阅显示跟随来源的重建时间，其余订阅显示定时与更新时间。
 * 订阅或其来源已经停更时带 ⚠，悬浮提示说明多久没更新成功。
 */
const SubscriptionUpdateLabel: React.FC<Props> = ({ item, tooltipDelay }) => {
  const staleSources = useStaleMergeSources(item)
  const { label, tooltip } = updateTexts(item, staleSources)

  return (
    <Tooltip delay={tooltipDelay} placement="left" content={tooltip}>
      <small className="cursor-default">{label}</small>
    </Tooltip>
  )
}

export default SubscriptionUpdateLabel
