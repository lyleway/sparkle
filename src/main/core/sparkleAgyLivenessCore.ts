// [INPUT] 订阅里的候选节点 · agy 探测缓存 · 实战台账 · 被拒证据（节点名 → 判定时间）· 「已试」记录 · 地区优先级 · mihomo provider 列表 · 调用方注入的时钟 ·
//         mihomoProxyDelayCore::resolveProviderNameForLeaf/ProviderLeafListing (POS: 节点延迟探测判定) ·
//         sparkleAgyOrderCore::orderAgyRepairProxies (POS: agy 节点的成员与顺序规则) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID/agyProxyName/collectEligibleAgyProxies/AgyNodeProbeCache/AgyProxyRecord (POS: agy provider 与分组配置) ·
//         sparkleAgyReputation::agyProvenAt/partitionByReputation (POS: agy 节点声誉)
// [OUTPUT] AGY_LIVENESS_CANDIDATE_LIMIT · AGY_GUARD_VERIFY_BUDGET_MS · pickLivenessCandidates · pickLastResort · createLeafProviderResolver · LivenessCandidate · LivenessCandidateInput
// [POS] agy 出口存活守卫的纯规则（无 I/O）：候选顺序与拨测通道归属。触发冷却、拨测参数、换出口的限频与隔离与 gemini 共用（见 dedicatedLivenessCore）。
// 守卫只回答「出口连不连得通」，不回答「Google 认不认这个出口」——后者只有真实 agy 请求能定性（见 sparkleAgyProbe）。
// 所以候选分两类：被真实 agy 请求放行过的（缓存里有效的「可用」结论或实战台账）排在前面，可以直接采纳；
// 没被放行过的排在后面，采纳前必须先用真实请求验证（见 sparkleAgyLiveness）——连得通不代表 Google 认，只凭连通性挑出口就是在赌。
// 两类各自再按地区优先级排；刚试过的节点（「已试」记录）排到各自的后面，守卫每次触发都往前推进、不会反复验证同一个。
// 被拒证据里的节点——Google 刚拒过这个出口的地区（被拒记忆，或 Gemini 地区探测已确认锁区），或这个出口刚被判过卡死（2 小时内的卡死记忆）——一律不当候选。
// 验证给不出任何结论时的最后手段落点也在这里选（`pickLastResort`）：优先没被这次验证试过的。

import { resolveProviderNameForLeaf, type ProviderLeafListing } from './mihomoProxyDelayCore'
import { orderAgyRepairProxies } from './sparkleAgyOrderCore'
import {
  AGY_NODE_PROVIDER_ID,
  agyProxyName,
  collectEligibleAgyProxies,
  type AgyNodeProbeCache,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import { agyProvenAt, partitionByReputation } from './sparkleAgyReputation'

/** 一次最多拨测几个候选（3 批）：全部不通就留在原出口，下一次触发再试。 */
export const AGY_LIVENESS_CANDIDATE_LIMIT = 12

/**
 * 守卫采纳「没被放行过」的节点之前，用真实 agy 请求验证它的时间预算（容得下数次探测）。
 * 它与候选拨测、巡检节拍一起必须压在 agy 自己放弃重试的 234 秒之内：事后验收的时限由它推出（见 scripts/agyHealthCore）。
 */
export const AGY_GUARD_VERIFY_BUDGET_MS = 60_000

export interface LivenessCandidateInput {
  proxies: readonly AgyProxyRecord[]
  regionPriority: readonly string[]
  cache: AgyNodeProbeCache
  /** 被拒证据：节点名 → 判定该出口要回避的时间（地区被拒，或 2 小时内判过卡死），由 `roundRejections` 并成一份视图。 */
  rejections: ReadonlyMap<string, number>
  /** 实战台账：节点名 → 最近一次被真实 agy 请求放行的时间。 */
  proofs: ReadonlyMap<string, number>
  /** 近期试过的节点（节点指纹 → 时间，含验证超时这种没出结论的）：排到后面，保证守卫的每次触发都往前推进。 */
  attempted: ReadonlyMap<string, number>
  /** 不当候选的节点：正在被怀疑的出口与被隔离的节点。 */
  excluded: (name: string) => boolean
  /** 全系统传输层劣化节点（宕机 `outageBad` 或 5 分钟物理入口熔断）：整体降级到健康候选之后，仅全员不可达或小池兜底时回退。 */
  transportDegraded?: ReadonlySet<string>
  nowMs: number
}

export interface LivenessCandidate {
  name: string
  /** 被真实 agy 请求放行过：可以直接采纳；否则采纳前必须先用真实请求验证。 */
  proven: boolean
}

/**
 * 候选节点，按尝试顺序：被拒证据里的节点与不合格的候选先剔除；
 * 被放行过的排在没被放行过的前面（见文件头），各自再按地区优先级排，刚试过的排各自的后面。
 */
export function pickLivenessCandidates(input: LivenessCandidateInput): LivenessCandidate[] {
  const {
    proxies,
    regionPriority,
    cache,
    rejections,
    proofs,
    attempted,
    excluded,
    transportDegraded,
    nowMs
  } = input
  const { clean } = partitionByReputation(
    collectEligibleAgyProxies(proxies),
    cache,
    rejections,
    nowMs
  )
  const candidates = clean.filter((proxy) => !excluded(agyProxyName(proxy)))
  const isDegraded = (proxy: AgyProxyRecord): boolean =>
    transportDegraded !== undefined && transportDegraded.has(agyProxyName(proxy))
  const isProven = (proxy: AgyProxyRecord): boolean =>
    agyProvenAt(proxy, cache, proofs, nowMs) !== undefined
  const inPriorityOrder = (
    group: readonly AgyProxyRecord[],
    proven: boolean
  ): LivenessCandidate[] =>
    orderAgyRepairProxies(
      group,
      regionPriority,
      cache,
      AGY_LIVENESS_CANDIDATE_LIMIT,
      nowMs,
      attempted,
      undefined,
      proofs
    ).map((proxy) => ({ name: agyProxyName(proxy), proven }))

  const healthy = candidates.filter((proxy) => !isDegraded(proxy))
  const degraded = candidates.filter(isDegraded)

  return [
    ...inPriorityOrder(healthy.filter(isProven), true),
    ...inPriorityOrder(
      healthy.filter((proxy) => !isProven(proxy)),
      false
    ),
    ...inPriorityOrder(degraded.filter(isProven), true),
    ...inPriorityOrder(
      degraded.filter((proxy) => !isProven(proxy)),
      false
    )
  ].slice(0, AGY_LIVENESS_CANDIDATE_LIMIT)
}

/**
 * 验证没出任何结论时，只凭连得通硬换的落点：没被这次验证试过的排在试过又没结论的前面——
 * 试过却拿不到结论（超时、模型目录取不到）的出口多半有毛病，不该是第一个被押的。
 * 被这次验证判过不可用的节点一定试过，所以不会被选中：走到这里要么没有任何判定，要么验证手段随后坏了，
 * 而中止验证的那个节点没被试过。`reachable` 按候选顺序给出，同一档里保持这个顺序。
 */
export function pickLastResort(
  reachable: readonly AgyProxyRecord[],
  wasTried: (proxy: AgyProxyRecord) => boolean
): AgyProxyRecord | undefined {
  return reachable.find((proxy) => !wasTried(proxy)) ?? reachable[0]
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
