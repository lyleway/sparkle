// [INPUT] 订阅里的候选节点 · agy 探测缓存 · 被拒证据（节点名 → 判定时间）· 地区优先级 · mihomo provider 列表 · 调用方注入的时钟 ·
//         mihomoProxyDelayCore::resolveProviderNameForLeaf/ProviderLeafListing (POS: 节点延迟探测判定) ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID/agyProxyName/collectEligibleAgyProxies/orderAgyRepairProxies/AgyNodeProbeCache/AgyProxyRecord (POS: agy provider 与分组配置) ·
//         sparkleAgyReputation::partitionByReputation (POS: agy 节点被拒记忆)
// [OUTPUT] AGY_LIVENESS_CANDIDATE_LIMIT · pickLivenessCandidates · createLeafProviderResolver · LivenessCandidateInput
// [POS] agy 出口存活守卫的纯规则（无 I/O）：候选顺序与拨测通道归属。触发冷却、拨测参数、换出口的限频与隔离与 gemini 共用（见 dedicatedLivenessCore）。
// 守卫只回答「出口连不连得通」，不回答「Google 认不认这个出口」——后者只有真实 agy 请求能定性（见 sparkleAgyProbe）。
// 所以它采纳的节点是未经验证的：候选先挑已通过真实请求的节点，再按地区优先级挑没测过的，
// 被拒证据里的节点——Google 刚拒过这个出口的地区（被拒记忆，或 Gemini 地区探测已确认锁区），或这个出口刚被判过卡死（2 小时内的卡死记忆）——一律不当候选。

import { resolveProviderNameForLeaf, type ProviderLeafListing } from './mihomoProxyDelayCore'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import {
  AGY_NODE_PROVIDER_ID,
  agyProxyName,
  collectEligibleAgyProxies,
  orderAgyRepairProxies,
  type AgyNodeProbeCache,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import { partitionByReputation } from './sparkleAgyReputation'

/** 一次最多拨测几个候选（3 批）：全部不通就留在原出口，下一次触发再试。 */
export const AGY_LIVENESS_CANDIDATE_LIMIT = 12

export interface LivenessCandidateInput {
  proxies: readonly AgyProxyRecord[]
  regionPriority: readonly string[]
  cache: AgyNodeProbeCache
  /** 被拒证据：节点名 → 判定该出口要回避的时间（地区被拒，或 2 小时内判过卡死），由 `roundRejections` 并成一份视图。 */
  rejections: ReadonlyMap<string, number>
  /** 不当候选的节点：正在被怀疑的出口与被隔离的节点。 */
  excluded: (name: string) => boolean
  nowMs: number
}

/**
 * 候选节点名，按尝试顺序：被拒证据里的节点与不合格的候选先剔除；
 * 已通过真实 agy 请求的排在没测过的前面（采纳不经验证，该押在有实绩的出口上），各自再按地区优先级排。
 */
export function pickLivenessCandidates(input: LivenessCandidateInput): string[] {
  const { proxies, regionPriority, cache, rejections, excluded, nowMs } = input
  const { clean } = partitionByReputation(
    collectEligibleAgyProxies(proxies),
    cache,
    rejections,
    nowMs
  )
  const candidates = clean.filter((proxy) => !excluded(agyProxyName(proxy)))
  const isVerified = (proxy: AgyProxyRecord): boolean =>
    cache.get(computeProxyNodeFingerprint(proxy))?.usable === true
  const inPriorityOrder = (group: readonly AgyProxyRecord[]): AgyProxyRecord[] =>
    orderAgyRepairProxies(group, regionPriority, cache, AGY_LIVENESS_CANDIDATE_LIMIT, nowMs)

  return [
    ...inPriorityOrder(candidates.filter(isVerified)),
    ...inPriorityOrder(candidates.filter((proxy) => !isVerified(proxy)))
  ]
    .slice(0, AGY_LIVENESS_CANDIDATE_LIMIT)
    .map(agyProxyName)
}

/**
 * 节点该经哪个 provider 做单点拨测。`sparkle-agy` 只收录通过过真实请求的池，池外的候选要借别的 provider 里的同名节点；
 * 在 agy provider 里的优先用它——真实流量走的正是这份节点实例。哪个 provider 都没收录的节点返回 undefined。
 */
export function createLeafProviderResolver(
  providers: ProviderLeafListing | undefined
): (node: string) => string | undefined {
  const agyMembers = new Set<string>(
    providers?.providers[AGY_NODE_PROVIDER_ID]?.proxies?.map((proxy) => proxy.name) ?? []
  )
  return (node) =>
    agyMembers.has(node) ? AGY_NODE_PROVIDER_ID : resolveProviderNameForLeaf(providers, node)
}
