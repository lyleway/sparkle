// [INPUT] cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池出口的粘性固定控制器) ·
//         cursorStablePoolCollisionCore::hasPotentialUnoccupiedTarget/planCursorPoolPinDedup/GroupPinSnapshot (POS: 三组跨组防撞与碰撞自动散开纯逻辑) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/originalNodeNameOf (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolHealthRuntime::observeCursorActiveNode/getCursorActiveSinceMs/quarantineCursorNode/isCursorNodeQuarantined/isCursorNodeEvidenceDegraded/registerCursorHealthSwitchListener/resetCursorHealthTracker (POS: Cursor 稳定池实时数据面自愈与连续时长追踪) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名的唯一出处) ·
//         mihomoApi::mihomoGroupDetail/mihomoProxies/mihomoChangeProxy/mihomoUnfixedProxy/mihomoProxyDelay (POS: mihomo 控制器访问层) ·
//         proxyProbeHistoryCore::resolveProbeRecord (POS: 节点探测样本唯一取数口径) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] LOST_PIN_REPROBE_DELAY_MS · startCursorStablePoolPin · notifyStablePoolUnfixed · pollStablePoolPinNow
// [POS] Cursor 稳定池三组独立粘性固定与跨组防撞散开的运行时接线：每 3 秒按组独立防重入并行读三组详情（稳态零拉取 `/proxies`），
//       按组推进 `🎯 Cursor 主专用` / `🎯 Cursor Latest 专用` / `🎯 Cursor 3 专用` 的粘性固定控制器（丢钉复测第 1 次失败后隔 3 秒补测 1 次防短抖误杀，期间 fallback 已由热备承接且不阻塞另外两组轮询），
//       并在出现多组共钉同一节点且池内有存活未隔离空闲席位时，通过不关连接的 `stable-pool-pin` 平滑改钉散开。

import { appendAppLog } from '../utils/log'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_DELAY_TEST_URL,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'
import {
  hasPotentialUnoccupiedTarget,
  planCursorPoolPinDedup,
  type GroupPinSnapshot
} from './cursorStablePoolCollisionCore'
import { createStablePoolPin, type StablePoolPin } from './cursorStablePoolPin'
import { originalNodeNameOf, POOL_HEALTH_CHECK } from './cursorStablePoolCore'
import {
  getCursorActiveSinceMs,
  isCursorNodeEvidenceDegraded,
  isCursorNodeQuarantined,
  observeCursorActiveNode,
  quarantineCursorNode,
  registerCursorHealthSwitchListener,
  resetCursorHealthTracker
} from './cursorStablePoolHealthRuntime'
import {
  mihomoChangeProxy,
  mihomoGroupDetail,
  mihomoProxies,
  mihomoProxyDelay,
  mihomoUnfixedProxy
} from './mihomoApi'
import { resolveProbeRecord } from './proxyProbeHistoryCore'

const POLL_INTERVAL_MS = 3000
/** 丢钉独立复测首次失败后间隔 3 秒补测 1 次：过滤 6–10 秒中转瞬抖误杀，等待期间 mihomo fallback 已切热备承接新连接。 */
export const LOST_PIN_REPROBE_DELAY_MS = 3000

const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

/** 按轮次共享 `/proxies` 拉取，避免三组同轮并发重复拉取且绝不跨轮复用过期快照；稳态无冲突时 0 次拉取。 */
let currentRoundId = 0
let roundProxiesCache:
  | { roundId: number; promise: Promise<ControllerProxies['proxies']> }
  | undefined
/** 各组最近一次观测到的固定快照（不跨组清空，支持一组复测等待期间其余两组继续独立轮询与防撞散开）。 */
const roundSnapshots = new Map<CursorDedicatedGroupName, GroupPinSnapshot>()
/** 每组主动取消固定时的递增代数，防止跨异步探测/拉取期间把用户刚解钉的组重新改钉或继续无谓补测。 */
const unfixGenerations = new Map<CursorDedicatedGroupName, number>()
/** 按组独立防重入集合：一组在等待 3 秒复测时，绝不阻塞另外两组的 3 秒轮询与防撞散开。 */
const activeGroupPolls = new Set<CursorDedicatedGroupName>()
let rebalancing = false

function loadRoundProxies(roundId: number): Promise<ControllerProxies['proxies']> {
  if (!roundProxiesCache || roundProxiesCache.roundId !== roundId) {
    roundProxiesCache = {
      roundId,
      promise: mihomoProxies().then((res) => res.proxies)
    }
  }
  return roundProxiesCache.promise
}

function isProxyAliveWithHistory(proxies: ControllerProxies['proxies'], poolNode: string): boolean {
  const proxy = proxies[poolNode]
  if (!proxy) {
    return false
  }
  // 冷重载后内核在首次体检返回前默认把新节点标为 alive:true 且 history 为空；必须等有实测样本才认活
  const record = resolveProbeRecord(proxy, CURSOR_DELAY_TEST_URL)
  return record.alive === true && record.history.length > 0
}

async function probeOnce(poolNode: string): Promise<boolean> {
  try {
    const { delay } = await mihomoProxyDelay(poolNode, CURSOR_DELAY_TEST_URL, {
      timeoutMs: POOL_HEALTH_CHECK.timeout
    })
    return typeof delay === 'number' && delay > 0
  } catch {
    return false
  }
}

async function sleepUnref(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const handle = setTimeout(resolve, ms)
    handle.unref()
  })
}

async function probeLostPin(group: CursorDedicatedGroupName, poolNode: string): Promise<boolean> {
  const startGen = unfixGenerations.get(group) ?? 0
  if (await probeOnce(poolNode)) {
    return true
  }
  if ((unfixGenerations.get(group) ?? 0) !== startGen) {
    return false
  }
  await sleepUnref(LOST_PIN_REPROBE_DELAY_MS)
  if ((unfixGenerations.get(group) ?? 0) !== startGen) {
    return false
  }
  return probeOnce(poolNode)
}

/** 每组正在执行的轮次编号，供同轮并发的 `isAlive()` 共享单次 `/proxies` 请求。 */
const groupRoundIds = new Map<CursorDedicatedGroupName, number>()

function createGroupPin(group: CursorDedicatedGroupName): StablePoolPin {
  return createStablePoolPin({
    loadGroup: async () => {
      const detail = await mihomoGroupDetail(group)
      roundSnapshots.set(group, {
        group,
        fixed: detail.fixed ?? '',
        all: detail.all
      })
      return detail
    },
    isAlive: async (poolNode) =>
      isProxyAliveWithHistory(
        await loadRoundProxies(groupRoundIds.get(group) ?? currentRoundId),
        poolNode
      ),
    probe: (poolNode) => probeLostPin(group, poolNode),
    pin: async (poolNode) => {
      await mihomoChangeProxy(group, poolNode, { source: 'stable-pool-pin' })
      const current = roundSnapshots.get(group)
      if (current) {
        roundSnapshots.set(group, { ...current, fixed: poolNode })
      }
    },
    unpin: async () => {
      await mihomoUnfixedProxy(group)
      const current = roundSnapshots.get(group)
      if (current) {
        roundSnapshots.set(group, { ...current, fixed: '' })
      }
    },
    quarantine: (poolNode) => {
      quarantineCursorNode(group, poolNode)
    },
    onActiveNode: (poolNode) => {
      observeCursorActiveNode(group, poolNode)
    },
    now: Date.now,
    log: (message) => appendAppLog(`[CursorStablePool]: [${group}] ${message}\n`)
  })
}

async function rebalanceSharedPins(roundId: number): Promise<void> {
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
    const isAvoided = (node: string): boolean =>
      isCursorNodeQuarantined(node, nowMs) || isCursorNodeEvidenceDegraded(node, nowMs)
    if (ordered.length < 2 || !hasPotentialUnoccupiedTarget(ordered, isAvoided)) {
      return
    }
    const snapshotGens = new Map(
      ordered.map((item) => [item.group, unfixGenerations.get(item.group) ?? 0])
    )
    const proxies = await loadRoundProxies(roundId).catch(() => undefined)
    if (!proxies) {
      return
    }
    const moves = planCursorPoolPinDedup(
      ordered,
      (node) => !isAvoided(node) && isProxyAliveWithHistory(proxies, node)
    )
    for (const move of moves) {
      if (
        activeGroupPolls.has(move.group) ||
        (unfixGenerations.get(move.group) ?? 0) !== snapshotGens.get(move.group)
      ) {
        continue
      }
      try {
        const switched = await mihomoChangeProxy(move.group, move.to, { source: 'stable-pool-pin' })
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

async function pollGroupOnce(group: CursorDedicatedGroupName, roundId: number): Promise<void> {
  const pin = pins.get(group)
  if (!pin || activeGroupPolls.has(group)) {
    return
  }
  activeGroupPolls.add(group)
  groupRoundIds.set(group, roundId)
  try {
    await pin.pollOnce()
  } catch {
    // 偶发控制器读超时只丢该组 pin 轮询记忆，不清零连续存活计时；若后续真换了节点或用户主动解钉会再重置。
    pin.reset()
  } finally {
    activeGroupPolls.delete(group)
  }
}

async function runPoll(): Promise<void> {
  const idleGroups = CURSOR_DEDICATED_GROUP_NAMES.filter((group) => !activeGroupPolls.has(group))
  if (idleGroups.length === 0) {
    return
  }
  currentRoundId += 1
  const roundId = currentRoundId
  try {
    await Promise.all(idleGroups.map((group) => pollGroupOnce(group, roundId)))
    await rebalanceSharedPins(roundId)
  } finally {
    if (roundProxiesCache?.roundId === roundId && activeGroupPolls.size === 0 && !rebalancing) {
      roundProxiesCache = undefined
    }
  }
}

/** 池组被主动取消固定：由 mihomoUnfixedProxy 在发请求之前调用，仅重置对应 Cursor 组，其它分组忽略。 */
export function notifyStablePoolUnfixed(group: string): void {
  const dedicatedGroup = group as CursorDedicatedGroupName
  const pin = pins.get(dedicatedGroup)
  if (pin) {
    unfixGenerations.set(dedicatedGroup, (unfixGenerations.get(dedicatedGroup) ?? 0) + 1)
    pin.reset()
    roundSnapshots.delete(dedicatedGroup)
    resetCursorHealthTracker(dedicatedGroup)
  }
}

/** 成员变化重载后立即检查一次（例如清理 cache.db 恢复出的孤儿固定），不等待下一个 3 秒节拍。永不抛出。 */
export function pollStablePoolPinNow(): Promise<void> {
  return runPoll()
}

/**
 * 幂等。内核不可达或池组还不存在（稳定池尚未建成）时本轮抛错，丢记忆后下一轮重新观察，不记日志。
 */
export function startCursorStablePoolPin(): void {
  if (timer) {
    return
  }
  timer = setInterval(() => {
    void runPoll()
  }, POLL_INTERVAL_MS)
  timer.unref()
}
