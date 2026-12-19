// [INPUT] systemPowerGuardCore::createSystemPowerGuard/HEARTBEAT_INTERVAL_MS/SystemPowerGuard (POS: 电源与网络就绪守卫纯状态机)
// [OUTPUT] SystemPowerMonitorLike · SystemNetLike · SystemPowerEnvironment · startSystemPowerGuard ·
//          stopSystemPowerGuard · isSystemPowerReady · getSystemPowerEpoch · isPowerEpochStillValid ·
//          setSystemPowerGuardForTests · resetSystemPowerGuardForTests
// [POS] 主进程全局电源与网络就绪守卫的单例运行时接线（零 Electron / 磁盘顶层依赖，脱离 Electron 的 Node 单测默认就绪零耦合）：
//       在 `src/main/index.ts` `app.whenReady()` 后注入 `powerMonitor`、`net` 与日志回调启动唯一 5s `.unref()` 心跳；
//       向所有后台探测与故障自愈模块提供 O(1) 就绪门禁与单调代数 `epoch` 校验。

import { performance } from 'node:perf_hooks'
import {
  createSystemPowerGuard,
  HEARTBEAT_INTERVAL_MS,
  type SystemPowerGuard
} from './systemPowerGuardCore'

export type SystemPowerMonitorEvent = 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'

export interface SystemPowerMonitorLike {
  on(event: 'suspend', listener: () => void): unknown
  on(event: 'resume', listener: () => void): unknown
  on(event: 'lock-screen', listener: () => void): unknown
  on(event: 'unlock-screen', listener: () => void): unknown
  off?(event: 'suspend', listener: () => void): unknown
  off?(event: 'resume', listener: () => void): unknown
  off?(event: 'lock-screen', listener: () => void): unknown
  off?(event: 'unlock-screen', listener: () => void): unknown
  removeListener?(event: 'suspend', listener: () => void): unknown
  removeListener?(event: 'resume', listener: () => void): unknown
  removeListener?(event: 'lock-screen', listener: () => void): unknown
  removeListener?(event: 'unlock-screen', listener: () => void): unknown
  getSystemIdleTime: () => number
}

export interface SystemNetLike {
  isOnline: () => boolean
}

export interface SystemPowerEnvironment {
  readonly powerMonitor?: SystemPowerMonitorLike
  readonly net?: SystemNetLike
  readonly onLog?: (message: string) => void
}

let activeGuard: SystemPowerGuard | undefined
let heartbeatTimer: NodeJS.Timeout | undefined
let detachListeners: (() => void) | undefined

/** 幂等：在 Electron `app.whenReady()` 之后启动唯一全局电源与网络就绪守卫。 */
export function startSystemPowerGuard(env: SystemPowerEnvironment): void {
  if (activeGuard) {
    return
  }

  const guard = createSystemPowerGuard({
    nowWallMs: () => Date.now(),
    nowMonoMs: () => performance.now(),
    isOnline: () => (env.net ? env.net.isOnline() : true),
    getIdleTimeSec: () => (env.powerMonitor ? env.powerMonitor.getSystemIdleTime() : 0),
    onLog: env.onLog
  })
  activeGuard = guard

  const monitor = env.powerMonitor
  if (monitor) {
    const onSuspend = (): void => guard.onSuspend()
    const onResume = (): void => guard.onResume()
    const onLock = (): void => guard.onLockScreen()
    const onUnlock = (): void => guard.onUnlockScreen()
    monitor.on('suspend', onSuspend)
    monitor.on('resume', onResume)
    monitor.on('lock-screen', onLock)
    monitor.on('unlock-screen', onUnlock)
    detachListeners = () => {
      if (monitor.off) {
        monitor.off('suspend', onSuspend)
        monitor.off('resume', onResume)
        monitor.off('lock-screen', onLock)
        monitor.off('unlock-screen', onUnlock)
      } else {
        monitor.removeListener?.('suspend', onSuspend)
        monitor.removeListener?.('resume', onResume)
        monitor.removeListener?.('lock-screen', onLock)
        monitor.removeListener?.('unlock-screen', onUnlock)
      }
    }
  }

  heartbeatTimer = setInterval(() => {
    guard.onHeartbeat()
  }, HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref()
}

export function stopSystemPowerGuard(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
  }
  detachListeners?.()
  detachListeners = undefined
  activeGuard = undefined
}

/** O(1) 检查：未启动守卫（如脱离 Electron 的单测与 CLI）时默认就绪。 */
export function isSystemPowerReady(): boolean {
  return activeGuard ? activeGuard.isReady() : true
}

/** 读取全局电源/网络代数：任何休眠、暗唤醒或断网重连都会单调递增。 */
export function getSystemPowerEpoch(): number {
  return activeGuard ? activeGuard.getEpoch() : 0
}

/** 校验开始于 `startEpoch` 的在途探测是否仍有效（未跨休眠/断网且当前就绪）。 */
export function isPowerEpochStillValid(startEpoch: number): boolean {
  return activeGuard ? activeGuard.isEpochValid(startEpoch) : true
}

/** 仅供单测注入可控守卫实例。 */
export function setSystemPowerGuardForTests(guard: SystemPowerGuard | undefined): void {
  stopSystemPowerGuard()
  activeGuard = guard
}

/** 仅供单测清理全局守卫状态。 */
export function resetSystemPowerGuardForTests(): void {
  stopSystemPowerGuard()
}
