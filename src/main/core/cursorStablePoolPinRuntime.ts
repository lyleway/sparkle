// [INPUT] cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池 `select` 单控制面在位守卫控制器) ·
//         cursorStablePoolCollisionCore::hasPotentialUnoccupiedTarget/planCursorPoolPinDedup/GroupPinSnapshot (POS: 三组跨组防撞与碰撞自动散开纯逻辑) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/originalNodeNameOf (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolHealthRuntime::LOST_PIN_REPROBE_DELAY_MS/observeCursorActiveNode/getCursorActiveSinceMs/isCursorNodeQuarantined/getCursorEvidenceMap/registerCursorHealthSwitchListener/resetCursorHealthTracker/probePoolNodeOnce/probePoolNodeTwoRounds/failoverCursorGroup (POS: Cursor 稳定池统一故障切换执行器与连续时长追踪) ·
//         cursorStablePoolHealthCore::sortPoolMembersByEvidence (POS: 池成员按稳定度证据重排纯逻辑) ·
//         cursorStablePoolRetireCore::isFrequentDeadEvidence (POS: 确凿劣化判定单一事实源) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Sparkle 分组命名的唯一出处) ·
//         mihomoApi::mihomoGroupDetail/mihomoChangeProxy (POS: mihomo 控制器访问层) ·
//         systemPowerGuard::isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] LOST_PIN_REPROBE_DELAY_MS · ACTIVE_PROBE_INTERVAL_MS · startCursorStablePoolPin · notifyStablePoolUnfixed · pollStablePoolPinNow
// [POS] Cursor 稳定池三组 `select` 单控制面在位守卫与跨组防撞散开的运行时接线：
//       1) 启动与成员重载后立即无探测对齐三组选路（清孤儿选路、同步连续在位时长、按需散开碰撞）；
//       2) 每 60 秒按组独立防重入并行对当前 3 个在位池节点执行 1 次轻量单点探活（失败隔 3 秒补测 1 次，双挂经 `failoverCursorGroup` 切至健康空闲席；稳态 0 次全量 `/proxies` 拉取）；
//       3) 出现多组共选同一池节点时，仅对拟迁入的健康空闲备选做按需单点实测确认存活后，通过不关连接的 `stable-pool-pin` 平滑散开。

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
  failoverCursorGroup,
  getCursorActiveSinceMs,
  getCursorEvidenceMap,
  isCursorNodeQuarantined,
  LOST_PIN_REPROBE_DELAY_MS,
  observeCursorActiveNode,
  probePoolNodeOnce,
  probePoolNodeTwoRounds,
  registerCursorHealthSwitchListener,
  resetCursorHealthTracker
} from './cursorStablePoolHealthRuntime'
import { createStablePoolPin, type StablePoolPin } from './cursorStablePoolPin'
import { isFrequentDeadEvidence } from './cursorStablePoolRetireCore'
import { mihomoChangeProxy, mihomoGroupDetail } from './mihomoApi'
import { isSystemPowerReady } from './systemPowerGuard'

export { LOST_PIN_REPROBE_DELAY_MS }

/** 慢路径在位探活周期（60 秒）：每分钟仅探当前 3 个在位节点，零内核并发轰炸。 */
export const ACTIVE_PROBE_INTERVAL_MS = POOL_HEALTH_CHECK.interval * 1000

const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

/** 各组最近一次观测到的 `select` 快照，支持一组在复测等待期间其余两组继续独立检查与防撞散开。 */
const roundSnapshots = new Map<CursorDedicatedGroupName, GroupPinSnapshot>()
/** 每组主动重置时的递增代数，防止跨异步探测期间把刚变更的组写回过时目标。 */
const resetGenerations = new Map<CursorDedicatedGroupName, number>()
/** 按组独立防重入集合：一组等待 3 秒复测时绝不阻塞另两组。 */
const activeGroupPolls = new Set<CursorDedicatedGroupName>()
let rebalancing = false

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
    evidence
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
    probe: async (poolNode) => {
      const startGen = resetGenerations.get(group) ?? 0
      return (
        (await probePoolNodeTwoRounds(
          poolNode,
          () => (resetGenerations.get(group) ?? 0) === startGen
        )) !== 'failed'
      )
    },
    select: async (poolNode) => {
      await mihomoChangeProxy(group, poolNode, { source: 'stable-pool-pin' })
      const current = roundSnapshots.get(group)
      if (current) {
        roundSnapshots.set(group, { ...current, fixed: poolNode })
      }
    },
    failover: (failedNode) => failoverCursorGroup(group, failedNode, { kind: 'confirmed-dead' }),
    pickInitial: (all) => pickHealthyInitialSeat(group, all),
    onActiveNode: (poolNode) => {
      observeCursorActiveNode(group, poolNode)
    },
    log: (message) => appendAppLog(`[CursorStablePool]: [${group}] ${message}\n`)
  })
}

async function rebalanceSharedPins(): Promise<void> {
  if (rebalancing) {
    return
  }
  rebalancing = true
  try {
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
    if (ordered.length < 2 || !hasPotentialUnoccupiedTarget(ordered, isAvoided)) {
      return
    }
    const snapshotGens = new Map(
      ordered.map((item) => [item.group, resetGenerations.get(item.group) ?? 0])
    )
    const deadCandidates = new Set<string>()
    const liveCandidates = new Set<string>()

    // 仅对拟迁入的空闲候选按需单点实测存活，确保 select 模式下零背景探针也能准确散开且不切向死节点
    for (;;) {
      const moves = planCursorPoolPinDedup(
        ordered,
        (node) => !isAvoided(node) && !deadCandidates.has(node),
        evidence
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
          await appendAppLog(
            `[CursorStablePool]: [${move.group}] rebalanced ${displayName(move.from)} -> ${displayName(move.to)} (avoid shared node)\n`
          )
        } catch {
          // 控制器短暂失败时保留原状态，下轮继续协调
        }
      }
      return
    }
  } finally {
    rebalancing = false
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

let timer: NodeJS.Timeout | undefined

async function pollGroupOnce(group: CursorDedicatedGroupName, probeActive: boolean): Promise<void> {
  if (probeActive && !isSystemPowerReady()) {
    return
  }
  const pin = pins.get(group)
  if (!pin || activeGroupPolls.has(group)) {
    return
  }
  activeGroupPolls.add(group)
  try {
    await pin.pollOnce({ probeActive })
  } catch {
    // 偶发控制器读超时只丢弃过时写入，不清零连续存活计时
    pin.reset()
  } finally {
    activeGroupPolls.delete(group)
  }
}

async function runPoll(probeActive: boolean): Promise<void> {
  if (probeActive && !isSystemPowerReady()) {
    return
  }
  const idleGroups = CURSOR_DEDICATED_GROUP_NAMES.filter((group) => !activeGroupPolls.has(group))
  if (idleGroups.length === 0) {
    return
  }
  await Promise.all(idleGroups.map((group) => pollGroupOnce(group, probeActive)))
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
  return runPoll(false)
}

/**
 * 幂等。启动后立即无探测对齐一次三组状态，随后每 60 秒对当前 3 个在位池节点执行单点双次确认探活。
 */
export function startCursorStablePoolPin(): void {
  if (timer) {
    return
  }
  void runPoll(false)
  timer = setInterval(() => {
    void runPoll(true)
  }, ACTIVE_PROBE_INTERVAL_MS)
  timer.unref()
}
