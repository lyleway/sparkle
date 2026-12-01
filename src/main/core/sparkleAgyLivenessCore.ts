// [INPUT] 订阅里的候选节点 · agy 探测缓存 · 被拒记忆 · 地区优先级 · mihomo provider 列表 · 调用方注入的时钟 ·
//         mihomoProxyDelayCore::resolveProviderNameForLeaf (POS: 节点延迟探测判定) ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID/agyProxyName/collectEligibleAgyProxies/orderAgyRepairProxies/AgyNodeProbeCache/AgyProxyRecord (POS: agy provider 与分组配置) ·
//         sparkleAgyReputation::partitionByReputation (POS: agy 节点被拒记忆)
// [OUTPUT] AGY_LIVENESS_* · pickLivenessCandidates · createLeafProviderResolver · createSwitchLimiter · createQuarantine · SwitchLimiter · Quarantine · LivenessCandidateInput
// [POS] agy 出口存活守卫的纯规则（无 I/O）：触发冷却、拨测参数、候选顺序、换出口的限频与旧出口隔离。
// 守卫只回答「出口连不连得通」，不回答「Google 认不认这个出口」——后者只有真实 agy 请求能定性（见 sparkleAgyProbe）。
// 所以它采纳的节点是未经验证的：候选先挑已通过真实请求的节点，再按地区优先级挑没测过的，
// 被拒记忆里的节点（Google 刚拒过这个出口的地区）一律不当候选。

import { resolveProviderNameForLeaf } from './mihomoProxyDelayCore'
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

/** 拨号失败告警触发守卫的最短间隔：一场故障每个冷却期只核实一次，不随失败条数放大。 */
export const AGY_LIVENESS_COOLDOWN_MS = 30_000
/** 单次拨测的超时：与 provider 体检同量级；连得通的出口 5 秒内一定有响应。 */
export const AGY_LIVENESS_PROBE_TIMEOUT_MS = 5_000
/** 候选分批并发拨测的批大小：既不把一串死节点串成「个数 × 超时」，也不一次打满控制器。 */
export const AGY_LIVENESS_CONCURRENCY = 4
/** 一次最多拨测几个候选（3 批）：全部不通就留在原出口，下一次触发再试。 */
export const AGY_LIVENESS_CANDIDATE_LIMIT = 12
/** 被换下的出口在这段时间内不再当候选：抖动节点不能刚被换下就又被换回来。 */
export const AGY_LIVENESS_QUARANTINE_MS = 10 * 60_000
/** 守卫在窗口内最多换几次出口：节点接连失效时有边界，不会在一堆不稳的节点间来回拖用户的连接。 */
export const AGY_LIVENESS_SWITCH_LIMIT = 3
export const AGY_LIVENESS_SWITCH_WINDOW_MS = 30 * 60_000

export interface LivenessCandidateInput {
  proxies: readonly AgyProxyRecord[]
  regionPriority: readonly string[]
  cache: AgyNodeProbeCache
  flags: ReadonlyMap<string, number>
  /** 不当候选的节点：正在被怀疑的出口与被隔离的节点。 */
  excluded: (name: string) => boolean
  nowMs: number
}

/**
 * 候选节点名，按尝试顺序：被拒记忆里的节点与不合格的候选先剔除；
 * 已通过真实 agy 请求的排在没测过的前面（采纳不经验证，该押在有实绩的出口上），各自再按地区优先级排。
 */
export function pickLivenessCandidates(input: LivenessCandidateInput): string[] {
  const { proxies, regionPriority, cache, flags, excluded, nowMs } = input
  const { clean } = partitionByReputation(collectEligibleAgyProxies(proxies), cache, flags, nowMs)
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
  providers: ControllerProxyProviders | undefined
): (node: string) => string | undefined {
  const agyMembers = new Set<string>(
    providers?.providers[AGY_NODE_PROVIDER_ID]?.proxies?.map((proxy) => proxy.name) ?? []
  )
  return (node) =>
    agyMembers.has(node) ? AGY_NODE_PROVIDER_ID : resolveProviderNameForLeaf(providers, node)
}

export interface SwitchLimiter {
  /** 窗口内已换的次数没到上限才能再换。 */
  canSwitch: (nowMs: number) => boolean
  /** 记下一次已经发生的切换。 */
  record: (nowMs: number) => void
}

export function createSwitchLimiter(limit: number, windowMs: number): SwitchLimiter {
  let switchedAtMs: number[] = []
  // 时钟回拨时「未来」的记录按已过期处理，否则限频的时长等于回拨幅度。
  const inWindow = (nowMs: number): number[] =>
    switchedAtMs.filter((at) => at <= nowMs && nowMs - at < windowMs)
  return {
    canSwitch: (nowMs) => inWindow(nowMs).length < limit,
    record(nowMs) {
      switchedAtMs = [...inWindow(nowMs), nowMs]
    }
  }
}

export interface Quarantine {
  add: (name: string, nowMs: number) => void
  has: (name: string, nowMs: number) => boolean
}

export function createQuarantine(holdMs: number): Quarantine {
  const addedAtMs = new Map<string, number>()
  const isHeld = (at: number, nowMs: number): boolean => at <= nowMs && nowMs - at < holdMs
  return {
    add(name, nowMs) {
      for (const [held, at] of addedAtMs) {
        if (!isHeld(at, nowMs)) {
          addedAtMs.delete(held)
        }
      }
      addedAtMs.set(name, nowMs)
    },
    has(name, nowMs) {
      const at = addedAtMs.get(name)
      return at !== undefined && isHeld(at, nowMs)
    }
  }
}
