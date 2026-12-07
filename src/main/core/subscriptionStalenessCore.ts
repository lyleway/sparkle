// [INPUT] 订阅列表（type · url · autoUpdate · updateTime · interval · updated · merge）
// [OUTPUT] StaleSubscription · staleSubscription · staleMergeSources
// [POS] 订阅停更判定（纯函数，卡片展示用）：自动更新持续失败时，订阅卡片仍写着「更新 N 天前」，
// 用户从卡片上看不出它已经坏了；合并订阅更糟——只读来源的本地文件，来源停更时它照常显示「刚重建」，
// 却在沿用来源的旧节点。错过 ≥ 2 个更新周期才算停更：睡眠或断网错过一个计划时刻是常态，不该惊动用户。

const MS_PER_HOUR = 60 * 60 * 1000
const MS_PER_DAY = 24 * MS_PER_HOUR

/** 连续错过这么多个更新周期才算停更。 */
const STALE_AFTER_PERIODS = 2

export interface StaleSubscription {
  name: string
  /** 距上次成功更新已过去的整小时数。 */
  staleHours: number
}

/**
 * 订阅的更新周期：设了每日定时按一天算，否则取间隔（与卡片上的计划展示同一口径）。
 * 不会自动更新的订阅（本地、没有地址、关闭了自动更新、没有任何定时）没有周期，也就谈不上停更。
 */
function updatePeriodMs(item: ProfileItem): number | undefined {
  if (item.type !== 'remote' || !item.url || item.autoUpdate === false) {
    return undefined
  }
  const periodMs = item.updateTime ? MS_PER_DAY : (item.interval ?? 0) * 60 * 1000
  return periodMs > 0 ? periodMs : undefined
}

/**
 * 订阅已经停更时给出停更多久，否则为空。
 * 从未成功更新过（`updated` 缺失或为 0）算不出停更多久，按未知处理；
 * 比此刻还晚的 `updated` 来自曾经错误的系统时钟，停更时长为负，同样不会判为停更。
 */
export function staleSubscription(item: ProfileItem, nowMs: number): StaleSubscription | undefined {
  const periodMs = updatePeriodMs(item)
  const updated = item.updated ?? 0
  if (periodMs === undefined || updated <= 0) {
    return undefined
  }
  const staleMs = nowMs - updated
  return staleMs >= STALE_AFTER_PERIODS * periodMs
    ? { name: item.name, staleHours: Math.floor(staleMs / MS_PER_HOUR) }
    : undefined
}

/** 合并订阅的来源里已经停更的，停更最久的在前；`item` 不是合并订阅时为空。 */
export function staleMergeSources(
  item: ProfileItem,
  items: readonly ProfileItem[],
  nowMs: number
): StaleSubscription[] {
  if (!item.merge) {
    return []
  }

  const sourceIds = new Set([item.merge.base, ...item.merge.sources])
  return items
    .filter((source) => sourceIds.has(source.id))
    .flatMap((source) => staleSubscription(source, nowMs) ?? [])
    .sort((a, b) => b.staleHours - a.staleHours)
}
