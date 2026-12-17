// [INPUT] cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池出口的粘性固定控制器) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolHealthRuntime::observeCursorActiveNode/quarantineCursorNode/resetCursorHealthTracker (POS: Cursor 稳定池实时数据面自愈与连续时长追踪) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名的唯一出处) ·
//         mihomoApi::mihomoGroupDetail/mihomoProxies/mihomoChangeProxy/mihomoUnfixedProxy/mihomoProxyDelay (POS: mihomo 控制器访问层) ·
//         proxyProbeHistoryCore::resolveProbeRecord (POS: 节点探测样本唯一取数口径) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] startCursorStablePoolPin · notifyStablePoolUnfixed · pollStablePoolPinNow
// [POS] Cursor 稳定池三组独立粘性固定的运行时接线：每 3 秒单次拉取 `/proxies` 快照，按组独立推进 `🎯 Cursor 主专用` / `🎯 Cursor Latest 专用` / `🎯 Cursor 3 专用` 的粘性固定控制器，
// 互不干扰；单组被主动取消固定时仅重置该组记忆。

import { appendAppLog } from '../utils/log'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_DELAY_TEST_URL,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'
import { createStablePoolPin, type StablePoolPin } from './cursorStablePoolPin'
import { POOL_HEALTH_CHECK } from './cursorStablePoolCore'
import {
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

/** 仅在本轮有组未钉住并进入 `isAlive()` 时按需拉取一次 `/proxies` 且同轮共享；稳态全员已钉住时 0 次拉取。 */
let roundProxiesPromise: Promise<ControllerProxies['proxies']> | undefined

function loadRoundProxies(): Promise<ControllerProxies['proxies']> {
  roundProxiesPromise ??= mihomoProxies().then((res) => res.proxies)
  return roundProxiesPromise
}

function createGroupPin(group: CursorDedicatedGroupName): StablePoolPin {
  return createStablePoolPin({
    loadGroup: () => mihomoGroupDetail(group),
    isAlive: async (poolNode) => {
      const proxies = await loadRoundProxies()
      const proxy = proxies[poolNode]
      if (!proxy) {
        return false
      }
      // 冷重载后内核在首次体检返回前默认把新节点标为 alive:true 且 history 为空；必须等有实测样本才认活
      const record = resolveProbeRecord(proxy, CURSOR_DELAY_TEST_URL)
      return record.alive === true && record.history.length > 0
    },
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
    },
    unpin: async () => {
      await mihomoUnfixedProxy(group)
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
  try {
    await Promise.all(
      [...pins.values()].map((pin) =>
        pin.pollOnce().catch(() => {
          // 偶发控制器读超时只丢该组 pin 轮询记忆，不清零连续存活计时；若后续真换了节点或用户主动解钉会再重置。
          pin.reset()
        })
      )
    )
  } finally {
    roundProxiesPromise = undefined
    polling = false
  }
}

/** 池组被主动取消固定：由 mihomoUnfixedProxy 在发请求之前调用，仅重置对应 Cursor 组，其它分组忽略。 */
export function notifyStablePoolUnfixed(group: string): void {
  const pin = pins.get(group as CursorDedicatedGroupName)
  if (pin) {
    pin.reset()
    resetCursorHealthTracker(group as CursorDedicatedGroupName)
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
