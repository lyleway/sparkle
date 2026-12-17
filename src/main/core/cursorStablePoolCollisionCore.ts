// [INPUT] cursorProxyGroup::CursorDedicatedGroupName (POS: Sparkle 分组命名常量) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池纯逻辑)
// [OUTPUT] GroupPinSnapshot · PinRebalanceMove · hasPotentialUnoccupiedTarget · planCursorPoolPinDedup
// [POS] Cursor 稳定池三组跨组防撞与碰撞自动散开的纯决策逻辑（零 IO、零时钟）：
//       发现两个 Cursor 专用组钉在同一个物理节点时，保留首选该席位（all[0] 匹配，或组序靠前）的组，
//       为其余冲突组按其自身优先级挑选未被任何组占用且存活、未隔离的空闲池席位；
//       并在拉取全量 `/proxies` 之前提供零 I/O 快筛 `hasPotentialUnoccupiedTarget`，稳态零开销。

import type { CursorDedicatedGroupName } from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'

export interface GroupPinSnapshot {
  readonly group: CursorDedicatedGroupName
  readonly fixed: string
  readonly all: readonly string[]
}

export interface PinRebalanceMove {
  readonly group: CursorDedicatedGroupName
  readonly from: string
  readonly to: string
}

interface CollisionPlan {
  readonly displaced: readonly GroupPinSnapshot[]
  readonly claimed: Set<string>
}

function collectCollisions(snapshots: readonly GroupPinSnapshot[]): CollisionPlan {
  const byNode = new Map<string, GroupPinSnapshot[]>()
  const claimed = new Set<string>()
  for (const snap of snapshots) {
    if (!snap.fixed || !snap.all.includes(snap.fixed)) {
      continue
    }
    claimed.add(snap.fixed)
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
    // 优先保留把该节点放在首位（all[0]）的本命组；均非首位或均为主位时保留组序更靠前者（主 > Latest > Cursor 3）
    const keeper = holders.find((item) => item.all[0] === node) ?? holders[0]
    for (const holder of holders) {
      if (holder !== keeper) {
        displaced.push(holder)
      }
    }
  }
  return { displaced, claimed }
}

/**
 * 零 I/O 快筛：仅当存在重复钉住且至少存在一个未占用、未隔离的候选池席位时才返回 true，
 * 避免稳态或降级满占期间多余拉取 `/proxies`。
 */
export function hasPotentialUnoccupiedTarget(
  snapshots: readonly GroupPinSnapshot[],
  isExcluded: (poolNode: string) => boolean
): boolean {
  const { displaced, claimed } = collectCollisions(snapshots)
  if (displaced.length === 0) {
    return false
  }
  return displaced.some((snap) =>
    snap.all.some(
      (node) => originalNodeNameOf(node) !== undefined && !claimed.has(node) && !isExcluded(node)
    )
  )
}

/**
 * 为所有重复钉住的冲突组规划无碰撞改钉目标：按每组自身 `all` 优先级（热备优先）挑选首个
 * 属于池副本、未被其它组占用且通过 `isEligibleTarget`（存活且未隔离）的节点，并即时占位防二次撞车。
 */
export function planCursorPoolPinDedup(
  snapshots: readonly GroupPinSnapshot[],
  isEligibleTarget: (poolNode: string) => boolean
): PinRebalanceMove[] {
  const { displaced, claimed } = collectCollisions(snapshots)
  if (displaced.length === 0) {
    return []
  }
  const moves: PinRebalanceMove[] = []
  for (const snap of displaced) {
    const target = snap.all.find(
      (node) =>
        originalNodeNameOf(node) !== undefined && !claimed.has(node) && isEligibleTarget(node)
    )
    if (!target) {
      continue
    }
    claimed.add(target)
    moves.push({ group: snap.group, from: snap.fixed, to: target })
  }
  return moves
}
