// [INPUT] 当前订阅节点 · 地区优先级 · agy 探测缓存 · 实战台账 · 被拒证据 ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) ·
//         regionPriority::nodeMatchesRegion (POS: 地区优先级与地区匹配) ·
//         sparkleAgyProviderCore::AgyNodeProbeCache/AgyProxyRecord/agyProxyName/collectEligibleAgyProxies (POS: agy provider 与分组配置) ·
//         sparkleAgyReputation::agyProvenAt/partitionByReputation (POS: agy 节点声誉)
// [OUTPUT] AgyProviderInput · orderAgyProxies · orderAgyRepairProxies · buildSparkleAgyProviderDocument
// [POS] agy 节点的成员与顺序规则（纯函数，无 I/O）：`sparkle-agy` provider 收录谁、谁排第一（组选择失效时落到它），
// 以及修复 / 升级 / 存活守卫按什么顺序试节点。
// 「谁被放行过」只有一个口径，证据由强到弱分三档：缓存里仍有效的「可用」结论（带往返耗时）、只有实战台账记着的放行、毫无放行记录；
// 被拒证据另行把最近被拒的节点沉底。成员与各处的顺序都读这同一份证据：只看缓存的话，缓存一到期，刚放行过的节点就被挤出 provider。

import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import { nodeMatchesRegion } from './regionPriority'
import {
  agyProxyName,
  collectEligibleAgyProxies,
  type AgyNodeProbeCache,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import { agyProvenAt, partitionByReputation } from './sparkleAgyReputation'

interface SampledProxy {
  proxy: AgyProxyRecord
  rttMs: number
}

interface RememberedProxy {
  proxy: AgyProxyRecord
  provenAt: number
}

function sortByRtt(sampled: readonly SampledProxy[]): AgyProxyRecord[] {
  return [...sampled].sort((a, b) => a.rttMs - b.rttMs).map(({ proxy }) => proxy)
}

/** 最近被放行的在前：放行得越近，越可能仍然有效。 */
function sortByProvenAt(remembered: readonly RememberedProxy[]): AgyProxyRecord[] {
  return [...remembered].sort((a, b) => b.provenAt - a.provenAt).map(({ proxy }) => proxy)
}

/**
 * 一个节点手里的放行证据，由强到弱：缓存里仍有效的「可用」结论（带往返耗时）、
 * 只有台账里记着的放行、没有任何放行记录。
 */
type Evidence =
  | { kind: 'sampled'; rttMs: number; checkedAt: number }
  | { kind: 'remembered'; provenAt: number }
  | { kind: 'none' }

function evidenceOf(
  proxy: AgyProxyRecord,
  probeCache: AgyNodeProbeCache | undefined,
  proofs: ReadonlyMap<string, number> | undefined,
  nowMs: number
): Evidence {
  const record = probeCache?.get(computeProxyNodeFingerprint(proxy))
  if (record?.usable === true) {
    return { kind: 'sampled', rttMs: record.rttMs, checkedAt: record.checkedAt }
  }
  const provenAt = agyProvenAt(proxy, probeCache, proofs, nowMs)
  return provenAt === undefined ? { kind: 'none' } : { kind: 'remembered', provenAt }
}

/**
 * 地区优先级分段 + 段内按实测往返耗时升序；只有台账记着放行的节点排在有样本的之后（段内按放行远近）；
 * 毫无放行记录的垫在最后，避免未测节点挡住已验证节点。
 */
function orderByRegion(
  candidates: readonly AgyProxyRecord[],
  regionPriority: readonly string[],
  probeCache: AgyNodeProbeCache | undefined,
  proofs: ReadonlyMap<string, number> | undefined,
  nowMs: number
): AgyProxyRecord[] {
  const included = new Set<string>()
  const ordered: AgyProxyRecord[] = []
  const remembered: AgyProxyRecord[] = []
  const unproven: AgyProxyRecord[] = []

  const take = (matches: (name: string) => boolean): void => {
    const sampled: SampledProxy[] = []
    const provenByLedger: RememberedProxy[] = []
    for (const proxy of candidates) {
      const name = agyProxyName(proxy)
      if (!name || included.has(name) || !matches(name)) {
        continue
      }
      included.add(name)
      const evidence = evidenceOf(proxy, probeCache, proofs, nowMs)
      if (evidence.kind === 'sampled') {
        sampled.push({ proxy, rttMs: evidence.rttMs })
      } else if (evidence.kind === 'remembered') {
        provenByLedger.push({ proxy, provenAt: evidence.provenAt })
      } else {
        unproven.push(proxy)
      }
    }
    ordered.push(...sortByRtt(sampled))
    remembered.push(...sortByProvenAt(provenByLedger))
  }

  for (const region of regionPriority) {
    take((name) => nodeMatchesRegion(name, region))
  }
  take(() => true)

  return [...ordered, ...remembered, ...unproven]
}

/**
 * provider 的成员：
 * 1. 有被真实 agy 请求放行过的节点（缓存里有效的「可用」结论或台账里的放行）时，**只**取这些节点（“只包含能正常访问 agy 的节点”）；
 * 2. 尚无结论（冷启动 / 缓存过期）时，取「未被确认不可用」的候选，保证 provider 不为空；
 * 3. 全部被确认不可用时仍然取候选池 —— 空 provider 会让整组静默退化为 COMPATIBLE 直连，
 *    此时由探测模块写日志告警，而不是悄悄断开代理。
 */
function selectProviderPool(
  eligible: readonly AgyProxyRecord[],
  probeCache: AgyNodeProbeCache | undefined,
  proofs: ReadonlyMap<string, number> | undefined,
  nowMs: number
): AgyProxyRecord[] {
  const proven = eligible.filter(
    (proxy) => agyProvenAt(proxy, probeCache, proofs, nowMs) !== undefined
  )
  if (proven.length > 0) {
    return proven
  }
  const notConfirmedUnusable = eligible.filter(
    (proxy) => probeCache?.get(computeProxyNodeFingerprint(proxy))?.usable !== false
  )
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
  retain: readonly string[] = [],
  proofs?: ReadonlyMap<string, number>
): AgyProxyRecord[] {
  const eligible = collectEligibleAgyProxies(proxies)
  const pool = withRetainedExits(
    selectProviderPool(eligible, probeCache, proofs, nowMs),
    eligible,
    retain
  )
  // 缓存里的「不可用」结论已由 selectProviderPool 处理；这里只按被拒记忆调整顺序。
  const { clean, avoided } = partitionByReputation(
    orderByRegion(pool, regionPriority, probeCache, proofs, nowMs),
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
 * 再次是只有台账记着放行的（按放行远近），从没测过的保持订阅顺序垫底 —— 有过通过记录的节点比毫无记录的更值得先试。
 */
function prioritizeFreshWithinRegion(
  bucket: readonly AgyProxyRecord[],
  probeCache: AgyNodeProbeCache | undefined,
  proofs: ReadonlyMap<string, number> | undefined,
  nowMs: number
): AgyProxyRecord[] {
  const fresh: SampledProxy[] = []
  const verified: SampledProxy[] = []
  const provenByLedger: RememberedProxy[] = []
  const others: AgyProxyRecord[] = []
  for (const proxy of bucket) {
    const evidence = evidenceOf(proxy, probeCache, proofs, nowMs)
    if (evidence.kind === 'none') {
      others.push(proxy)
    } else if (evidence.kind === 'remembered') {
      provenByLedger.push({ proxy, provenAt: evidence.provenAt })
    } else if (nowMs - evidence.checkedAt < FRESH_VERIFIED_MS) {
      fresh.push({ proxy, rttMs: evidence.rttMs })
    } else {
      verified.push({ proxy, rttMs: evidence.rttMs })
    }
  }
  return [...sortByRtt(fresh), ...sortByRtt(verified), ...sortByProvenAt(provenByLedger), ...others]
}

/** 严格按地区优先级分段，不属于任何优先地区的节点排在最后。 */
function orderWithinRegions(
  candidates: readonly AgyProxyRecord[],
  regionPriority: readonly string[],
  probeCache: AgyNodeProbeCache | undefined,
  proofs: ReadonlyMap<string, number> | undefined,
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
    ...buckets.flatMap((bucket) => prioritizeFreshWithinRegion(bucket, probeCache, proofs, nowMs)),
    ...prioritizeFreshWithinRegion(rest, probeCache, proofs, nowMs)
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
  rejections?: ReadonlyMap<string, number>,
  proofs?: ReadonlyMap<string, number>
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
    ...orderWithinRegions(untried, regionPriority, probeCache, proofs, nowMs),
    ...orderWithinRegions(recentlyTried, regionPriority, probeCache, proofs, nowMs),
    ...avoided
  ]

  const max = Math.max(0, Math.floor(limit))
  return ordered.slice(0, max)
}

/** 生成 `sparkle-agy` provider 所需的全部证据：`proofs` 必填，漏传就让类型检查拦下，而不是悄悄退回只看缓存。 */
export interface AgyProviderInput {
  proxies: readonly AgyProxyRecord[]
  regionPriority: readonly string[]
  probeCache?: AgyNodeProbeCache
  rejections?: ReadonlyMap<string, number>
  /** 实战台账（节点名 → 最近一次被真实 agy 请求放行的时间）：与缓存里的「可用」结论一起决定谁是 provider 成员。 */
  proofs: ReadonlyMap<string, number>
  /** 必须留在 provider 里的出口：存活守卫采纳、尚未经真实请求验证的 pin。 */
  retain?: readonly string[]
}

export function buildSparkleAgyProviderDocument(input: AgyProviderInput): {
  proxies: AgyProxyRecord[]
} {
  return {
    proxies: orderAgyProxies(
      input.proxies,
      input.regionPriority,
      input.probeCache,
      input.rejections,
      Date.now(),
      input.retain,
      input.proofs
    )
  }
}
