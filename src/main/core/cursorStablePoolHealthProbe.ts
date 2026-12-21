// [INPUT] cursorProxyGroup::CURSOR_DELAY_TEST_URL (POS: Sparkle Cursor 探测目标地址) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK (POS: Cursor 稳定池探活超时常量) ·
//         cursorStablePoolProbe::classifyCursorProbeError (POS: 探测失败与本地设施不可用分类) ·
//         mihomoApi::mihomoProxyDelay (POS: mihomo 控制器单点延迟探测) ·
//         systemPowerGuard::getSystemPowerEpoch/isPowerEpochStillValid (POS: 全局电源与网络就绪守卫)
// [OUTPUT] LOST_PIN_REPROBE_DELAY_MS · PoolNodeProbeStatus · sleepUnref · probePoolNodeOnce · probePoolNodeTwoRounds
// [POS] Cursor 稳定池单点与两轮独立复测探测原语（无全局状态、零写盘）：
//       区分节点存活、节点实测失败与本地探测设施不可用（并发槽超时 / 控制器断连 / 鉴权或资源缺失 / 电源代数变化），
//       供 `cursorStablePoolHealthRuntime` 复用并保持运行期主模块精简可读。

import { CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { POOL_HEALTH_CHECK } from './cursorStablePoolCore'
import { classifyCursorProbeError } from './cursorStablePoolProbe'
import { mihomoProxyDelay } from './mihomoApi'
import { getSystemPowerEpoch, isPowerEpochStillValid } from './systemPowerGuard'

/** 独立复测首次失败后间隔 3 秒补测 1 次：过滤 2–3 秒瞬抖误切，仅持续断流（≥ 8–13 秒）双挂才切换。 */
export const LOST_PIN_REPROBE_DELAY_MS = 3000

/** 单点探活三态：区分节点存活、节点实测失败与本地探测设施不可用，杜绝设施异常误判在位节点死亡。 */
export type PoolNodeProbeStatus = 'alive' | 'failed' | 'unavailable'

export interface TwoRoundProbeOptions {
  readonly shouldContinue?: () => boolean
  readonly onConfirmedFailure?: (poolNode: string, nowMs: number) => void
}

export async function sleepUnref(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const handle = setTimeout(resolve, ms)
    handle.unref()
  })
}

export async function probePoolNodeOnce(poolNode: string): Promise<PoolNodeProbeStatus> {
  const startEpoch = getSystemPowerEpoch()
  if (!isPowerEpochStillValid(startEpoch)) {
    return 'unavailable'
  }
  try {
    const { delay } = await mihomoProxyDelay(poolNode, CURSOR_DELAY_TEST_URL, {
      timeoutMs: POOL_HEALTH_CHECK.timeout
    })
    if (!isPowerEpochStillValid(startEpoch)) {
      return 'unavailable'
    }
    return typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? 'alive' : 'failed'
  } catch (error) {
    if (!isPowerEpochStillValid(startEpoch)) {
      return 'unavailable'
    }
    return classifyCursorProbeError(error) === 'unavailable' ? 'unavailable' : 'failed'
  }
}

export async function probePoolNodeTwoRounds(
  poolNode: string,
  options?: TwoRoundProbeOptions
): Promise<PoolNodeProbeStatus> {
  const startEpoch = getSystemPowerEpoch()
  const stillValid = (): boolean =>
    isPowerEpochStillValid(startEpoch) && (!options?.shouldContinue || options.shouldContinue())
  if (!stillValid()) {
    return 'unavailable'
  }
  const first = await probePoolNodeOnce(poolNode)
  if (first !== 'failed') {
    return first
  }
  if (!stillValid()) {
    return 'unavailable'
  }
  await sleepUnref(LOST_PIN_REPROBE_DELAY_MS)
  if (!stillValid()) {
    return 'unavailable'
  }
  const second = await probePoolNodeOnce(poolNode)
  if (!stillValid()) {
    return 'unavailable'
  }
  if (second === 'failed') {
    options?.onConfirmedFailure?.(poolNode, Date.now())
  }
  return second
}
