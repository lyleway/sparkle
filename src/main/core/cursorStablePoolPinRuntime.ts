// [INPUT] cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池 `select` 单控制面在位守卫控制器) ·
//         cursorStablePoolCollisionCore::hasPotentialUnoccupiedTarget/planCursorPoolPinDedup/GroupPinSnapshot (POS: 三组劣化席位无损疏散与跨组防撞散开纯逻辑) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/originalNodeNameOf (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolHealthRuntime::LOST_PIN_REPROBE_DELAY_MS/observeCursorActiveNode/getCursorActiveSinceMs/isCursorNodeQuarantined/getCursorEvidenceMap/warmCursorEvidenceCache/registerCursorHealthSwitchListener/registerCursorEvidenceRefreshListener/resetCursorHealthTracker/probePoolNodeOnce (POS: Cursor 稳定池连续时长追踪、台账预热与候选按需测活) ·
//         cursorStablePoolHealthCore::sortPoolMembersByEvidence (POS: 池成员按稳定度证据重排纯逻辑) ·
//         cursorStablePoolRetireCore::isFrequentDeadEvidence (POS: 确凿劣化判定单一事实源) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Sparkle 分组命名的唯一出处) ·
//         mihomoApi::mihomoGroupDetail/mihomoChangeProxy (POS: mihomo 控制器访问层) ·
//         proxyTransportHealthView::isUdpProxyNodeName/registerUdpProxyNodeNamesListener (POS: 活跃订阅 UDP/QUIC 节点原名只读判定与首加载唤醒) ·
//         systemPowerGuard::isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] LOST_PIN_REPROBE_DELAY_MS · PIN_ALIGN_INTERVAL_MS · startCursorStablePoolPin · notifyStablePoolUnfixed · pollStablePoolPinNow
// [POS] Cursor 稳定池三组 `select` 单控制面在位对齐、劣化席位无损疏散与跨组防撞散开的运行时接线：
//       1) 启动先预热既有台账 JSON（消灭冷启动空台账盲窗），随后每 60 秒及成员重载/台账补刷后本地对齐三组选路（清孤儿选路、同步连续时长、无损疏散劣化/隔离席位与按需散开碰撞；稳态 0 次探活）；
//       2) 仅对拟迁入的健康候选做按需单点实测确认存活后，通过不关连接的 `stable-pool-pin` 平滑改钉（暗唤醒期跳过按需测活），破除劣化节点因心跳被保护无法退池的死锁。

import { appendAppLog } from '../utils/log'
import { CURSOR_DEDICATED_GROUP_NAMES, type CursorDedicatedGroupName } from './cursorProxyGroup'
import {
  hasPotentialUnoccupiedTarget,
  planCursorPoolPinDedup,
  type GroupPinSnapshot
} from './cursorStablePoolCollisionCore'
import { originalNodeNameOf, POOL_HEALTH_CHECK } from './cursorStablePoolCore'
import { sortPoolMembersByEvidence } from './cursorStablePoolHealthCore'
import {
  getCursorActiveSinceMs,
  getCursorEvidenceMap,
  isCursorNodeQuarantined,
  LOST_PIN_REPROBE_DELAY_MS,
  observeCursorActiveNode,
  probePoolNodeOnce,
  registerCursorEvidenceRefreshListener,
  registerCursorHealthSwitchListener,
  resetCursorHealthTracker,
  warmCursorEvidenceCache
} from './cursorStablePoolHealthRuntime'
import { createStablePoolPin, type StablePoolPin } from './cursorStablePoolPin'
import { isFrequentDeadEvidence } from './cursorStablePoolRetireCore'
import { mihomoChangeProxy, mihomoGroupDetail } from './mihomoApi'
import {
  isUdpProxyNodeName,
  registerUdpProxyNodeNamesListener
} from './proxyTransportHealthView'
import { isSystemPowerReady } from './systemPowerGuard'

export { LOST_PIN_REPROBE_DELAY_MS }

/** 定期本地选路对齐周期（60 秒）：仅同步 `select` 快照与按需散开碰撞，严禁无真实业务故障时探活切走在位节点。 */
export const PIN_ALIGN_INTERVAL_MS = POOL_HEALTH_CHECK.interval * 1000

const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode
const isUdpPoolNode = (poolNode: string): boolean => {
  const originalName = originalNodeNameOf(poolNode)
  return originalName !== undefined && isUdpProxyNodeName(originalName)
}

/** 各组最近一次观测到的 `select` 快照，支持一组在复测等待期间其余两组继续独立检查与防撞散开。 */
const roundSnapshots = new Map<CursorDedicatedGroupName, GroupPinSnapshot>()
/** 每组主动重置时的递增代数，防止跨异步探测期间把刚变更的组写回过时目标。 */
const resetGenerations = new Map<CursorDedicatedGroupName, number>()
/** 按组独立防重入集合：一组等待 3 秒复测时绝不阻塞另两组。 */
const activeGroupPolls = new Set<CursorDedicatedGroupName>()
let rebalancing = false
let rebalanceDirty = false

function pickHealthyInitialSeat(
  group: CursorDedicatedGroupName,
  all: readonly string[]
): string | undefined {
  const nowMs = Date.now()
  const evidence = getCursorEvidenceMap(nowMs)
  const occupied = new Set<string>()
  for (const [other, snap] of roundSnapshots) {
    if (other !== group && snap.fixed) {
      occupied.add(snap.fixed)
    }
  }
  const poolMembers = sortPoolMembersByEvidence(
    all.filter((node) => originalNodeNameOf(node) !== undefined),
    evidence,
    isUdpProxyNodeName
  )
  const isHealthy = (node: string): boolean => {
    const originalName = originalNodeNameOf(node)
    return (
      !isCursorNodeQuarantined(node, nowMs) &&
      !(originalName !== undefined && isFrequentDeadEvidence(evidence.get(originalName)))
    )
  }
  return (
    poolMembers.find((node) => isHealthy(node) && !occupied.has(node)) ??
    poolMembers.find((node) => isHealthy(node)) ??
    poolMembers.find((node) => !occupied.has(node)) ??
    poolMembers[0]
  )
}

function createGroupPin(group: CursorDedicatedGroupName): StablePoolPin {
  return createStablePoolPin({
    loadGroup: async () => {
      const detail = await mihomoGroupDetail(group)
      roundSnapshots.set(group, {
        group,
        fixed: detail.now ?? '',
        all: detail.all
      })
      return detail
    },
    select: async (poolNode) => {
      await mihomoChangeProxy(group, poolNode, { source: 'stable-pool-pin' })
      const current = roundSnapshots.get(group)
      if (current) {
        roundSnapshots.set(group, { ...current, fixed: poolNode })
      }
    },
    pickInitial: (all) => pickHealthyInitialSeat(group, all),
    onActiveNode: (poolNode) => {
      observeCursorActiveNode(group, poolNode)
    },
    log: (message) => appendAppLog(`[CursorStablePool]: [${group}] ${message}\n`)
  })
}

async function rebalanceSharedPinsOnce(): Promise<void> {
  const ordered = CURSOR_DEDICATED_GROUP_NAMES.flatMap((group) => {
    const snap = roundSnapshots.get(group)
    if (!snap) {
      return []
    }
    return [{ ...snap, sinceMs: getCursorActiveSinceMs(group, snap.fixed) }]
  })
  const nowMs = Date.now()
  const evidence = getCursorEvidenceMap(nowMs)
  const isAvoided = (node: string): boolean => {
    const originalName = originalNodeNameOf(node)
    return (
      isCursorNodeQuarantined(node, nowMs) ||
      (originalName !== undefined && isFrequentDeadEvidence(evidence.get(originalName)))
    )
  }
  if (ordered.length === 0 || !hasPotentialUnoccupiedTarget(ordered, isAvoided, isUdpPoolNode)) {
    return
  }
  const snapshotGens = new Map(
    ordered.map((item) => [item.group, resetGenerations.get(item.group) ?? 0])
  )
  const deadCandidates = new Set<string>()
  const liveCandidates = new Set<string>()

  // 仅对拟迁入的健康候选按需单点实测存活，确保 select 模式下零背景探针也能准确疏散劣化席位与散开碰撞
  if (!isSystemPowerReady()) {
    return
  }
  for (;;) {
    const moves = planCursorPoolPinDedup(
      ordered,
      (node) => !isAvoided(node) && !deadCandidates.has(node),
      evidence,
      { isAvoided, isUdp: isUdpPoolNode }
    )
    if (moves.length === 0) {
      return
    }
    let probedDead = false
    for (const move of moves) {
      if (liveCandidates.has(move.to)) {
        continue
      }
      const status = await probePoolNodeOnce(move.to)
      if (status === 'unavailable') {
        return
      }
      if (status === 'alive') {
        liveCandidates.add(move.to)
      } else {
        deadCandidates.add(move.to)
        probedDead = true
      }
    }
    if (probedDead) {
      continue
    }
    for (const move of moves) {
      if (
        activeGroupPolls.has(move.group) ||
        (resetGenerations.get(move.group) ?? 0) !== snapshotGens.get(move.group)
      ) {
        continue
      }
      try {
        const switched = await mihomoChangeProxy(move.group, move.to, {
          source: 'stable-pool-pin'
        })
        if (!switched) {
          continue
        }
        pins.get(move.group)?.adoptPin(move.to)
        const current = roundSnapshots.get(move.group)
        if (current) {
          roundSnapshots.set(move.group, { ...current, fixed: move.to })
        }
        observeCursorActiveNode(move.group, move.to, Date.now())
        const reasonText =
          move.reason === 'degraded'
            ? 'evacuate degraded node'
            : move.reason === 'prefer-tcp'
              ? 'prefer tcp over udp'
              : 'avoid shared node'
        await appendAppLog(
          `[CursorStablePool]: [${move.group}] rebalanced ${displayName(move.from)} -> ${displayName(move.to)} (${reasonText})\n`
        )
      } catch {
        // 控制器短暂失败时保留原状态，下轮继续协调
      }
    }
    return
  }
}

async function rebalanceSharedPins(): Promise<void> {
  if (rebalancing) {
    rebalanceDirty = true
    return
  }
  rebalancing = true
  try {
    for (;;) {
      rebalanceDirty = false
      await rebalanceSharedPinsOnce()
      if (!rebalanceDirty || !isSystemPowerReady()) {
        return
      }
    }
  } finally {
    rebalancing = false
    rebalanceDirty = false
  }
}

const pins = new Map<CursorDedicatedGroupName, StablePoolPin>(
  CURSOR_DEDICATED_GROUP_NAMES.map((group) => [group, createGroupPin(group)])
)

registerCursorHealthSwitchListener((group, toNode) => {
  pins.get(group)?.adoptPin(toNode)
  const current = roundSnapshots.get(group)
  if (current) {
    roundSnapshots.set(group, { ...current, fixed: toNode })
  }
})

registerCursorEvidenceRefreshListener?.(() => {
  if (isSystemPowerReady()) {
    void runAlign()
  }
})

registerUdpProxyNodeNamesListener?.(() => {
  if (isSystemPowerReady() && roundSnapshots.size > 0) {
    void rebalanceSharedPins()
  }
})

let timer: NodeJS.Timeout | undefined

async function pollGroupOnce(group: CursorDedicatedGroupName): Promise<void> {
  const pin = pins.get(group)
  if (!pin) {
    return
  }
  activeGroupPolls.add(group)
  try {
    await pin.pollOnce()
  } catch {
    // 偶发控制器读超时只丢弃过时写入，不清零连续存活计时
    pin.reset()
  } finally {
    activeGroupPolls.delete(group)
  }
}

async function runAlign(): Promise<void> {
  const idleGroups = CURSOR_DEDICATED_GROUP_NAMES.filter((group) => !activeGroupPolls.has(group))
  if (idleGroups.length === 0) {
    return
  }
  await Promise.all(idleGroups.map((group) => pollGroupOnce(group)))
  await rebalanceSharedPins()
}

/** 池组被主动重置：由 mihomoUnfixedProxy 在发请求之前调用，仅重置对应 Cursor 组，其它分组忽略。 */
export function notifyStablePoolUnfixed(group: string): void {
  const dedicatedGroup = group as CursorDedicatedGroupName
  const pin = pins.get(dedicatedGroup)
  if (pin) {
    resetGenerations.set(dedicatedGroup, (resetGenerations.get(dedicatedGroup) ?? 0) + 1)
    pin.reset()
    roundSnapshots.delete(dedicatedGroup)
    resetCursorHealthTracker(dedicatedGroup)
  }
}

/** 成员变化重载后立即对齐一次（清孤儿选路、同步连续时长与按需防撞散开），不等待下一个 60 秒探活节拍。永不抛出。 */
export function pollStablePoolPinNow(): Promise<void> {
  return runAlign()
}

/**
 * 幂等。启动后立即对齐一次三组选路状态，随后每 60 秒仅做本地对齐与跨组防撞散开（绝不凭纯探活切走或隔离在位节点）。
 */
export function startCursorStablePoolPin(): void {
  if (timer) {
    return
  }
  const warm = warmCursorEvidenceCache ? warmCursorEvidenceCache().catch(() => undefined) : Promise.resolve()
  void warm.then(() => runAlign())
  timer = setInterval(() => {
    if (isSystemPowerReady()) {
      void runAlign()
    }
  }, PIN_ALIGN_INTERVAL_MS)
  timer.unref()
}
