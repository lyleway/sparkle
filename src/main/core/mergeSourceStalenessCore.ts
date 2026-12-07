// [INPUT] 订阅列表（type · url · autoUpdate · updateTime · interval · updated · merge）
// [OUTPUT] StaleMergeSource · staleMergeSources
// [POS] 合并订阅的来源停更判定（纯函数，卡片展示用）：合并订阅只读来源的本地文件，来源更新失败时它照常显示「刚重建」，
// 却在沿用来源的旧节点，用户从卡片上看不出来。来源错过 ≥ 2 个更新周期才算停更：
// 睡眠或断网错过一个计划时刻是常态，不该惊动用户。

const MS_PER_HOUR = 60 * 60 * 1000
const MS_PER_DAY = 24 * MS_PER_HOUR

/** 来源连续错过这么多个更新周期才算停更。 */
const STALE_AFTER_PERIODS = 2

export interface StaleMergeSource {
  name: string
  /** 距上次成功更新已过去的整小时数。 */
  staleHours: number
}

/**
 * 来源的更新周期：设了每日定时按一天算，否则取间隔（与卡片上的计划展示同一口径）。
 * 不会自动更新的订阅（本地、没有地址、关闭了自动更新、没有任何定时）没有周期，也就谈不上停更。
 */
function updatePeriodMs(source: ProfileItem): number | undefined {
  if (source.type !== 'remote' || !source.url || source.autoUpdate === false) {
    return undefined
  }
  const periodMs = source.updateTime ? MS_PER_DAY : (source.interval ?? 0) * 60 * 1000
  return periodMs > 0 ? periodMs : undefined
}

/**
 * 合并订阅的来源里已经停更的，停更最久的在前；`item` 不是合并订阅时为空。
 * 比此刻还晚的 `updated` 来自曾经错误的系统时钟，算不出停更多久，按未知处理。
 */
export function staleMergeSources(
  item: ProfileItem,
  items: readonly ProfileItem[],
  nowMs: number
): StaleMergeSource[] {
  if (!item.merge) {
    return []
  }

  const sourceIds = new Set([item.merge.base, ...item.merge.sources])
  const stale: StaleMergeSource[] = []
  for (const source of items) {
    const periodMs = updatePeriodMs(source)
    const updated = source.updated ?? 0
    if (!sourceIds.has(source.id) || periodMs === undefined || updated <= 0 || updated > nowMs) {
      continue
    }
    const staleMs = nowMs - updated
    if (staleMs >= STALE_AFTER_PERIODS * periodMs) {
      stale.push({ name: source.name, staleHours: Math.floor(staleMs / MS_PER_HOUR) })
    }
  }
  return stale.sort((a, b) => b.staleHours - a.staleHours)
}
