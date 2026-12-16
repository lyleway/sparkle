// [INPUT] cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池出口的粘性固定控制器) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolHealthRuntime::observeCursorActiveNode/quarantineCursorNode/resetCursorHealthTracker (POS: Cursor 稳定池实时数据面自愈与连续时长追踪) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名的唯一出处) ·
//         mihomoApi::mihomoGroupDetail/mihomoProxies/mihomoChangeProxy/mihomoUnfixedProxy/mihomoProxyDelay (POS: mihomo 控制器访问层) ·
//         proxyProbeHistoryCore::resolveProbeRecord (POS: 节点探测样本唯一取数口径) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] startCursorStablePoolPin · notifyStablePoolUnfixed · pollStablePoolPinNow
// [POS] Cursor 稳定池粘性固定的运行时接线：3 秒一轮把控制器接到 mihomo，并在池组被主动取消固定时通知控制器忘掉记忆，
// 以及在池成员变更重载后提供立即轮询入口，毫秒级清理可能从缓存恢复出的孤儿固定。
// 钉住期间成员死亡后，内核自己清固定并改走下一个存活成员；轮询间隔决定新出口被钉住前，原节点恢复就把它回切的窗口，
// 回环调用开销可以忽略，所以取与 `自动选择` 相同的 3 秒。

import { appendAppLog } from '../utils/log'
import { CURSOR_DEDICATED_GROUP_NAME, CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { createStablePoolPin } from './cursorStablePoolPin'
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

const pin = createStablePoolPin({
  loadGroup: () => mihomoGroupDetail(CURSOR_DEDICATED_GROUP_NAME),
  isAlive: async (poolNode) => {
    const proxy = (await mihomoProxies()).proxies[poolNode]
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
    await mihomoChangeProxy(CURSOR_DEDICATED_GROUP_NAME, poolNode, { source: 'stable-pool-pin' })
  },
  unpin: async () => {
    await mihomoUnfixedProxy(CURSOR_DEDICATED_GROUP_NAME)
  },
  quarantine: (poolNode) => {
    quarantineCursorNode(poolNode)
  },
  onActiveNode: (poolNode) => {
    observeCursorActiveNode(poolNode)
  },
  now: Date.now,
  log: (message) => appendAppLog(`[CursorStablePool]: ${message}\n`)
})

let timer: NodeJS.Timeout | undefined
let polling = false

function runPoll(): Promise<void> {
  if (polling) {
    return Promise.resolve()
  }
  polling = true
  return pin
    .pollOnce()
    .catch(() => {
      // 偶发控制器读超时只丢 pin 轮询记忆，不清零连续存活计时；若后续真换了节点或用户主动解钉会再重置。
      pin.reset()
    })
    .finally(() => {
      polling = false
    })
}

/** 池组被主动取消固定：由 mihomoUnfixedProxy 在发请求之前调用，其它分组忽略。 */
export function notifyStablePoolUnfixed(group: string): void {
  if (group === CURSOR_DEDICATED_GROUP_NAME) {
    pin.reset()
    resetCursorHealthTracker()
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
