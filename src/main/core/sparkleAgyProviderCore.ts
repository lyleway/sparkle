// [INPUT] 当前订阅节点 · 地区优先级 · agy（daily-cloudcode-pa）真实请求探测缓存 ·
//         cursorProxyGroup::AGY_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint/proxyNodeName (POS: 节点指纹) ·
//         regionPriority::isBlockedRegionNodeName/nodeMatchesRegion (POS: 地区优先级与地区匹配) ·
//         sparkleAgyReputation::partitionByReputation (POS: agy 节点被拒记忆)
// [OUTPUT] AGY_NODE_PROVIDER_ID · AGY_NODE_PROVIDER_FILENAME · AGY_LOCATION_REJECTION · classifyAgyProbeResponse · AgyProxyRecord · AgyNodeProbeRecord · AgyNodeProbeCache · AgyProbeVerdict · AgyProxyGroupShape · agyProxyName · isEligibleAgyNode · collectEligibleAgyProxies · orderAgyProxies · orderAgyRepairProxies · buildAgyProbeSnapshot · buildSparkleAgyProviderDocument · buildAgyGroupConfig
// [POS] `🎯 agy 专用` 的专属 provider：只收录通过了真实 agy 请求的节点——请求经出口到达了 Google 且没被拒绝地区
// （HTTP 200，或生成请求被限流 429：要找的是能访问的节点，链路通了就够，不要求模型真的可用）。
// 为什么不能复用 gemini.google.com 探测：cloudcode-pa 的地域校验发生在认证之后，无凭证请求
// 只会拿到 401，无法区分「地区被拒」与「未认证」；只有让官方 agy CLI 真的发一次请求才能判定。

import { AGY_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { computeProxyNodeFingerprint, proxyNodeName } from './proxyNodeFingerprintCore'
import { isBlockedRegionNodeName, nodeMatchesRegion } from './regionPriority'
import { partitionByReputation } from './sparkleAgyReputation'

export const AGY_NODE_PROVIDER_ID = 'sparkle-agy' as const
export const AGY_NODE_PROVIDER_FILENAME = 'sparkle-agy-proxies.yaml' as const

export type AgyProxyRecord = Record<string, unknown>

export interface AgyNodeProbeRecord {
  /** 真实 agy 请求到达了 Google 且没被拒绝地区（200，或生成请求被限流 429）才是 true；Google 明确拒绝了出口地区（见 `AGY_LOCATION_REJECTION`）为 false。 */
  usable: boolean
  /** 探测往返耗时，用于同一地区段内排序。 */
  rttMs: number
  checkedAt: number
}

export type AgyNodeProbeCache = ReadonlyMap<string, AgyNodeProbeRecord>

/**
 * 真实 agy 请求的判定结果：
 * - `usable`：请求经节点到达了 cloudcode-pa 且没被拒绝地区——HTTP 200，或生成请求被限流（429：链路通了，只是账号没有额度）；
 * - `unusable`：Google 明确拒绝了这个出口的地区（见 `AGY_LOCATION_REJECTION`）；
 * - `unknown`：超时、其它 4xx 与服务端错误，不足以给节点定性；
 * - `fatal`：请求目标本身有问题（404 / 405：路由或模型不存在），继续测其他节点没有意义。
 */
export type AgyProbeVerdict = 'usable' | 'unusable' | 'unknown' | 'fatal'

/**
 * Google 拒绝出口地区的两种文案：
 * - 生成请求：400 `User location is not supported for the API use`；
 * - aicode：403 reason `LOCATION_NOT_ELIGIBLE`（`Detected location: CN`），同一出口上的生成请求常常仍返回 200。
 * 探测请求（sparkleAgyCli）与判定（classifyAgyProbeResponse）共用这一条，两处认的是同一组文案。
 */
export const AGY_LOCATION_REJECTION = /location is not supported|LOCATION_NOT_ELIGIBLE/i

/** 429 算可用：限流说明请求已经到达 Google，而探测要找的只是能访问的节点，不要求模型真的可用。 */
export function classifyAgyProbeResponse(status: number, body: string): AgyProbeVerdict {
  if (status === 200 || status === 429) {
    return 'usable'
  }
  if (status === 400 && AGY_LOCATION_REJECTION.test(body)) {
    return 'unusable'
  }
  if (status === 404 || status === 405) {
    return 'fatal'
  }
  return 'unknown'
}

export interface AgyProxyGroupShape {
  name: string
  type: string
  proxies?: string[]
  use?: string[]
}

/** 节点名：订阅里的名字去掉首尾空白；没有名字时为空串。 */
export function agyProxyName(proxy: AgyProxyRecord): string {
  return proxyNodeName(proxy)
}

/** 单个节点是否可能进 agy 池：命名有效、非香港（香港不在 Antigravity 地区可用表内）。 */
export function isEligibleAgyNode(proxy: AgyProxyRecord): boolean {
  const name = agyProxyName(proxy)
  if (!name) {
    return false
  }
  return !isBlockedRegionNodeName(name)
}

/**
 * 候选池：去重 + 剔除香港
 * （香港不在 Antigravity 的地区可用表内，进池只会白白浪费一次探测）。
 */
export function collectEligibleAgyProxies(proxies: readonly AgyProxyRecord[]): AgyProxyRecord[] {
  const seen = new Set<string>()
  const eligible: AgyProxyRecord[] = []
  for (const proxy of proxies) {
    if (!isEligibleAgyNode(proxy)) {
      continue
    }
    const name = agyProxyName(proxy)
    if (seen.has(name)) {
      continue
    }
    seen.add(name)
    eligible.push(proxy)
  }
  return eligible
}

interface SampledProxy {
  proxy: AgyProxyRecord
  rttMs: number
}

function sortByRtt(sampled: readonly SampledProxy[]): AgyProxyRecord[] {
  return [...sampled].sort((a, b) => a.rttMs - b.rttMs).map(({ proxy }) => proxy)
}

/** 地区优先级分段 + 段内按实测往返耗时升序；无样本的节点垫在最后，避免未测节点挡住已验证节点。 */
function orderByRegion(
  candidates: readonly AgyProxyRecord[],
  regionPriority: readonly string[],
  probeCache?: AgyNodeProbeCache
): AgyProxyRecord[] {
  const included = new Set<string>()
  const ordered: AgyProxyRecord[] = []
  const unsampled: AgyProxyRecord[] = []

  const take = (matches: (name: string) => boolean): void => {
    const sampled: SampledProxy[] = []
    for (const proxy of candidates) {
      const name = agyProxyName(proxy)
      if (!name || included.has(name) || !matches(name)) {
        continue
      }
      included.add(name)
      const record = probeCache?.get(computeProxyNodeFingerprint(proxy))
      if (record?.usable === true) {
        sampled.push({ proxy, rttMs: record.rttMs })
      } else {
        unsampled.push(proxy)
      }
    }
    ordered.push(...sortByRtt(sampled))
  }

  for (const region of regionPriority) {
    take((name) => nodeMatchesRegion(name, region))
  }
  take(() => true)

  return [...ordered, ...unsampled]
}

/**
 * provider 的成员：
 * 1. 有已验证可用节点时，**只**取这些节点（“只包含能正常访问 agy 的节点”）；
 * 2. 尚无结论（冷启动 / 缓存过期）时，取「未被确认不可用」的候选，保证 provider 不为空；
 * 3. 全部被确认不可用时仍然取候选池 —— 空 provider 会让整组静默退化为 COMPATIBLE 直连，
 *    此时由探测模块写日志告警，而不是悄悄断开代理。
 */
function selectProviderPool(
  eligible: readonly AgyProxyRecord[],
  probeCache: AgyNodeProbeCache | undefined
): AgyProxyRecord[] {
  const usableOf = (proxy: AgyProxyRecord): boolean | undefined =>
    probeCache?.get(computeProxyNodeFingerprint(proxy))?.usable

  const verified = eligible.filter((proxy) => usableOf(proxy) === true)
  if (verified.length > 0) {
    return verified
  }
  const notConfirmedUnusable = eligible.filter((proxy) => usableOf(proxy) !== false)
  return notConfirmedUnusable.length > 0 ? notConfirmedUnusable : [...eligible]
}

/**
 * 把必须保留的出口并回成员：它们没通过真实 agy 请求所以不在池里，但组正在用——
 * 池一重建就把组从它们身上挤走，存活守卫刚做的切换就白做了。订阅里已不存在的名字不会出现。
 */
function withRetainedExits(
  pool: readonly AgyProxyRecord[],
  eligible: readonly AgyProxyRecord[],
  retain: readonly string[]
): AgyProxyRecord[] {
  const members = new Set(pool.map(agyProxyName))
  const kept = eligible.filter((proxy) => {
    const name = agyProxyName(proxy)
    return retain.includes(name) && !members.has(name)
  })
  return [...pool, ...kept]
}

/**
 * 生成 `sparkle-agy` provider 的节点集合（成员见 `selectProviderPool`，外加必须保留的出口 `retain`）。
 * 顺序决定组选择失效时落到哪个节点（第一个）：最近被判定出口不可用的节点（见 sparkleAgyReputation）排在最后。
 */
export function orderAgyProxies(
  proxies: readonly AgyProxyRecord[],
  regionPriority: readonly string[],
  probeCache?: AgyNodeProbeCache,
  rejections?: ReadonlyMap<string, number>,
  nowMs: number = Date.now(),
  retain: readonly string[] = []
): AgyProxyRecord[] {
  const eligible = collectEligibleAgyProxies(proxies)
  const pool = withRetainedExits(selectProviderPool(eligible, probeCache), eligible, retain)
  // 缓存里的「不可用」结论已由 selectProviderPool 处理；这里只按被拒记忆调整顺序。
  const { clean, avoided } = partitionByReputation(
    orderByRegion(pool, regionPriority, probeCache),
    undefined,
    rejections,
    nowMs
  )
  return [...clean, ...avoided]
}

/** 最近 30 分钟内验证过可用的记录才算「新鲜证据」，超过这个窗口的旧结论不参与排序加权。 */
const FRESH_VERIFIED_MS = 30 * 60 * 1000

/** 本轮修复扫描刚试过的节点在 15 分钟内降级到「已尝试」组，保证下一轮先试没试过的候选（防止超时节点饿死后面的地区）。 */
const REPAIR_ATTEMPT_WINDOW_MS = 15 * 60 * 1000

/**
 * 同一地区内：最近 30 分钟验证过的按 rtt 在前，其次是更早验证过可用的（缓存有效期内）按 rtt，
 * 从没测过的保持订阅顺序垫底 —— 有过通过记录的节点比毫无记录的更值得先试。
 */
function prioritizeFreshWithinRegion(
  bucket: readonly AgyProxyRecord[],
  probeCache: AgyNodeProbeCache | undefined,
  nowMs: number
): AgyProxyRecord[] {
  const fresh: SampledProxy[] = []
  const verified: SampledProxy[] = []
  const others: AgyProxyRecord[] = []
  for (const proxy of bucket) {
    const record = probeCache?.get(computeProxyNodeFingerprint(proxy))
    if (record?.usable !== true) {
      others.push(proxy)
    } else if (nowMs - record.checkedAt < FRESH_VERIFIED_MS) {
      fresh.push({ proxy, rttMs: record.rttMs })
    } else {
      verified.push({ proxy, rttMs: record.rttMs })
    }
  }
  return [...sortByRtt(fresh), ...sortByRtt(verified), ...others]
}

/** 严格按地区优先级分段，不属于任何优先地区的节点排在最后。 */
function orderWithinRegions(
  candidates: readonly AgyProxyRecord[],
  regionPriority: readonly string[],
  probeCache: AgyNodeProbeCache | undefined,
  nowMs: number
): AgyProxyRecord[] {
  const buckets: AgyProxyRecord[][] = regionPriority.map(() => [])
  const rest: AgyProxyRecord[] = []
  for (const proxy of candidates) {
    const name = agyProxyName(proxy)
    const regionIndex = regionPriority.findIndex((region) => nodeMatchesRegion(name, region))
    if (regionIndex >= 0) {
      buckets[regionIndex]!.push(proxy)
    } else {
      rest.push(proxy)
    }
  }
  return [
    ...buckets.flatMap((bucket) => prioritizeFreshWithinRegion(bucket, probeCache, nowMs)),
    ...prioritizeFreshWithinRegion(rest, probeCache, nowMs)
  ]
}

/**
 * 修复巡检顺序：**严格按地区优先级**（不属于任何优先地区的节点在最后），
 * 最近被判定出口不可用的节点（探测缓存里的「不可用」结论或 24 小时被拒记忆，见 sparkleAgyReputation）
 * 统一排到最后、最久远被拒的在前；地区内的次序见 `prioritizeFreshWithinRegion`。
 *
 * 进度保证：`attempted` 记录本轮/近期刚试过的节点（含超时这种「不下结论」的），
 * 这些节点会被降级到「已尝试」组，下一轮先试没试过的候选 —— 否则 12 个全超时的 TW/JP 候选
 * 会把后面的地区永久饿死（超时不会写缓存，下一轮还是同一批）。
 */
export function orderAgyRepairProxies(
  proxies: readonly AgyProxyRecord[],
  regionPriority: readonly string[],
  probeCache: AgyNodeProbeCache | undefined,
  limit: number,
  nowMs: number = Date.now(),
  attempted?: ReadonlyMap<string, number>,
  rejections?: ReadonlyMap<string, number>
): AgyProxyRecord[] {
  const { clean, avoided } = partitionByReputation(
    collectEligibleAgyProxies(proxies),
    probeCache,
    rejections,
    nowMs
  )
  const untried: AgyProxyRecord[] = []
  const recentlyTried: AgyProxyRecord[] = []

  for (const proxy of clean) {
    const lastAttempt = attempted?.get(computeProxyNodeFingerprint(proxy))
    if (lastAttempt !== undefined && nowMs - lastAttempt < REPAIR_ATTEMPT_WINDOW_MS) {
      recentlyTried.push(proxy)
    } else {
      untried.push(proxy)
    }
  }

  const ordered = [
    ...orderWithinRegions(untried, regionPriority, probeCache, nowMs),
    ...orderWithinRegions(recentlyTried, regionPriority, probeCache, nowMs),
    ...avoided
  ]

  const max = Math.max(0, Math.floor(limit))
  return ordered.slice(0, max)
}

export function buildAgyProbeSnapshot(
  proxies: readonly AgyProxyRecord[],
  probeCache: AgyNodeProbeCache | undefined
): Record<string, { rttMs: number; checkedAt: number }> {
  const snapshot: Record<string, { rttMs: number; checkedAt: number }> = {}
  for (const proxy of proxies) {
    const name = agyProxyName(proxy)
    const record = probeCache?.get(computeProxyNodeFingerprint(proxy))
    if (name && record?.usable === true) {
      snapshot[name] = { rttMs: record.rttMs, checkedAt: record.checkedAt }
    }
  }
  return snapshot
}

export function buildSparkleAgyProviderDocument(input: {
  proxies: readonly AgyProxyRecord[]
  regionPriority: readonly string[]
  probeCache?: AgyNodeProbeCache
  rejections?: ReadonlyMap<string, number>
  /** 必须留在 provider 里的出口：存活守卫采纳、尚未经真实请求验证的 pin。 */
  retain?: readonly string[]
}): { proxies: AgyProxyRecord[] } {
  return {
    proxies: orderAgyProxies(
      input.proxies,
      input.regionPriority,
      input.probeCache,
      input.rejections,
      Date.now(),
      input.retain
    )
  }
}

/**
 * `🎯 agy 专用` 用 select（不是 fallback/url-test）：agy 的失败多是应用层 400（地区被拒），
 * mihomo 的探活（gemini.google.com / 204）看不见它，自动降级只会把流量甩到下一个同样被拒的节点，
 * 因此出口保持确定、粘住不动。换出口只由 Sparkle 决定：真实 agy 请求判定地区被拒（巡检），
 * 或内核告警显示出口连不通、且换到的节点实测连得通（sparkleAgyLiveness）。
 */
export function buildAgyGroupConfig(
  leafNames: readonly string[],
  profileId: string | undefined
): AgyProxyGroupShape | null {
  if (profileId) {
    // 没有叶子节点时 provider 文件不会被写出；此时建组会让 mihomo 引用不存在的 provider。
    if (leafNames.length === 0) {
      return null
    }
    return {
      name: AGY_DEDICATED_GROUP_NAME,
      type: 'select',
      use: [AGY_NODE_PROVIDER_ID]
    }
  }

  const members = leafNames
    .map((name) => name.trim())
    .filter((name) => name && !isBlockedRegionNodeName(name))
  if (members.length === 0) {
    return null
  }
  return {
    name: AGY_DEDICATED_GROUP_NAME,
    type: 'select',
    proxies: members
  }
}
