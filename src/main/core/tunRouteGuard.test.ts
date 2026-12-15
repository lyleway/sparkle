import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import {
  TUN_ROUTE_CONFIRM_DELAY_MS,
  TUN_ROUTE_INTERFACE_CHANGE_DEBOUNCE_MS,
  createTunRouteGuard,
  type TunRouteGuardDeps,
  type TunRouteMonitorConfig
} from './tunRouteGuardCore'

interface Harness {
  configuredTun: TunRouteMonitorConfig | undefined
  liveTunEnabled: boolean
  liveTunThrows: boolean
  routeSequence: Array<string | undefined>
  patchCalls: boolean[]
  patchFailureOn?: boolean
  restartCalls: number
  logs: string[]
  nowMs: number
  alertListener?: (log: ControllerLog) => void
  unsubscribed: boolean
  deps: TunRouteGuardDeps
}

function createHarness(platform: NodeJS.Platform = 'darwin'): Harness {
  const h: Harness = {
    configuredTun: { enable: true, 'auto-route': true },
    liveTunEnabled: true,
    liveTunThrows: false,
    routeSequence: ['utun4'],
    patchCalls: [],
    restartCalls: 0,
    logs: [],
    nowMs: 1_000_000,
    unsubscribed: false,
    deps: {} as TunRouteGuardDeps
  }
  let routeIndex = 0
  h.deps = {
    platform,
    readConfiguredTun: async () => h.configuredTun,
    isLiveTunEnabled: async () => {
      if (h.liveTunThrows) throw new Error('controller down')
      return h.liveTunEnabled
    },
    probeRouteInterface: async () => {
      const value = h.routeSequence[Math.min(routeIndex, h.routeSequence.length - 1)]
      routeIndex += 1
      return value
    },
    patchTunEnable: async (enable) => {
      h.patchCalls.push(enable)
      if (h.patchFailureOn === enable) {
        throw new Error(`patch tun ${enable} failed`)
      }
    },
    restartCore: async () => {
      h.restartCalls += 1
    },
    subscribeAlerts: (listener) => {
      h.alertListener = listener
      return () => {
        h.unsubscribed = true
      }
    },
    sleep: async () => undefined,
    now: () => h.nowMs,
    log: async (line) => {
      h.logs.push(line)
    }
  }
  return h
}

describe('tunRouteGuard', () => {
  it('is a no-op on non-darwin platforms', async () => {
    const h = createHarness('linux')
    const guard = createTunRouteGuard(h.deps)
    guard.start()
    assert.equal(h.alertListener, undefined)
    await guard.checkNow('poll')
    assert.deepEqual(h.patchCalls, [])
    guard.stop()
  })

  it('soft-rebuilds TUN after two consecutive missing utun probes and restores without restartCore', async () => {
    const h = createHarness()
    h.routeSequence = ['en0', 'en0', 'utun4']
    const guard = createTunRouteGuard(h.deps)
    guard.start()

    await guard.checkNow('poll')
    assert.deepEqual(h.patchCalls, [])
    assert.equal(h.restartCalls, 0)

    h.nowMs += TUN_ROUTE_CONFIRM_DELAY_MS
    await guard.checkNow('confirm')

    assert.deepEqual(h.patchCalls, [false, true])
    assert.equal(h.restartCalls, 0)
    assert.ok(h.logs.some((line) => line.includes('soft-rebuilt TUN (interface=utun4)')))
    guard.stop()
    assert.equal(h.unsubscribed, true)
  })

  it('falls back to restartCore when soft rebuild does not restore utun route', async () => {
    const h = createHarness()
    h.routeSequence = ['en0', 'en0', 'en0', 'utun5']
    const guard = createTunRouteGuard(h.deps)
    guard.start()

    await guard.checkNow('poll')
    h.nowMs += TUN_ROUTE_CONFIRM_DELAY_MS
    await guard.checkNow('confirm')

    assert.deepEqual(h.patchCalls, [false, true])
    assert.equal(h.restartCalls, 1)
    assert.ok(
      h.logs.some((line) => line.includes('restartCore restored TUN route (interface=utun5)'))
    )
    guard.stop()
  })

  it('falls back to restartCore if soft rebuild throws after disabling TUN', async () => {
    const h = createHarness()
    h.routeSequence = ['en0', 'en0', 'utun4']
    h.patchFailureOn = true
    const guard = createTunRouteGuard(h.deps)
    guard.start()

    await guard.checkNow('poll')
    h.nowMs += TUN_ROUTE_CONFIRM_DELAY_MS
    await guard.checkNow('confirm')

    assert.deepEqual(h.patchCalls, [false, true])
    assert.equal(h.restartCalls, 1)
    assert.ok(h.logs.some((line) => line.includes('soft rebuild failed')))
    guard.stop()
  })

  it('skips recovery when controller is unreachable or live TUN is disabled', async () => {
    const h = createHarness()
    h.routeSequence = ['en0', 'en0']
    h.liveTunThrows = true
    const guard = createTunRouteGuard(h.deps)
    guard.start()

    await guard.checkNow('poll')
    h.nowMs += TUN_ROUTE_CONFIRM_DELAY_MS
    await guard.checkNow('confirm')
    assert.deepEqual(h.patchCalls, [])
    assert.equal(h.restartCalls, 0)

    h.liveTunThrows = false
    h.liveTunEnabled = false
    await guard.checkNow('confirm')
    assert.deepEqual(h.patchCalls, [])
    assert.equal(h.restartCalls, 0)
    guard.stop()
  })

  it('triggers a debounced check on [TUN] default interface changed alert and confirms 5s later', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    try {
      const h = createHarness()
      h.routeSequence = ['en0', 'en0', 'utun4']
      const guard = createTunRouteGuard(h.deps)
      guard.start()

      h.alertListener?.({
        type: 'warning',
        payload: '[TUN] default interface changed by monitor, => en0'
      })

      mock.timers.tick(TUN_ROUTE_INTERFACE_CHANGE_DEBOUNCE_MS)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      assert.deepEqual(h.patchCalls, [])

      h.nowMs += TUN_ROUTE_CONFIRM_DELAY_MS
      mock.timers.tick(TUN_ROUTE_CONFIRM_DELAY_MS)
      for (let i = 0; i < 10; i++) {
        await Promise.resolve()
      }

      assert.deepEqual(h.patchCalls, [false, true])
      assert.equal(h.restartCalls, 0)
      guard.stop()
    } finally {
      mock.timers.reset()
    }
  })
})
