// [INPUT] cursorNodeEvidenceCore::NodeEvidence (POS: 节点稳定度台账评分) ·
//         cursorStablePoolCore::applyResolvedDomains/PoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态)
// [OUTPUT] INCUMBENT_EVICTION_RETIRE_THRESHOLD · INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · DNS_PREFETCH_PER_BUCKET · FrequentDeadTarget · isEvictionReloadCoolingDown · pickFrequentDeadIncumbent · collectDnsPrefetchNames · applyResolvedDomainsToMap
// [POS] Cursor 稳定池在位频死安全淘汰与按需 DNS 预取的纯决策逻辑：判断 6 小时重载冷却、筛选满足 24h 频死阈值且不受活跃流保护、
//       且移除后仍保留至少 1 个存活成员的在位节点（单轮最多 1 席），并收集/合并需预解析真实 IP 故障域的少量入围节点。

import type { NodeEvidence } from './cursorNodeEvidenceCore'
import {
  applyResolvedDomains,
  type PoolCandidate,
  type PoolCatalogEntry,
  type PoolLiveness
} from './cursorStablePoolCore'
import type { PoolState } from './cursorStablePoolState'

/** 滚动 24 小时内被稳定池强制换出达到该次数时，允许在安全闸门保护下淘汰该在位成员。 */
export const INCUMBENT_EVICTION_RETIRE_THRESHOLD = 3

/** 频死在位淘汰触发整配置重载的最短间隔（6 小时），避免频繁重载切断 provider 组连接。 */
export const INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 单轮按需解析真实 IP 故障域时，纯 TCP 与全协议各自预取的排名上限（控制 DNS 并发规模）。 */
export const DNS_PREFETCH_PER_BUCKET = 16

export interface FrequentDeadTarget {
  readonly name: string
  readonly evictions24h: number
}

/** 是否仍在 6 小时频死重载冷却期内（使用绝对差值防御系统时钟倒拨）。 */
export function isEvictionReloadCoolingDown(state: PoolState, nowMs: number): boolean {
  return (
    state.lastEvictionReloadAtMs !== undefined &&
    Math.abs(nowMs - state.lastEvictionReloadAtMs) < INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  )
}

/** 筛出达到 24 小时频死阈值、未受活跃 Cursor 流保护、且移除后至少还有 1 个存活成员的最高优先级淘汰目标。 */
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
    .map((member, index) => ({
      name: member.name,
      index,
      evictions24h: evidence.get(member.name)?.evictions24h ?? 0
    }))
    .filter((item) => {
      if (item.evictions24h < INCUMBENT_EVICTION_RETIRE_THRESHOLD) {
        return false
      }
      if (protectedMembers.has(item.name)) {
        return false
      }
      return state.members.some(
        (member) => member.name !== item.name && liveness.observed.get(member.name) === true
      )
    })
    .sort((a, b) => b.evictions24h - a.evictions24h || b.index - a.index)
  const top = eligible[0]
  return top ? { name: top.name, evictions24h: top.evictions24h } : undefined
}

/** 收集本轮需要解析真实公网 IP 的节点名（当前池成员 + 前 N 纯 TCP 候选 + 前 N 全协议候选）。 */
export function collectDnsPrefetchNames(
  state: PoolState,
  ranked: readonly PoolCandidate[]
): Set<string> {
  const targetNames = new Set<string>(state.members.map((member) => member.name))
  let tcpSeen = 0
  let anySeen = 0
  for (const candidate of ranked) {
    if (anySeen < DNS_PREFETCH_PER_BUCKET) {
      targetNames.add(candidate.name)
      anySeen += 1
    }
    if (candidate.transport !== 'udp' && tcpSeen < DNS_PREFETCH_PER_BUCKET) {
      targetNames.add(candidate.name)
      tcpSeen += 1
    }
    if (anySeen >= DNS_PREFETCH_PER_BUCKET && tcpSeen >= DNS_PREFETCH_PER_BUCKET) {
      break
    }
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
