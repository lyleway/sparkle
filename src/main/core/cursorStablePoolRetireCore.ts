// [INPUT] cursorNodeEvidenceCore::NodeEvidence/SHORT_LIVED_EVICTION_THRESHOLD/DAILY_EVICTION_THRESHOLD (POS: 节点稳定度台账评分与短期熔断阈值) ·
//         cursorStablePoolCore::applyResolvedDomains/PoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态)
// [OUTPUT] INCUMBENT_EVICTION_RETIRE_THRESHOLD · INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD · INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · DNS_PREFETCH_LIMIT · FrequentDeadTarget · isFrequentDeadEvidence · isEvictionReloadCoolingDown · pickFrequentDeadIncumbent · collectDnsPrefetchNames · applyResolvedDomainsToMap
// [POS] Cursor 稳定池在位频死安全淘汰与按需 DNS 预取的纯决策逻辑：判断 6 小时重载冷却、筛选满足 24h 短命死亡（存活 < 45 分钟即挂 ≥ 2 次）或 24h 任意强换 ≥ 4 次且不受活跃流保护、
//       且移除后仍保留至少 1 个存活成员的在位节点（单轮最多 1 席），并收集/合并需预解析真实 IP 故障域的少量入围节点。

import {
  DAILY_EVICTION_THRESHOLD,
  SHORT_LIVED_EVICTION_THRESHOLD,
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

/** 频死在位淘汰触发整配置重载的最短间隔（6 小时），避免频繁重载切断 provider 组连接。 */
export const INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 单轮按需解析真实 IP 故障域时预取的排名前 N 候选上限（控制 DNS 并发规模）。 */
export const DNS_PREFETCH_LIMIT = 24

export interface FrequentDeadTarget {
  readonly name: string
  readonly shortLivedEvictions24h: number
  readonly evictions24h: number
}

/** 节点近 24 小时强换频次是否达到在位安全淘汰门槛（短命 ≥ 2 次，或任意在位时长累计 ≥ 4 次）。 */
export function isFrequentDeadEvidence(ev: NodeEvidence | undefined): boolean {
  if (!ev) {
    return false
  }
  return (
    (ev.shortLivedEvictions24h ?? 0) >= INCUMBENT_EVICTION_RETIRE_THRESHOLD ||
    (ev.evictions24h ?? 0) >= INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD
  )
}

/** 是否仍在 6 小时频死重载冷却期内（使用绝对差值防御系统时钟倒拨）。 */
export function isEvictionReloadCoolingDown(state: PoolState, nowMs: number): boolean {
  return (
    state.lastEvictionReloadAtMs !== undefined &&
    Math.abs(nowMs - state.lastEvictionReloadAtMs) < INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  )
}

/** 筛出达到 24 小时频死淘汰阈值、未受活跃 Cursor 流保护、且移除后至少还有 1 个存活成员的最高优先级淘汰目标。 */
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
        shortLivedEvictions24h: ev?.shortLivedEvictions24h ?? 0,
        evictions24h: ev?.evictions24h ?? 0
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
        b.shortLivedEvictions24h - a.shortLivedEvictions24h ||
        b.evictions24h - a.evictions24h ||
        b.index - a.index
    )
  const top = eligible[0]
  return top
    ? {
        name: top.name,
        shortLivedEvictions24h: top.shortLivedEvictions24h,
        evictions24h: top.evictions24h
      }
    : undefined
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
