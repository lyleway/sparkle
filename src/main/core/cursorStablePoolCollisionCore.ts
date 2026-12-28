// [INPUT] cursorNodeEvidenceCore::NodeEvidence (POS: 节点稳定度台账证据类型) ·
//         cursorProxyGroup::CursorDedicatedGroupName (POS: Sparkle 分组命名常量) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolHealthCore::sortPoolMembersByEvidence (POS: 池成员按稳定度证据重排纯逻辑)
// [OUTPUT] GroupPinSnapshot · PinRebalanceReason · PinRebalanceMove · PinDedupOptions · hasPotentialUnoccupiedTarget · planCursorPoolPinDedup
// [POS] Cursor 稳定池三组劣化席位无损疏散、跨组防撞散开与 UDP→空闲健康 TCP 无损迁移的纯决策逻辑（零 IO、零时钟）：
//       1) 凡当前组停留在已禁赛/隔离的劣化席位（`isAvoided`）时，优先迁向未被占用的健康席位（TCP 优先），全占时兜底迁向负载最轻的健康存活席位，严格单调零震荡；
//       2) 多个健康组钉在同一物理节点时，按「先来后到」优先保留连续在位起点（sinceMs）更早的老住户（未知或相同时回退首选首位 all[0] 与组序靠前），为冲突组按稳定度证据挑选健康空闲席位（TCP 优先）；
//       3) 当活跃组停留在 UDP/QUIC 席位且池内存在空闲且健康的非 UDP（TCP）席位时，规划无损迁往该 TCP 席位（绝不与兄弟组碰撞，严格单调零震荡）；
//       4) 在发起单点探测前提供零 I/O 快筛 `hasPotentialUnoccupiedTarget`，稳态零开销。

import type { NodeEvidence } from './cursorNodeEvidenceCore'
import type { CursorDedicatedGroupName } from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'
import { sortPoolMembersByEvidence } from './cursorStablePoolHealthCore'

export interface GroupPinSnapshot {
  readonly group: CursorDedicatedGroupName
  readonly fixed: string
  readonly all: readonly string[]
  /** 该组在当前出口节点上的连续在位起点时间戳（毫秒，>0 有效）；冲突裁决时更早者为老住户优先保留。 */
  readonly sinceMs?: number
}

export type PinRebalanceReason = 'collision' | 'degraded' | 'prefer-tcp'

export interface PinRebalanceMove {
  readonly group: CursorDedicatedGroupName
  readonly from: string
  readonly to: string
  readonly reason: PinRebalanceReason
}

export interface PinDedupOptions {
  /** 判断在位节点本身是否已劣化/隔离需要无损疏散；缺省时仅处理碰撞，避免把临时探测失败的候选误当作劣化在位。 */
  readonly isAvoided?: (poolNode: string) => boolean
  /** 判断池节点底层传输是否为 UDP/QUIC；仅在存在空闲且健康非 UDP 席位时平滑迁往 TCP（不挤占兄弟组、零震荡）。 */
  readonly isUdp?: (poolNode: string) => boolean
}

interface CollisionPlan {
  readonly displaced: readonly GroupPinSnapshot[]
  readonly claimed: Set<string>
  readonly holderCount: Map<string, number>
}

function pickCollisionKeeper(holders: readonly GroupPinSnapshot[], node: string): GroupPinSnapshot {
  let keeper = holders[0]
  for (let i = 1; i < holders.length; i += 1) {
    const candidate = holders[i]
    const keeperSince =
      keeper.sinceMs && keeper.sinceMs > 0 ? keeper.sinceMs : Number.POSITIVE_INFINITY
    const candSince =
      candidate.sinceMs && candidate.sinceMs > 0 ? candidate.sinceMs : Number.POSITIVE_INFINITY
    if (candSince !== keeperSince) {
      if (candSince < keeperSince) {
        keeper = candidate
      }
      continue
    }
    const keeperPrimary = keeper.all[0] === node
    const candPrimary = candidate.all[0] === node
    if (candPrimary && !keeperPrimary) {
      keeper = candidate
    }
  }
  return keeper
}

function collectCollisions(snapshots: readonly GroupPinSnapshot[]): CollisionPlan {
  const byNode = new Map<string, GroupPinSnapshot[]>()
  const claimed = new Set<string>()
  const holderCount = new Map<string, number>()
  for (const snap of snapshots) {
    if (!snap.fixed || !snap.all.includes(snap.fixed)) {
      continue
    }
    claimed.add(snap.fixed)
    holderCount.set(snap.fixed, (holderCount.get(snap.fixed) ?? 0) + 1)
    const list = byNode.get(snap.fixed)
    if (list) {
      list.push(snap)
    } else {
      byNode.set(snap.fixed, [snap])
    }
  }
  const displaced: GroupPinSnapshot[] = []
  for (const [node, holders] of byNode) {
    if (holders.length < 2) {
      continue
    }
    const keeper = pickCollisionKeeper(holders, node)
    for (const holder of holders) {
      if (holder !== keeper) {
        displaced.push(holder)
      }
    }
  }
  return { displaced, claimed, holderCount }
}

/**
 * 零 I/O 快筛：仅当存在待无损疏散的劣化/隔离在位组（且池内有至少 1 个健康席位）、
 * 健康组重复钉住且至少有 1 个健康空闲席位、或健康组停留在 UDP 席位且至少有 1 个空闲健康非 UDP 席位时返回 true，稳态零探测开销。
 */
export function hasPotentialUnoccupiedTarget(
  snapshots: readonly GroupPinSnapshot[],
  isExcluded: (poolNode: string) => boolean,
  isUdp?: (poolNode: string) => boolean
): boolean {
  const healthySnaps: GroupPinSnapshot[] = []
  for (const snap of snapshots) {
    if (!snap.fixed || !snap.all.includes(snap.fixed)) {
      continue
    }
    if (isExcluded(snap.fixed)) {
      const hasHealthyTarget = snap.all.some(
        (node) =>
          originalNodeNameOf(node) !== undefined && node !== snap.fixed && !isExcluded(node)
      )
      if (hasHealthyTarget) {
        return true
      }
      continue
    }
    healthySnaps.push(snap)
  }
  const { displaced, claimed } = collectCollisions(healthySnaps)
  if (
    displaced.some((snap) =>
      snap.all.some(
        (node) => originalNodeNameOf(node) !== undefined && !claimed.has(node) && !isExcluded(node)
      )
    )
  ) {
    return true
  }
  if (!isUdp) {
    return false
  }
  return healthySnaps.some(
    (snap) =>
      isUdp(snap.fixed) &&
      snap.all.some(
        (node) =>
          originalNodeNameOf(node) !== undefined &&
          !claimed.has(node) &&
          !isExcluded(node) &&
          !isUdp(node)
      )
  )
}

/**
 * 为劣化/隔离在位组、重复钉住冲突组与停留在 UDP 的健康组规划无损改钉目标：
 * 1) 优先把落在 `isAvoided` 劣化/隔离席位的组迁往空闲健康席位（TCP 优先）；
 * 2) 再把健康席位上的碰撞冲突组散开到剩余空闲健康席位（TCP 优先）；
 * 3) 若仍有健康组停留在 UDP 席位且存在空闲健康非 UDP（TCP）席位，平滑迁往该 TCP 席位（不挤占兄弟组、严格单调零震荡）；
 * 4) 若空闲健康席位耗尽但仍有组留在劣化/隔离席位，兜底迁向当前负载最轻且证据最优的健康存活席位。
 */
export function planCursorPoolPinDedup(
  snapshots: readonly GroupPinSnapshot[],
  isEligibleTarget: (poolNode: string) => boolean,
  evidence?: ReadonlyMap<string, NodeEvidence>,
  options?: PinDedupOptions
): PinRebalanceMove[] {
  const isAvoided = options?.isAvoided
  const isUdp = options?.isUdp
  const isUdpOriginal = isUdp
    ? (orig: string): boolean => {
        for (const snap of snapshots) {
          const match = snap.all.find((node) => originalNodeNameOf(node) === orig)
          if (match) {
            return isUdp(match)
          }
        }
        return false
      }
    : undefined
  const degradedSnaps: GroupPinSnapshot[] = []
  const healthySnaps: GroupPinSnapshot[] = []
  for (const snap of snapshots) {
    if (!snap.fixed || !snap.all.includes(snap.fixed)) {
      continue
    }
    if (isAvoided?.(snap.fixed)) {
      degradedSnaps.push(snap)
    } else {
      healthySnaps.push(snap)
    }
  }
  const { displaced, claimed, holderCount } = collectCollisions(healthySnaps)
  const displacedSet = new Set(displaced)
  const moves: PinRebalanceMove[] = []
  const unplacedDegraded: GroupPinSnapshot[] = []

  const claimTarget = (target: string): void => {
    claimed.add(target)
    holderCount.set(target, (holderCount.get(target) ?? 0) + 1)
  }

  for (const snap of degradedSnaps) {
    const candidates = snap.all.filter(
      (node) =>
        originalNodeNameOf(node) !== undefined && !claimed.has(node) && isEligibleTarget(node)
    )
    const target = sortPoolMembersByEvidence(candidates, evidence, isUdpOriginal)[0]
    if (!target) {
      unplacedDegraded.push(snap)
      continue
    }
    claimTarget(target)
    moves.push({ group: snap.group, from: snap.fixed, to: target, reason: 'degraded' })
  }

  for (const snap of displaced) {
    const candidates = snap.all.filter(
      (node) =>
        originalNodeNameOf(node) !== undefined && !claimed.has(node) && isEligibleTarget(node)
    )
    const target = sortPoolMembersByEvidence(candidates, evidence, isUdpOriginal)[0]
    if (!target) {
      continue
    }
    claimTarget(target)
    moves.push({ group: snap.group, from: snap.fixed, to: target, reason: 'collision' })
  }

  if (isUdp) {
    for (const snap of healthySnaps) {
      if (displacedSet.has(snap) || !isUdp(snap.fixed)) {
        continue
      }
      const candidates = snap.all.filter(
        (node) =>
          originalNodeNameOf(node) !== undefined &&
          !claimed.has(node) &&
          isEligibleTarget(node) &&
          !isUdp(node)
      )
      const target = sortPoolMembersByEvidence(candidates, evidence, isUdpOriginal)[0]
      if (!target) {
        continue
      }
      claimTarget(target)
      moves.push({ group: snap.group, from: snap.fixed, to: target, reason: 'prefer-tcp' })
    }
  }

  for (const snap of unplacedDegraded) {
    const candidates = snap.all.filter(
      (node) =>
        originalNodeNameOf(node) !== undefined && node !== snap.fixed && isEligibleTarget(node)
    )
    const byEvidence = sortPoolMembersByEvidence(candidates, evidence, isUdpOriginal)
    const evidenceRank = new Map(byEvidence.map((node, idx) => [node, idx]))
    byEvidence.sort(
      (a, b) =>
        (holderCount.get(a) ?? 0) - (holderCount.get(b) ?? 0) ||
        (evidenceRank.get(a) ?? 0) - (evidenceRank.get(b) ?? 0)
    )
    const target = byEvidence[0]
    if (!target) {
      continue
    }
    claimTarget(target)
    moves.push({ group: snap.group, from: snap.fixed, to: target, reason: 'degraded' })
  }

  return moves
}
