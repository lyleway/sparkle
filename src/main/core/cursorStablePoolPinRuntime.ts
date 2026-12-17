// [INPUT] cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池出口的粘性固定控制器) ·
//         cursorStablePoolCollisionCore::hasPotentialUnoccupiedTarget/planCursorPoolPinDedup/GroupPinSnapshot (POS: 三组跨组防撞与碰撞自动散开纯逻辑) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/originalNodeNameOf (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolHealthRuntime::observeCursorActiveNode/getCursorActiveSinceMs/quarantineCursorNode/isCursorNodeQuarantined/resetCursorHealthTracker (POS: Cursor 稳定池实时数据面自愈与连续时长追踪) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名的唯一出处) ·
//         mihomoApi::mihomoGroupDetail/mihomoProxies/mihomoChangeProxy/mihomoUnfixedProxy/mihomoProxyDelay (POS: mihomo 控制器访问层) ·
//         proxyProbeHistoryCore::resolveProbeRecord (POS: 节点探测样本唯一取数口径) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] startCursorStablePoolPin · notifyStablePoolUnfixed · pollStablePoolPinNow
// [POS] Cursor 稳定池三组独立粘性固定与跨组防撞散开的运行时接线：每 3 秒并行读三组详情（稳态零拉取 `/proxies`），
//       按组推进 `🎯 Cursor 主专用` / `🎯 Cursor Latest 专用` / `🎯 Cursor 3 专用` 的粘性固定控制器，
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
  isCursorNodeQuarantined,
  observeCursorActiveNode,
  quarantineCursorNode,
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

const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

/** 仅在本轮有组未钉住进入 `isAlive()` 或需要冲突散开时按需拉取一次 `/proxies` 且同轮共享；稳态无冲突时 0 次拉取。 */
let roundProxiesPromise: Promise<ControllerProxies['proxies']> | undefined
/** 本轮三组已观测到的最新固定快照（零额外 `mihomoGroupDetail` 调用）。 */
const roundSnapshots = new Map<CursorDedicatedGroupName, GroupPinSnapshot>()
/** 每组主动取消固定时的递增代数，防止跨异步 `/proxies` 期间把用户刚解钉的组重新改钉。 */
const unfixGenerations = new Map<CursorDedicatedGroupName, number>()

function loadRoundProxies(): Promise<ControllerProxies['proxies']> {
  roundProxiesPromise ??= mihomoProxies().then((res) => res.proxies)
  return roundProxiesPromise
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
    isAlive: async (poolNode) => isProxyAliveWithHistory(await loadRoundProxies(), poolNode),
    probe: async (poolNode) => {
      try {
        const { delay } = await mihomoProxyDelay(poolNode, CURSOR_DELAY_TEST_URL, {
          timeoutMs: POOL_HEALTH_CHECK.timeout
        })
        return typeof delay === 'number' && delay > 0
      } catch {
        return false
      }
    },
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

async function rebalanceSharedPins(): Promise<void> {
  const ordered = CURSOR_DEDICATED_GROUP_NAMES.flatMap((group) => {
    const snap = roundSnapshots.get(group)
    if (!snap) {
      return []
    }
    return [{ ...snap, sinceMs: getCursorActiveSinceMs(group, snap.fixed) }]
  })
  const nowMs = Date.now()
  if (
    ordered.length < 2 ||
    !hasPotentialUnoccupiedTarget(ordered, (node) => isCursorNodeQuarantined(node, nowMs))
  ) {
    return
  }
  const snapshotGens = new Map(
    ordered.map((item) => [item.group, unfixGenerations.get(item.group) ?? 0])
  )
  const proxies = await loadRoundProxies().catch(() => undefined)
  if (!proxies) {
    return
  }
  const moves = planCursorPoolPinDedup(
    ordered,
    (node) => !isCursorNodeQuarantined(node, nowMs) && isProxyAliveWithHistory(proxies, node)
  )
  for (const move of moves) {
    if ((unfixGenerations.get(move.group) ?? 0) !== snapshotGens.get(move.group)) {
      continue
    }
    try {
      const switched = await mihomoChangeProxy(move.group, move.to, { source: 'stable-pool-pin' })
      if (!switched) {
        continue
      }
      pins.get(move.group)?.adoptPin(move.to)
      observeCursorActiveNode(move.group, move.to, Date.now())
      await appendAppLog(
        `[CursorStablePool]: [${move.group}] rebalanced ${displayName(move.from)} -> ${displayName(move.to)} (avoid shared node)\n`
      )
    } catch {
      // 控制器短暂失败时保留原状态，下轮继续协调
    }
  }
}

const pins = new Map<CursorDedicatedGroupName, StablePoolPin>(
  CURSOR_DEDICATED_GROUP_NAMES.map((group) => [group, createGroupPin(group)])
)

let timer: NodeJS.Timeout | undefined
let polling = false

async function runPoll(): Promise<void> {
  if (polling) {
    return
  }
  polling = true
  roundSnapshots.clear()
  try {
    await Promise.all(
      [...pins.values()].map((pin) =>
        pin.pollOnce().catch(() => {
          // 偶发控制器读超时只丢该组 pin 轮询记忆，不清零连续存活计时；若后续真换了节点或用户主动解钉会再重置。
          pin.reset()
        })
      )
    )
    await rebalanceSharedPins()
  } finally {
    roundSnapshots.clear()
    roundProxiesPromise = undefined
    polling = false
  }
}

/** 池组被主动取消固定：由 mihomoUnfixedProxy 在发请求之前调用，仅重置对应 Cursor 组，其它分组忽略。 */
export function notifyStablePoolUnfixed(group: string): void {
  const dedicatedGroup = group as CursorDedicatedGroupName
  const pin = pins.get(dedicatedGroup)
  if (pin) {
    unfixGenerations.set(dedicatedGroup, (unfixGenerations.get(dedicatedGroup) ?? 0) + 1)
    pin.reset()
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
