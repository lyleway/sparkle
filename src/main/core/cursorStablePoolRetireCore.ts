// [INPUT] cursorNodeEvidenceCore::NodeEvidence/SHORT_LIVED_EVICTION_THRESHOLD/DAILY_EVICTION_THRESHOLD/SOLID_MAX_EVICTIONS_72H/ISOLATED_DISCONNECT_RETIRE_THRESHOLD/ISOLATED_DISCONNECT_DEGRADED_THRESHOLD/GOOD_MAX_FAILURE_RATE/isHealthyReplacementEvidence (POS: 节点稳定度台账评分与短期熔断阈值) ·
//         cursorStablePoolCore::applyResolvedDomains/PoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态)
// [OUTPUT] INCUMBENT_EVICTION_RETIRE_THRESHOLD · INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD · INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD · INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD · INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD · INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · DNS_PREFETCH_LIMIT · FrequentDeadTarget · isFrequentDeadEvidence · isEvictionReloadCoolingDown · pickFrequentDeadIncumbent · filterHealthyReplacementCandidates · collectDnsPrefetchNames · applyResolvedDomainsToMap
// [POS] Cursor 稳定池在位劣化安全淘汰与按需 DNS 预取的纯决策逻辑：判断 6 小时重载冷却、筛选满足确凿劣化条件（`tier === 'bad'`、24h 短命 ≥ 2、24h 联合事故（强换+孤立断连）≥ 4、72h 联合事故 > 3、24h 强换 ≥ 3 且含短命且 Wilson 上界 > 0.5%、72h 单节点孤立真实断连 ≥ 3，或 24h 存在孤立真实断连且联合事故 ≥ 2 且 Wilson 上界 > 0.5%）、
//       未受活跃流保护且移除后仍保留至少 1 个存活成员的在位节点（单轮最多 1 席），并过滤仅允许 Bucket 0/1/2 优质或未测候选作为替补防拿烂换烂；同时收集/合并需预解析真实 IP 故障域的少量入围节点。

import {
  DAILY_EVICTION_THRESHOLD,
  GOOD_MAX_FAILURE_RATE,
  isHealthyReplacementEvidence,
  ISOLATED_DISCONNECT_DEGRADED_THRESHOLD,
  ISOLATED_DISCONNECT_RETIRE_THRESHOLD,
  SHORT_LIVED_EVICTION_THRESHOLD,
  SOLID_MAX_EVICTIONS_72H,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
import {
  applyResolvedDomains,
  type PoolCandidate,
  type PoolCatalogEntry,
  type PoolLiveness
} from './cursorStablePoolCore'
import type { PoolState } from './cursorStablePoolState'

/** 滚动 24 小时内短命死亡（真实在位 < 45 分钟即挂）达到该次数时，允许在安全闸门保护下淘汰该在位成员（与选拔短期 bad 熔断共用同一阈值）。 */
export const INCUMBENT_EVICTION_RETIRE_THRESHOLD = SHORT_LIVED_EVICTION_THRESHOLD

/** 滚动 24 小时内无论存活时长累计强换达到该次数时，同样允许在安全闸门保护下淘汰该在位成员（堵死慢性频死老节点）。 */
export const INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD = DAILY_EVICTION_THRESHOLD

/** 滚动 24 小时强换达到该次数且含短命死亡、同时 Wilson 上界已突破稳健红线（> 0.5%）时，允许清退占坑热备，不误伤上界 ≤ 0.5% 的高流量劳模。 */
export const INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD = 3

/** 滚动 72 小时单节点孤立真实业务断连达到该次数时，允许在安全闸门保护下清退专杀长连接的节点。 */
export const INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD = ISOLATED_DISCONNECT_RETIRE_THRESHOLD

/** 滚动 24 小时单节点孤立真实业务断连达到该次数且 Wilson 上界突破 0.5% 时，允许在安全闸门保护下提前清退，严保低上界高流量劳模。 */
export const INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD = ISOLATED_DISCONNECT_DEGRADED_THRESHOLD

/** 频死在位淘汰触发整配置重载的最短间隔（6 小时），避免频繁重载切断 provider 组连接。 */
export const INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 单轮按需解析真实 IP 故障域时预取的排名前 N 候选上限（控制 DNS 并发规模）。 */
export const DNS_PREFETCH_LIMIT = 24

export interface FrequentDeadTarget {
  readonly name: string
  readonly tier: NodeEvidence['tier']
  readonly shortLivedEvictions24h: number
  readonly evictions24h: number
  readonly evictions72h: number
  readonly clientDisconnects24h: number
  readonly clientDisconnects72h: number
}

/**
 * 节点是否达到在位安全淘汰的确凿劣化门槛（零误杀新节点、纯探针抖动与低上界高流量劳模）：
 * 1. 台账已硬判 `bad`（含 24h 短命 ≥ 2、24h 联合事故 ≥ 4、24h 单节点孤立断连 ≥ 3 或统计学 95% 置信度确认劣于 0.5%）；
 * 2. 滚动 72 小时联合事故（强换 + 孤立断连，5 分钟互斥去重）> `SOLID_MAX_EVICTIONS_72H`（≥ 4 次，清退跨天慢性频死老油条）；
 * 3. 滚动 24 小时强换 ≥ 3 次且含短命死亡（≥ 1），同时 Wilson 上界已超 `GOOD_MAX_FAILURE_RATE`（0.5%，严守不误伤高流量劳模）；
 * 4. 滚动 72 小时单节点孤立真实断连 ≥ 3 次，或 24 小时存在至少 1 次孤立真实断连且联合事故（强换 + 孤立断连）≥ 2 次同时 Wilson 上界已超 0.5%（堵死断连与强换分记两本账的夹缝盲区，同时绝不误杀纯探针抖动与低上界劳模）。
 */
export function isFrequentDeadEvidence(ev: NodeEvidence | undefined): boolean {
  if (!ev) {
    return false
  }
  const shortLived24h = ev.shortLivedEvictions24h ?? 0
  const evictions24h = ev.evictions24h ?? 0
  const evictions72h = ev.evictions72h ?? 0
  const disconnects24h = ev.clientDisconnects24h ?? 0
  const disconnects72h = ev.clientDisconnects72h ?? 0
  const disruptions24h = evictions24h + disconnects24h
  const disruptions72h = evictions72h + disconnects72h
  if (
    ev.tier === 'bad' ||
    shortLived24h >= INCUMBENT_EVICTION_RETIRE_THRESHOLD ||
    disruptions24h >= INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD ||
    disruptions72h > SOLID_MAX_EVICTIONS_72H ||
    disconnects72h >= INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD
  ) {
    return true
  }
  return (
    (evictions24h >= INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD &&
      shortLived24h >= 1 &&
      ev.upperBound > GOOD_MAX_FAILURE_RATE) ||
    (disconnects24h >= 1 &&
      disruptions24h >= INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD &&
      ev.upperBound > GOOD_MAX_FAILURE_RATE)
  )
}

/** 是否仍在 6 小时频死重载冷却期内（使用绝对差值防御系统时钟倒拨）。 */
export function isEvictionReloadCoolingDown(state: PoolState, nowMs: number): boolean {
  return (
    state.lastEvictionReloadAtMs !== undefined &&
    Math.abs(nowMs - state.lastEvictionReloadAtMs) < INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  )
}

/** 筛出达到确凿劣化淘汰门槛、未受活跃 Cursor 流保护、且移除后至少还有 1 个存活成员的最高优先级淘汰目标。 */
export function pickFrequentDeadIncumbent(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  protectedMembers: ReadonlySet<string>
): FrequentDeadTarget | undefined {
  if (state.members.length < 2) {
    return undefined
  }
  const eligible = state.members
    .map((member, index) => {
      const ev = evidence.get(member.name)
      return {
        name: member.name,
        index,
        ev,
        tier: ev?.tier ?? ('unknown' as const),
        shortLivedEvictions24h: ev?.shortLivedEvictions24h ?? 0,
        evictions24h: ev?.evictions24h ?? 0,
        evictions72h: ev?.evictions72h ?? 0,
        clientDisconnects24h: ev?.clientDisconnects24h ?? 0,
        clientDisconnects72h: ev?.clientDisconnects72h ?? 0
      }
    })
    .filter((item) => {
      if (!isFrequentDeadEvidence(item.ev)) {
        return false
      }
      if (protectedMembers.has(item.name)) {
        return false
      }
      return state.members.some(
        (member) => member.name !== item.name && liveness.observed.get(member.name) === true
      )
    })
    .sort(
      (a, b) =>
        Number(b.tier === 'bad') - Number(a.tier === 'bad') ||
        b.shortLivedEvictions24h - a.shortLivedEvictions24h ||
        b.clientDisconnects24h - a.clientDisconnects24h ||
        b.evictions24h + b.clientDisconnects24h - (a.evictions24h + a.clientDisconnects24h) ||
        b.clientDisconnects72h - a.clientDisconnects72h ||
        b.evictions72h + b.clientDisconnects72h - (a.evictions72h + a.clientDisconnects72h) ||
        b.index - a.index
    )
  const top = eligible[0]
  return top
    ? {
        name: top.name,
        tier: top.tier,
        shortLivedEvictions24h: top.shortLivedEvictions24h,
        evictions24h: top.evictions24h,
        evictions72h: top.evictions72h,
        clientDisconnects24h: top.clientDisconnects24h,
        clientDisconnects72h: top.clientDisconnects72h
      }
    : undefined
}

/** 在位安全淘汰仅允许换入 Bucket 0/1/2 的优质或未测候选，杜绝拿另一个 Bucket 3 劣化节点顶替。 */
export function filterHealthyReplacementCandidates(
  ranked: readonly PoolCandidate[],
  evidence: ReadonlyMap<string, NodeEvidence>
): PoolCandidate[] {
  return ranked.filter((candidate) => isHealthyReplacementEvidence(evidence.get(candidate.name)))
}

/** 收集本轮需要解析真实公网 IP 的节点名（当前池成员 + 排名前 N 候选）。 */
export function collectDnsPrefetchNames(
  state: PoolState,
  ranked: readonly PoolCandidate[]
): Set<string> {
  const targetNames = new Set<string>(state.members.map((member) => member.name))
  for (const candidate of ranked.slice(0, DNS_PREFETCH_LIMIT)) {
    targetNames.add(candidate.name)
  }
  return targetNames
}

/** 提取需解析的去重非空 server 列表，并把真实 IP 解析结果合并写入候选映射。 */
export function applyResolvedDomainsToMap(
  targetNames: ReadonlySet<string>,
  byName: ReadonlyMap<string, PoolCatalogEntry>,
  resolvedByHost: ReadonlyMap<string, readonly string[]>,
  targetMap: Map<string, PoolCandidate>
): void {
  if (resolvedByHost.size === 0) {
    return
  }
  for (const name of targetNames) {
    const entry = byName.get(name)
    const server = typeof entry?.record.server === 'string' ? entry.record.server : undefined
    if (entry) {
      targetMap.set(name, applyResolvedDomains(entry.candidate, server, resolvedByHost))
    }
  }
}
