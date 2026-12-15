// [INPUT] macOS `route -n get` 输出文本 · TUN 配置片段 · 内核 warning 日志行 · 守卫状态、时钟与恢复动作依赖注入
// [OUTPUT] TUN_ROUTE_PROBE_TARGET · TUN_ROUTE_POLL_INTERVAL_MS · TUN_ROUTE_CONFIRM_DELAY_MS ·
//          TUN_ROUTE_INTERFACE_CHANGE_DEBOUNCE_MS · TUN_ROUTE_REBUILD_COOLDOWN_MS ·
//          TUN_ROUTE_MAX_CONSECUTIVE_FAILURES · TUN_ROUTE_FAILURE_BACKOFF_MS ·
//          TunRouteMonitorConfig · TunRouteGuardState · TunRouteProbeAction · TunRouteProbeDecision ·
//          TunRouteGuardDeps · TunRouteGuard ·
//          createTunRouteGuardState · isTunInterfaceChangeLog · parseMacOsRouteInterface ·
//          isUtunInterface · shouldMonitorTunRoutes · evaluateTunRouteProbe · recordTunRebuildOutcome ·
//          createTunRouteGuard
// [POS] macOS 运行期 TUN 路由自愈守卫的纯逻辑与可注入编排层（无 Electron / 子进程 IO）：
//       当 `configd` 崩溃重启或网络栈重置冲空 `utun*` 的 IPv4 auto-route 路由时，经 30s 定时与 `[TUN] default interface changed`
//       告警双触发探测 `198.18.0.10`（落在 `128.0.0.0/1` 且在 `198.18.0.1/30` 网卡直连子网外），连续 2 次（间隔 5s）确认缺失后
//       先软重建 TUN（`tun.enable: false -> true`），失败或未恢复再兜底重启内核，并用冷却与连续失败退避防止重建风暴。

import { describeError } from '../utils/errorMessage'

/** 落在 `128.0.0.0/1`（RFC 2544 / fake-ip 段）且在 `198.18.0.1/30` 网卡直连子网之外，必须依赖 mihomo 的 auto-route 路由才能命中 `utun*`。 */
export const TUN_ROUTE_PROBE_TARGET = '198.18.0.10'
export const TUN_ROUTE_POLL_INTERVAL_MS = 30_000
export const TUN_ROUTE_CONFIRM_DELAY_MS = 5_000
export const TUN_ROUTE_INTERFACE_CHANGE_DEBOUNCE_MS = 2_000
export const TUN_ROUTE_REBUILD_COOLDOWN_MS = 60_000
export const TUN_ROUTE_MAX_CONSECUTIVE_FAILURES = 2
export const TUN_ROUTE_FAILURE_BACKOFF_MS = 5 * 60_000

const SOFT_REBUILD_PAUSE_MS = 300
const POST_REBUILD_VERIFY_DELAY_MS = 1_000
const UTUN_INTERFACE = /^utun\d+$/
const INTERFACE_LINE = /^\s*interface:\s*(\S+)\s*$/m

export interface TunRouteMonitorConfig {
  readonly enable?: boolean
  readonly 'auto-route'?: boolean
  readonly 'route-address'?: readonly string[]
}

export interface TunRouteGuardState {
  readonly consecutiveMisses: number
  readonly lastRebuildAtMs: number
  readonly consecutiveRebuildFailures: number
}

export type TunRouteProbeAction = 'healthy' | 'recheck' | 'rebuild' | 'cooldown'

export interface TunRouteProbeDecision {
  readonly action: TunRouteProbeAction
  readonly state: TunRouteGuardState
}

export interface TunRouteGuardDeps {
  readonly platform: NodeJS.Platform
  readonly readConfiguredTun: () => Promise<TunRouteMonitorConfig | undefined>
  readonly isLiveTunEnabled: () => Promise<boolean>
  readonly probeRouteInterface: () => Promise<string | undefined>
  readonly patchTunEnable: (enable: boolean) => Promise<void>
  readonly restartCore: () => Promise<void>
  readonly subscribeAlerts: (listener: (log: ControllerLog) => void) => () => void
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
  readonly log: (line: string) => Promise<void>
}

export interface TunRouteGuard {
  readonly start: () => void
  readonly stop: () => void
  readonly checkNow: (reason?: 'poll' | 'confirm' | 'interface-change') => Promise<void>
}

export function createTunRouteGuardState(): TunRouteGuardState {
  return {
    consecutiveMisses: 0,
    lastRebuildAtMs: 0,
    consecutiveRebuildFailures: 0
  }
}

export function isTunInterfaceChangeLog(message: string): boolean {
  return message.includes('[TUN] default interface changed')
}

export function parseMacOsRouteInterface(stdout: string): string | undefined {
  return INTERFACE_LINE.exec(stdout)?.[1]?.trim() || undefined
}

export function isUtunInterface(iface: string | undefined): boolean {
  return iface !== undefined && UTUN_INTERFACE.test(iface)
}

/**
 * 仅在 TUN 开启、auto-route 未关闭且未自定义 route-address 子网白名单时启用路由监控；
 * 自定义 route-address 可能不包含 `198.18.0.10`，强行检查会误判。
 */
export function shouldMonitorTunRoutes(tun: TunRouteMonitorConfig | undefined): boolean {
  if (tun?.enable !== true) {
    return false
  }
  if (tun['auto-route'] === false) {
    return false
  }
  if (Array.isArray(tun['route-address']) && tun['route-address'].length > 0) {
    return false
  }
  return true
}

export function evaluateTunRouteProbe(
  state: TunRouteGuardState,
  input: { readonly routeHealthy: boolean; readonly nowMs: number }
): TunRouteProbeDecision {
  if (input.routeHealthy) {
    return {
      action: 'healthy',
      state: {
        ...state,
        consecutiveMisses: 0,
        consecutiveRebuildFailures: 0
      }
    }
  }

  const consecutiveMisses = state.consecutiveMisses + 1
  if (consecutiveMisses < 2) {
    return {
      action: 'recheck',
      state: { ...state, consecutiveMisses }
    }
  }

  const cooldownMs =
    state.consecutiveRebuildFailures >= TUN_ROUTE_MAX_CONSECUTIVE_FAILURES
      ? TUN_ROUTE_FAILURE_BACKOFF_MS
      : TUN_ROUTE_REBUILD_COOLDOWN_MS
  const inCooldown =
    state.lastRebuildAtMs > 0 &&
    input.nowMs >= state.lastRebuildAtMs &&
    input.nowMs - state.lastRebuildAtMs < cooldownMs

  if (inCooldown) {
    return {
      action: 'cooldown',
      state: { ...state, consecutiveMisses }
    }
  }

  return {
    action: 'rebuild',
    state: { ...state, consecutiveMisses }
  }
}

export function recordTunRebuildOutcome(
  state: TunRouteGuardState,
  input: { readonly restored: boolean; readonly nowMs: number }
): TunRouteGuardState {
  return {
    consecutiveMisses: 0,
    lastRebuildAtMs: input.nowMs,
    consecutiveRebuildFailures: input.restored ? 0 : state.consecutiveRebuildFailures + 1
  }
}

export function createTunRouteGuard(deps: TunRouteGuardDeps): TunRouteGuard {
  let active = false
  let inFlight = false
  let state: TunRouteGuardState = createTunRouteGuardState()
  let pollTimer: NodeJS.Timeout | undefined
  let confirmTimer: NodeJS.Timeout | undefined
  let debounceTimer: NodeJS.Timeout | undefined
  let unsubscribeAlerts: (() => void) | undefined

  function clearPendingTimers(): void {
    if (confirmTimer) {
      clearTimeout(confirmTimer)
      confirmTimer = undefined
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  function scheduleConfirmCheck(): void {
    if (!active || confirmTimer) {
      return
    }
    confirmTimer = setTimeout(() => {
      confirmTimer = undefined
      void checkNow('confirm')
    }, TUN_ROUTE_CONFIRM_DELAY_MS)
    confirmTimer.unref?.()
  }

  function scheduleInterfaceChangeCheck(): void {
    if (!active) {
      return
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void checkNow('interface-change')
    }, TUN_ROUTE_INTERFACE_CHANGE_DEBOUNCE_MS)
    debounceTimer.unref?.()
  }

  async function trySoftRebuild(): Promise<string | undefined> {
    let softError: unknown
    try {
      await deps.patchTunEnable(false)
      await deps.sleep(SOFT_REBUILD_PAUSE_MS)
      await deps.patchTunEnable(true)
    } catch (error) {
      softError = error
    }
    if (softError) {
      await deps.log(
        `[TunRouteGuard]: soft rebuild failed (${describeError(softError)}), falling back to restartCore\n`
      )
      return undefined
    }
    await deps.sleep(POST_REBUILD_VERIFY_DELAY_MS)
    const afterSoft = await deps.probeRouteInterface()
    if (isUtunInterface(afterSoft)) {
      await deps.log(`[TunRouteGuard]: soft-rebuilt TUN (interface=${afterSoft})\n`)
      return afterSoft
    }
    await deps.log(
      `[TunRouteGuard]: soft rebuild did not restore utun route (via=${afterSoft ?? 'none'}), falling back to restartCore\n`
    )
    return undefined
  }

  async function recoverLostTunRoutes(
    viaBefore: string | undefined,
    reason: string
  ): Promise<void> {
    let liveEnabled: boolean
    try {
      liveEnabled = await deps.isLiveTunEnabled()
    } catch {
      // 控制器不可达时内核可能正在重启或关闭，跳过本轮不与启动流程抢锁
      return
    }
    if (!liveEnabled) {
      state = createTunRouteGuardState()
      return
    }

    await deps.log(
      `[TunRouteGuard]: utun route lost (target=${TUN_ROUTE_PROBE_TARGET}, via=${viaBefore ?? 'none'}, reason=${reason}), rebuilding TUN\n`
    )

    const softRestored = await trySoftRebuild()
    if (softRestored) {
      state = recordTunRebuildOutcome(state, { restored: true, nowMs: deps.now() })
      return
    }
    if (!active) {
      return
    }

    try {
      await deps.restartCore()
      await deps.sleep(POST_REBUILD_VERIFY_DELAY_MS)
      const afterRestart = await deps.probeRouteInterface()
      const restored = isUtunInterface(afterRestart)
      state = recordTunRebuildOutcome(state, { restored, nowMs: deps.now() })
      await deps.log(
        restored
          ? `[TunRouteGuard]: restartCore restored TUN route (interface=${afterRestart})\n`
          : `[TunRouteGuard]: restartCore finished but utun route still missing (via=${afterRestart ?? 'none'})\n`
      )
    } catch (error) {
      state = recordTunRebuildOutcome(state, { restored: false, nowMs: deps.now() })
      await deps.log(`[TunRouteGuard]: restartCore fallback failed (${describeError(error)})\n`)
    }
  }

  async function checkNow(reason: 'poll' | 'confirm' | 'interface-change' = 'poll'): Promise<void> {
    if (!active || inFlight) {
      return
    }
    inFlight = true
    try {
      const configuredTun = await deps.readConfiguredTun().catch(() => undefined)
      if (!shouldMonitorTunRoutes(configuredTun)) {
        state = createTunRouteGuardState()
        clearPendingTimers()
        return
      }

      const iface = await deps.probeRouteInterface()
      const decision = evaluateTunRouteProbe(state, {
        routeHealthy: isUtunInterface(iface),
        nowMs: deps.now()
      })
      state = decision.state

      if (decision.action === 'healthy') {
        if (confirmTimer) {
          clearTimeout(confirmTimer)
          confirmTimer = undefined
        }
        return
      }

      if (decision.action === 'recheck') {
        scheduleConfirmCheck()
        return
      }

      if (decision.action === 'rebuild') {
        await recoverLostTunRoutes(iface, reason)
      }
    } finally {
      inFlight = false
    }
  }

  function start(): void {
    if (deps.platform !== 'darwin' || active) {
      return
    }
    active = true
    state = createTunRouteGuardState()
    pollTimer = setInterval(() => {
      void checkNow('poll')
    }, TUN_ROUTE_POLL_INTERVAL_MS)
    pollTimer.unref?.()
    unsubscribeAlerts = deps.subscribeAlerts((log) => {
      if (isTunInterfaceChangeLog(log.payload)) {
        scheduleInterfaceChangeCheck()
      }
    })
  }

  function stop(): void {
    if (!active) {
      return
    }
    active = false
    clearPendingTimers()
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    unsubscribeAlerts?.()
    unsubscribeAlerts = undefined
    state = createTunRouteGuardState()
  }

  return { start, stop, checkNow }
}
