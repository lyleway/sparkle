// [INPUT] profileSubscriptionDisplayCore::normalizeSubscriptionExpireTimestamp (POS: 订阅到期时间戳规范化) ·
//         mergeProfileCore::matchesRegions (POS: 合并订阅地区匹配)
// [OUTPUT] MIN_REMAINING_BYTES · LOW_REMAINING_RATIO · LOW_RATIO_CAP_BYTES · EXPIRY_GUARD_MS · SubscriptionHealth · SubscriptionOwner · MergedSourceProxies · ExcludedSubscriptionSummary · SubscriptionFilterResult · assessSubscriptionHealth · mapMergedNodeOwners · resolveSubscriptionOwners · filterHealthySubscriptionEntries · formatExcludedSubscriptions
// [POS] 订阅余量与到期健康判定（纯函数，不碰 IO 与时钟）：在 Cursor 稳定池选拔与维护时，把剩余流量临耗尽或临近到期的源订阅节点剔除出候选目录，避免中途欠费/到期导致 Cursor 断流；若全部订阅均不健康则兜底保留，不制造空池断网。

import { matchesRegions } from './mergeProfileCore'
import { normalizeSubscriptionExpireTimestamp } from './profileSubscriptionDisplayCore'

const GIB = 1024 ** 3
const HOUR_MS = 60 * 60 * 1000

/** 硬底线：剩余流量不足 2 GiB 时随时可能被耗尽断流（如 100 GiB 已用 99 GiB）。 */
export const MIN_REMAINING_BYTES = 2 * GIB

/** 比例底线：剩余比例低于 5% 且绝对余量不足 10 GiB 时提前避开，同时不误杀 TB 级大套餐仍有上百 GiB 的情况。 */
export const LOW_REMAINING_RATIO = 0.05
export const LOW_RATIO_CAP_BYTES = 10 * GIB

/** 距到期不足 48 小时（含已过期）即不再选用，给每日定时更新与续费留出安全缓冲。 */
export const EXPIRY_GUARD_MS = 48 * HOUR_MS

export type SubscriptionHealth =
  | { readonly healthy: true }
  | {
      readonly healthy: false
      readonly reason: 'low-quota' | 'expiring'
      readonly detail: string
    }

export interface SubscriptionOwner {
  readonly name: string
  readonly extra?: SubscriptionUserInfo
}

export interface MergedSourceProxies extends SubscriptionOwner {
  readonly id: string
  readonly proxyNames: readonly string[]
}

export interface ExcludedSubscriptionSummary {
  readonly name: string
  readonly reason: 'low-quota' | 'expiring'
  readonly detail: string
  readonly nodeCount: number
}

export interface SubscriptionFilterResult<T> {
  readonly kept: readonly T[]
  readonly excludedSources: readonly ExcludedSubscriptionSummary[]
  /** 全部候选订阅均处于低余量或临期状态时触发兜底保留，避免把池清空。 */
  readonly fallbackKeptAll: boolean
}

function nonNegativeFinite(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * 判断单个订阅的余量与有效期是否仍适合承载长连接：
 * 缺少 `extra` / `total` 视为未知（放行），`expire` 缺失 / NaN / 0 视为长期有效（放行）。
 */
export function assessSubscriptionHealth(
  extra: SubscriptionUserInfo | undefined,
  nowMs: number
): SubscriptionHealth {
  if (!extra) {
    return { healthy: true }
  }
  const expireSec = normalizeSubscriptionExpireTimestamp(extra.expire)
  if (expireSec !== undefined) {
    const remainingMs = expireSec * 1000 - nowMs
    if (remainingMs <= EXPIRY_GUARD_MS) {
      const detail =
        remainingMs <= 0
          ? 'expired'
          : `expires in ${Math.max(0, Math.floor(remainingMs / HOUR_MS))}h`
      return { healthy: false, reason: 'expiring', detail }
    }
  }
  const total = nonNegativeFinite(extra.total)
  if (total > 0) {
    const used = nonNegativeFinite(extra.upload) + nonNegativeFinite(extra.download)
    const remainingBytes = Math.max(0, total - used)
    const remainingRatio = remainingBytes / total
    if (
      remainingBytes < MIN_REMAINING_BYTES ||
      (remainingRatio < LOW_REMAINING_RATIO && remainingBytes < LOW_RATIO_CAP_BYTES)
    ) {
      const remainGib = (remainingBytes / GIB).toFixed(2)
      const remainPct = (remainingRatio * 100).toFixed(1)
      return {
        healthy: false,
        reason: 'low-quota',
        detail: `${remainGib} GiB (${remainPct}%) left`
      }
    }
  }
  return { healthy: true }
}

/** 与 mergeProfileCore::uniqueName 同口径，确保合并重名节点归属到准确的源订阅。 */
function uniqueMergedName(name: string, label: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) {
    return name
  }
  const labeled = `${name} · ${label}`
  let candidate = labeled
  for (let index = 2; taken.has(candidate); index += 1) {
    candidate = `${labeled} ${index}`
  }
  return candidate
}

/**
 * 按合并订阅规则还原「合并后节点名 → 源订阅」映射，供余量/到期门禁精确判定每个节点的归属订阅。
 */
export function mapMergedNodeOwners(
  sources: readonly MergedSourceProxies[],
  regions: readonly string[]
): ReadonlyMap<string, SubscriptionOwner> {
  const taken = new Set<string>()
  const owners = new Map<string, SubscriptionOwner>()
  for (const source of sources) {
    for (const rawName of source.proxyNames) {
      if (!rawName || !matchesRegions(rawName, regions)) {
        continue
      }
      const mergedName = uniqueMergedName(rawName, source.name, taken)
      taken.add(mergedName)
      owners.set(mergedName, { name: source.name, extra: source.extra })
    }
  }
  return owners
}

/**
 * 解析当前订阅里每个节点对应的源订阅归属：
 * 普通订阅直接全部指向自身；合并订阅按 merge.sources 顺序读取各源节点名并复用合并重名规则精准归属。
 */
export async function resolveSubscriptionOwners(
  currentItem: ProfileItem | undefined,
  items: readonly ProfileItem[],
  nodeNames: readonly string[],
  readSourceProxyNames: (sourceId: string) => Promise<readonly string[]>
): Promise<ReadonlyMap<string, SubscriptionOwner>> {
  if (!currentItem) {
    return new Map()
  }
  if (!currentItem.merge) {
    const owner: SubscriptionOwner = { name: currentItem.name, extra: currentItem.extra }
    return new Map(nodeNames.map((name) => [name, owner]))
  }
  const byId = new Map(items.map((item) => [item.id, item]))
  const sources: MergedSourceProxies[] = []
  for (const sourceId of currentItem.merge.sources) {
    const sourceItem = byId.get(sourceId)
    if (!sourceItem) {
      continue
    }
    sources.push({
      id: sourceItem.id,
      name: sourceItem.name,
      extra: sourceItem.extra,
      proxyNames: await readSourceProxyNames(sourceId)
    })
  }
  const { regions, dedicatedRegions } = currentItem.merge
  return mapMergedNodeOwners(sources, [...regions, ...dedicatedRegions])
}

/**
 * 过滤掉所属订阅临耗尽或临到期的候选节点；未知归属视为健康。
 * 若过滤后没有任何健康节点剩余，则触发兜底保留原集合，绝不制造空池断网。
 */
export function filterHealthySubscriptionEntries<T>(
  entries: readonly T[],
  nodeNameOf: (entry: T) => string,
  owners: ReadonlyMap<string, SubscriptionOwner>,
  nowMs: number
): SubscriptionFilterResult<T> {
  const kept: T[] = []
  const excludedBySource = new Map<
    string,
    { name: string; reason: 'low-quota' | 'expiring'; detail: string; nodeCount: number }
  >()
  for (const entry of entries) {
    const owner = owners.get(nodeNameOf(entry))
    if (!owner) {
      kept.push(entry)
      continue
    }
    const health = assessSubscriptionHealth(owner.extra, nowMs)
    if (health.healthy) {
      kept.push(entry)
      continue
    }
    const existing = excludedBySource.get(owner.name)
    if (existing) {
      existing.nodeCount += 1
    } else {
      excludedBySource.set(owner.name, {
        name: owner.name,
        reason: health.reason,
        detail: health.detail,
        nodeCount: 1
      })
    }
  }
  const excludedSources = [...excludedBySource.values()]
  if (kept.length === 0 && entries.length > 0) {
    return { kept: entries, excludedSources, fallbackKeptAll: true }
  }
  return { kept, excludedSources, fallbackKeptAll: false }
}

/** 将被过滤源订阅格式化成单行可读摘要，供稳定池日志记录。 */
export function formatExcludedSubscriptions(
  excluded: readonly ExcludedSubscriptionSummary[]
): string {
  return excluded.map((item) => `${item.name} (${item.detail}, ${item.nodeCount} nodes)`).join('; ')
}
