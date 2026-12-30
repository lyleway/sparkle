// [INPUT] cursorNodeEvidenceCore::MAX_HEALTHY_HEAD_TIMEOUTS_72H/NodeEvidence/isHealthyReplacementEvidence (POS: 节点稳定度台账评分与健康替补门槛) ·
//         cursorStablePoolCore::PoolCandidate (POS: Cursor 稳定池候选建模) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池的持久状态与纯转移) ·
//         proxyProbeQualityCore::ProbeQualitySummary (POS: 节点准入前按目标 URL 隔离的实时探活历史质量评估纯逻辑)
// [OUTPUT] MAX_CLEAN_FALLBACK_FAILURE_RATE · DNS_PREFETCH_LIMIT · CandidateTierPartition · isCleanFallbackEvidence · partitionCandidatesByTier · collectDnsPrefetchNames
// [POS] Cursor 稳定池全局唯一的纯质量优先候选分层策略真源（SSOT，零 IO、零时钟、协议无关）：
//       被空席补位（`cursorStablePoolTieredAdmit::fillSeats`）、在位劣化淘汰（`cursorStablePoolMaintainer`）与按需 DNS 预解析共同消费，
//       严格以真实稳定度口碑与实时探活质量分层：
//       Tier 1（健康优质：Bucket 0/1/2 且通过实时探活质量闸门）→ Tier 2（干净老牌：72h 零实损零宕机低体检超时且失败率 ≤ 5% 且通过探活质量闸门）→ Tier 3（仅空池全灭防饿死兜底的其余非 `bad` 候选），
//       彻底拒绝垃圾/高频超时节点混入，不设人为 TCP/UDP 配额。

import {
  isHealthyReplacementEvidence,
  MAX_HEALTHY_HEAD_TIMEOUTS_72H,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
import type { PoolCandidate } from './cursorStablePoolCore'
import type { PoolState } from './cursorStablePoolState'
import type { ProbeQualitySummary } from './proxyProbeQualityCore'

/** 当 Bucket 0/1/2 候选耗尽时，允许作为干净老牌兜底的近 72h 零实损零宕机非 `bad` 节点长期失败率上限（5%）。 */
export const MAX_CLEAN_FALLBACK_FAILURE_RATE = 0.05

/** 单轮按需解析真实 IP 故障域时预取的排名前 N 候选上限（严格按质量排序分配）。 */
export const DNS_PREFETCH_LIMIT = 24

export interface CandidateTierPartition {
  /** Tier 1：Bucket 0/1/2 且通过实时探活质量闸门（无高频超时/高尾尖峰）的健康优质候选。 */
  readonly primary: readonly PoolCandidate[]
  /** Tier 2：非 Bucket 0/1/2、但近 72h 零实损零宕机低体检超时非 `bad`、失败率 ≤ 5% 且通过探活质量闸门的干净老牌候选。 */
  readonly fallback: readonly PoolCandidate[]
  /** Tier 3（仅空池防饿死兜底）：其余非 `bad` 候选（未命中探活劣化的优先于探活劣化候选，非空池严禁准入）。 */
  readonly degraded: readonly PoolCandidate[]
}

/** 判断节点是否满足 Tier 2 干净老牌替补门槛（近 72h 零实损、零宕机、体检超时 ≤ 3、非 `bad`、失败率 ≤ 5% 且未命中探活劣化）。 */
export function isCleanFallbackEvidence(
  ev: NodeEvidence | undefined,
  probeQuality?: ProbeQualitySummary
): boolean {
  if (probeQuality?.poorForAdmission) return false
  if (!ev) return true
  if (ev.tier === 'bad') return false
  const losses72h = (ev.evictions72h ?? 0) + (ev.clientDisconnects72h ?? 0)
  return (
    losses72h === 0 &&
    (ev.outages72h ?? 0) === 0 &&
    (ev.headTimeouts72h ?? 0) <= MAX_HEALTHY_HEAD_TIMEOUTS_72H &&
    ev.failureRate <= MAX_CLEAN_FALLBACK_FAILURE_RATE
  )
}

/** 按真实质量与实时探活健康度单趟切分候选三档（自动剔除 `bad`，保持每档内部原稳定度→延迟顺序，零协议偏置）。 */
export function partitionCandidatesByTier(
  ranked: readonly PoolCandidate[],
  evidence: ReadonlyMap<string, NodeEvidence>,
  probeQuality?: ReadonlyMap<string, ProbeQualitySummary>
): CandidateTierPartition {
  const primary: PoolCandidate[] = []
  const fallback: PoolCandidate[] = []
  const degradedCleanProbe: PoolCandidate[] = []
  const degradedPoorProbe: PoolCandidate[] = []
  for (const candidate of ranked) {
    const ev = evidence.get(candidate.name)
    if (ev?.tier === 'bad') {
      continue
    }
    const pq = probeQuality?.get(candidate.name)
    if (pq?.poorForAdmission) {
      degradedPoorProbe.push(candidate)
      continue
    }
    if (isHealthyReplacementEvidence(ev)) {
      primary.push(candidate)
    } else if (isCleanFallbackEvidence(ev, pq)) {
      fallback.push(candidate)
    } else {
      degradedCleanProbe.push(candidate)
    }
  }
  return {
    primary,
    fallback,
    degraded: [...degradedCleanProbe, ...degradedPoorProbe]
  }
}

/** 收集本轮需要解析真实公网 IP 的节点名（当前池成员 + 排名前 N 优质候选）。 */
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
