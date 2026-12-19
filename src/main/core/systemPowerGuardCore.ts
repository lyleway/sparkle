// [INPUT] 无本地依赖（纯电源/时钟/在线状态机核心，时钟与系统探针经 deps 注入）
// [OUTPUT] HEARTBEAT_INTERVAL_MS · CLOCK_GAP_THRESHOLD_MS · USER_WAKE_SETTLE_MS · DARK_WAKE_SETTLE_MS ·
//          ONLINE_STABILIZE_MS · ACTIVE_IDLE_THRESHOLD_SEC · SystemPowerPhase · SystemPowerSnapshot ·
//          SystemPowerGuardDeps · SystemPowerGuard · createSystemPowerGuard
// [POS] 主进程全局电源与网络就绪守卫的纯状态机（零 Electron / 定时器 / 磁盘依赖，可脱离内核单测）：
//       1) 双轨检测休眠与暗唤醒：同时消费 `powerMonitor` `suspend`/`resume` 与单调/墙钟跳变（`wallDelta >= 15s` 或 `monoDelta >= 15s`），
//          并在每次 `isReady()` / `getEpoch()` / `isEpochValid()` 惰性同步时钟跳变，消除唤醒瞬间定时器回调先于心跳触发的竞态；
//       2) 双档自适应醒后冷静窗：暗唤醒（锁屏或无键鼠操作 ≥ 30s）静默 60s（完整吸收 macOS 45s DarkWake），用户真唤醒静默 20s；
//          暗唤醒期间用户解锁/操作立刻切回 20s 档；离线时持续挂起直到恢复在线后再稳 8s；未休眠的切网（offline -> online）亦触发 8s 稳态窗；
//       3) 维护单调递增 `epoch`：休眠、唤醒、时钟跳变或断网重连均递进代数，使跨休眠在途探测自动作废，杜绝半恢复期误切与误记账。

export const HEARTBEAT_INTERVAL_MS = 5_000
export const CLOCK_GAP_THRESHOLD_MS = 15_000
export const USER_WAKE_SETTLE_MS = 20_000
export const DARK_WAKE_SETTLE_MS = 60_000
export const ONLINE_STABILIZE_MS = 8_000
export const ACTIVE_IDLE_THRESHOLD_SEC = 30

const DUPLICATE_WAKE_DEDUPE_MS = 2_000

export type SystemPowerPhase = 'active' | 'suspended' | 'settling'

export interface SystemPowerSnapshot {
  readonly phase: SystemPowerPhase
  readonly epoch: number
  readonly ready: boolean
  readonly darkWake: boolean
  readonly online: boolean
}

export interface SystemPowerGuardDeps {
  readonly nowWallMs: () => number
  readonly nowMonoMs: () => number
  readonly isOnline: () => boolean
  readonly getIdleTimeSec: () => number
  readonly onLog?: (message: string) => void
}

export interface SystemPowerGuard {
  /** 收到系统即将休眠事件。 */
  readonly onSuspend: () => void
  /** 收到系统从休眠恢复事件。 */
  readonly onResume: () => void
  /** 收到锁屏事件。 */
  readonly onLockScreen: () => void
  /** 收到解锁事件（若正处于暗唤醒冷静期，立即转为 20s 真唤醒档）。 */
  readonly onUnlockScreen: () => void
  /** 5s 周期心跳：推进基线时间戳并尽早捕获时钟跳变、离线/重连边沿与冷静期结束。 */
  readonly onHeartbeat: () => void
  /** O(1) 就绪查询（先惰性检测时钟跳变与在线状态，绝不因定时器顺序漏检休眠）。 */
  readonly isReady: () => boolean
  /** 读取当前单调代数（先惰性同步，确保跨休眠立刻递增）。 */
  readonly getEpoch: () => number
  /** 校验启动于 `startEpoch` 的在途探测是否仍有效（未经历休眠/断网且当前就绪）。 */
  readonly isEpochValid: (startEpoch: number) => boolean
  /** 调试与测试用当前状态快照。 */
  readonly snapshot: () => SystemPowerSnapshot
}

function safeBoolean(fn: () => boolean, fallback: boolean): boolean {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function safeNumber(fn: () => number, fallback: number): number {
  try {
    const value = fn()
    return Number.isFinite(value) && value >= 0 ? value : fallback
  } catch {
    return fallback
  }
}

export function createSystemPowerGuard(deps: SystemPowerGuardDeps): SystemPowerGuard {
  let phase: SystemPowerPhase = 'active'
  let epoch = 0
  let screenLocked = false
  let lastWallMs = deps.nowWallMs()
  let lastMonoMs = deps.nowMonoMs()
  let wasOnline = safeBoolean(deps.isOnline, true)

  let settleStartedMonoMs = 0
  let requiredSettleMs = 0
  let onlineSinceMonoMs: number | undefined
  let darkWakeMode = false
  let settleKind: 'none' | 'wake' | 'reconnect' = 'none'

  const emitLog = (message: string): void => {
    deps.onLog?.(message)
  }

  const isUserActiveNow = (): boolean => {
    if (screenLocked) {
      return false
    }
    return safeNumber(deps.getIdleTimeSec, 0) < ACTIVE_IDLE_THRESHOLD_SEC
  }

  const enterWakeSettling = (
    reason: 'resume' | 'clock-gap',
    wallMs: number,
    monoMs: number
  ): void => {
    const online = safeBoolean(deps.isOnline, true)
    wasOnline = online
    lastWallMs = wallMs
    lastMonoMs = monoMs

    if (
      reason === 'resume' &&
      phase === 'settling' &&
      settleKind === 'wake' &&
      monoMs - settleStartedMonoMs < DUPLICATE_WAKE_DEDUPE_MS
    ) {
      if (darkWakeMode && isUserActiveNow()) {
        darkWakeMode = false
        requiredSettleMs = USER_WAKE_SETTLE_MS
      }
      if (online && onlineSinceMonoMs === undefined) {
        onlineSinceMonoMs = monoMs
      } else if (!online) {
        onlineSinceMonoMs = undefined
      }
      return
    }

    phase = 'settling'
    settleKind = 'wake'
    epoch += 1
    settleStartedMonoMs = monoMs
    darkWakeMode = !isUserActiveNow()
    requiredSettleMs = darkWakeMode ? DARK_WAKE_SETTLE_MS : USER_WAKE_SETTLE_MS
    onlineSinceMonoMs = online ? monoMs : undefined
    emitLog(
      `wake detected reason=${reason} mode=${darkWakeMode ? 'dark-wake' : 'user-wake'} settle=${Math.round(requiredSettleMs / 1000)}s online=${online} (epoch=${epoch})`
    )
  }

  const enterReconnectSettling = (monoMs: number): void => {
    phase = 'settling'
    settleKind = 'reconnect'
    epoch += 1
    settleStartedMonoMs = monoMs
    darkWakeMode = false
    requiredSettleMs = ONLINE_STABILIZE_MS
    onlineSinceMonoMs = monoMs
    emitLog(
      `network reconnected, settling ${Math.round(ONLINE_STABILIZE_MS / 1000)}s (epoch=${epoch})`
    )
  }

  const sync = (): void => {
    const wallMs = deps.nowWallMs()
    const monoMs = deps.nowMonoMs()
    const wallDelta = wallMs - lastWallMs
    const monoDelta = monoMs - lastMonoMs
    const hasClockGap = wallDelta >= CLOCK_GAP_THRESHOLD_MS || monoDelta >= CLOCK_GAP_THRESHOLD_MS

    if (hasClockGap) {
      enterWakeSettling('clock-gap', wallMs, monoMs)
      return
    }

    // NTP 回调或时间倒退不误判为休眠，直接重置基线；休眠态保持等待 resume 或真实时间跳变。
    if (phase !== 'suspended') {
      lastWallMs = wallMs
      lastMonoMs = monoMs
    } else {
      return
    }

    const online = safeBoolean(deps.isOnline, true)

    if (phase === 'settling') {
      if (darkWakeMode && isUserActiveNow()) {
        darkWakeMode = false
        requiredSettleMs = USER_WAKE_SETTLE_MS
        const remainingSec = Math.max(
          0,
          Math.ceil((requiredSettleMs - (monoMs - settleStartedMonoMs)) / 1000)
        )
        emitLog(`dark-wake promoted to user-wake on user activity (remaining=${remainingSec}s)`)
      }

      if (!online) {
        onlineSinceMonoMs = undefined
        wasOnline = false
        return
      }

      if (onlineSinceMonoMs === undefined) {
        onlineSinceMonoMs = monoMs
      }
      wasOnline = true

      const wakeElapsed = monoMs - settleStartedMonoMs
      const onlineElapsed = monoMs - onlineSinceMonoMs
      if (wakeElapsed >= requiredSettleMs && onlineElapsed >= ONLINE_STABILIZE_MS) {
        phase = 'active'
        settleKind = 'none'
        darkWakeMode = false
        emitLog(`ready (epoch=${epoch})`)
      }
      return
    }

    // phase === 'active'
    if (!online) {
      if (wasOnline) {
        wasOnline = false
        epoch += 1
        emitLog(`network offline (epoch=${epoch})`)
      }
      return
    }

    if (!wasOnline) {
      wasOnline = true
      enterReconnectSettling(monoMs)
    }
  }

  return {
    onSuspend(): void {
      lastWallMs = deps.nowWallMs()
      lastMonoMs = deps.nowMonoMs()
      if (phase === 'suspended') {
        return
      }
      phase = 'suspended'
      settleKind = 'none'
      darkWakeMode = false
      onlineSinceMonoMs = undefined
      epoch += 1
      emitLog(`suspended (epoch=${epoch})`)
    },

    onResume(): void {
      enterWakeSettling('resume', deps.nowWallMs(), deps.nowMonoMs())
    },

    onLockScreen(): void {
      screenLocked = true
    },

    onUnlockScreen(): void {
      screenLocked = false
      sync()
    },

    onHeartbeat(): void {
      sync()
    },

    isReady(): boolean {
      sync()
      return phase === 'active' && wasOnline
    },

    getEpoch(): number {
      sync()
      return epoch
    },

    isEpochValid(startEpoch: number): boolean {
      sync()
      return phase === 'active' && wasOnline && epoch === startEpoch
    },

    snapshot(): SystemPowerSnapshot {
      sync()
      return {
        phase,
        epoch,
        ready: phase === 'active' && wasOnline,
        darkWake: darkWakeMode,
        online: wasOnline
      }
    }
  }
}
