// [INPUT] cursorNodeEvidenceCore::NodeEvidence/isHealthyReplacementEvidence (POS: 节点稳定度台账评分与健康替补门槛) ·
//         cursorStablePoolCore::PoolCandidate/hasRemainingNonUdpCandidates (POS: Cursor 稳定池候选建模与非 UDP 剩余判定) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池的持久状态与纯转移)
// [OUTPUT] MAX_TCP_FALLBACK_FAILURE_RATE · DNS_PREFETCH_LIMIT · CandidateTierPartition · EligibleNonUdpOptions · isCleanFallbackTcpEvidence · partitionCandidatesByTier · hasRemainingCleanTcpCandidates · hasEligibleNonUdpReplacement · collectDnsPrefetchNames
// [POS] Cursor 稳定池全局唯一的候选分层与 TCP 优先策略真源（SSOT，零 IO、零时钟）：
//       被空席补位（`cursorStablePoolAdmit::fillSeats`）、在位劣化淘汰与超标 UDP 收敛（`cursorStablePoolMaintainer` / `cursorStablePoolRetireCore`）及按需 DNS 预解析共同消费，
//       统一执行「Tier 1 Bucket 0/1/2 TCP → Tier 2 近 72h 零实损零宕机非 bad 且失败率 ≤ 5% 老牌 TCP → Tier 3 Bucket 0/1/2 UDP → Tier 4（仅空池防饿死）其余非 bad」，
//       从结构上消除空席补位与在位淘汰的策略分裂。

import { isHealthyReplacementEvidence, type NodeEvidence } from './cursorNodeEvidenceCore'
import { hasRemainingNonUdpCandidates, type PoolCandidate } from './cursorStablePoolCore'
import type { PoolState } from './cursorStablePoolState'

/** 当 Bucket 0/1/2 TCP 耗尽时，允许作为 TCP 兜底候选（严格排在任意 UDP 之前）的近 72h 零实损零宕机非 `bad` TCP 长期失败率上限（5%）。 */
export const MAX_TCP_FALLBACK_FAILURE_RATE = 0.05

/** 单轮按需解析真实 IP 故障域时预取的排名前 N 候选上限（恒优先分配给非 UDP 候选）。 */
export const DNS_PREFETCH_LIMIT = 24

export interface CandidateTierPartition {
  /** Tier 1：Bucket 0/1/2 非 UDP（TCP）候选（proven / solid / 未测零失败 / 单次偶发）。 */
  readonly primaryTcp: readonly PoolCandidate[]
  /** Tier 2：非 Bucket 0/1/2、但近 72h 零实损零宕机非 `bad` 且失败率 ≤ 5% 的干净老牌 TCP。 */
  readonly fallbackTcp: readonly PoolCandidate[]
  /** Tier 3：Bucket 0/1/2 UDP/QUIC 候选（仅在全部干净 TCP 耗尽后才允许动用）。 */
  readonly primaryUdp: readonly PoolCandidate[]
  /** Tier 4a（仅空池防饿死兜底）：含 72h 实损/宕机或失败率 > 5% 的非 `bad` TCP。 */
  readonly degradedTcp: readonly PoolCandidate[]
  /** Tier 4b（仅空池防饿死兜底）：含 72h 实损/宕机或失败率 > 5% 的非 `bad` UDP。 */
  readonly degradedUdp: readonly PoolCandidate[]
}

export interface EligibleNonUdpOptions {
  /** 可选：本轮实际具备有效延迟或稳健口碑的可选集合，用于排除订阅静态目录中的离线死 TCP。 */
  readonly eligibleNames?: ReadonlySet<string>
  /** 可选：过滤处于 5 分钟物理入口短路熔断期的候选。 */
  readonly isHostCircuitOpen?: (candidateName: string) => boolean
}

/** 近 72h 零实损、零宕机波段、非 `bad` 且长期失败率 ≤ 5% 的干净老牌 TCP 兜底判定（Bucket 0/1/2 TCP 耗尽时严格排在任意 UDP 之前）。 */
export function isCleanFallbackTcpEvidence(ev: NodeEvidence | undefined): boolean {
  if (!ev) return true
  if (ev.tier === 'bad') return false
  const losses72h = (ev.evictions72h ?? 0) + (ev.clientDisconnects72h ?? 0)
  return (
    losses72h === 0 &&
    (ev.outages72h ?? 0) === 0 &&
    ev.failureRate <= MAX_TCP_FALLBACK_FAILURE_RATE
  )
}

/** 按稳定度与传输协议族单趟切分候选四档（自动剔除 `bad`，保持每档内部的原稳定度→延迟顺序）。 */
export function partitionCandidatesByTier(
  ranked: readonly PoolCandidate[],
  evidence: ReadonlyMap<string, NodeEvidence>
): CandidateTierPartition {
  const primaryTcp: PoolCandidate[] = []
  const fallbackTcp: PoolCandidate[] = []
  const primaryUdp: PoolCandidate[] = []
  const degradedTcp: PoolCandidate[] = []
  const degradedUdp: PoolCandidate[] = []
  for (const candidate of ranked) {
    const ev = evidence.get(candidate.name)
    if (ev?.tier === 'bad') {
      continue
    }
    const healthy = isHealthyReplacementEvidence(ev)
    if (candidate.transport !== 'udp') {
      if (healthy) {
        primaryTcp.push(candidate)
      } else if (isCleanFallbackTcpEvidence(ev)) {
        fallbackTcp.push(candidate)
      } else {
        degradedTcp.push(candidate)
      }
    } else if (healthy) {
      primaryUdp.push(candidate)
    } else {
      degradedUdp.push(candidate)
    }
  }
  return { primaryTcp, fallbackTcp, primaryUdp, degradedTcp, degradedUdp }
}

/** 判断 Tier 1 + Tier 2 干净 TCP 中是否仍有未入池、未排除的剩余候选（防 16 探预算耗尽时让 UDP 插队）。 */
export function hasRemainingCleanTcpCandidates(
  tiers: CandidateTierPartition,
  members: readonly PoolCandidate[],
  excluded: ReadonlySet<string>
): boolean {
  return hasRemainingNonUdpCandidates(
    [...tiers.primaryTcp, ...tiers.fallbackTcp],
    members,
    excluded
  )
}

/** 判断订阅池外是否存在未在冷却中、未熔断且属于 Tier 1/2 干净档的可用非 UDP（TCP）替补候选。 */
export function hasEligibleNonUdpReplacement(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>,
  candidateByName?: ReadonlyMap<string, PoolCandidate>,
  options?: EligibleNonUdpOptions
): boolean {
  if (!candidateByName) {
    return false
  }
  const memberNames = new Set(state.members.map((member) => member.name))
  for (const candidate of candidateByName.values()) {
    if (
      candidate.transport === 'udp' ||
      memberNames.has(candidate.name) ||
      candidate.name in state.retiredAtMs
    ) {
      continue
    }
    if (options?.eligibleNames && !options.eligibleNames.has(candidate.name)) {
      continue
    }
    if (options?.isHostCircuitOpen?.(candidate.name)) {
      continue
    }
    const ev = evidence.get(candidate.name)
    if (isHealthyReplacementEvidence(ev) || isCleanFallbackTcpEvidence(ev)) {
      return true
    }
  }
  return false
}

/** 收集本轮需要解析真实公网 IP 的节点名（当前池成员 + 排名前 N 候选；恒优先分配给非 UDP 候选，避免前排 UDP 挤占 TCP 故障域解析名额）。 */
export function collectDnsPrefetchNames(
  state: PoolState,
  ranked: readonly PoolCandidate[]
): Set<string> {
  const targetNames = new Set<string>(state.members.map((member) => member.name))
  const ordered = [
    ...ranked.filter((candidate) => candidate.transport !== 'udp'),
    ...ranked.filter((candidate) => candidate.transport === 'udp')
  ]
  for (const candidate of ordered.slice(0, DNS_PREFETCH_LIMIT)) {
    targetNames.add(candidate.name)
  }
  return targetNames
}
