import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  TUN_ROUTE_FAILURE_BACKOFF_MS,
  TUN_ROUTE_REBUILD_COOLDOWN_MS,
  createTunRouteGuardState,
  evaluateTunRouteProbe,
  isTunInterfaceChangeLog,
  isUtunInterface,
  parseMacOsRouteInterface,
  recordTunRebuildOutcome,
  shouldMonitorTunRoutes
} from './tunRouteGuardCore'

describe('tunRouteGuardCore', () => {
  it('parses interface name from macOS route -n get output', () => {
    const sample = [
      '   route to: 198.18.0.10',
      'destination: 128.0.0.0',
      '       mask: 128.0.0.0',
      '    gateway: 198.18.0.1',
      '  interface: utun4',
      '      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING>'
    ].join('\n')
    assert.equal(parseMacOsRouteInterface(sample), 'utun4')
    assert.equal(
      parseMacOsRouteInterface('route: writing to routing socket: not in table'),
      undefined
    )
  })

  it('recognizes utun interfaces and mihomo default-interface-change logs', () => {
    assert.equal(isUtunInterface('utun4'), true)
    assert.equal(isUtunInterface('utun12'), true)
    assert.equal(isUtunInterface('en0'), false)
    assert.equal(isUtunInterface('utun'), false)
    assert.equal(isUtunInterface(undefined), false)

    assert.equal(
      isTunInterfaceChangeLog('[TUN] default interface changed by monitor, => en0'),
      true
    )
    assert.equal(isTunInterfaceChangeLog('[TCP] dial DIRECT'), false)
  })

  it('monitors only when TUN is enabled with auto-route and without custom route-address', () => {
    assert.equal(shouldMonitorTunRoutes(undefined), false)
    assert.equal(shouldMonitorTunRoutes({ enable: false }), false)
    assert.equal(shouldMonitorTunRoutes({ enable: true }), true)
    assert.equal(shouldMonitorTunRoutes({ enable: true, 'auto-route': true }), true)
    assert.equal(shouldMonitorTunRoutes({ enable: true, 'auto-route': false }), false)
    assert.equal(shouldMonitorTunRoutes({ enable: true, 'route-address': [] }), true)
    assert.equal(shouldMonitorTunRoutes({ enable: true, 'route-address': ['10.0.0.0/8'] }), false)
  })

  it('requires two consecutive misses before triggering rebuild and resets on healthy probe', () => {
    let state = createTunRouteGuardState()
    const first = evaluateTunRouteProbe(state, { routeHealthy: false, nowMs: 1_000 })
    assert.equal(first.action, 'recheck')
    assert.equal(first.state.consecutiveMisses, 1)

    const recovered = evaluateTunRouteProbe(first.state, { routeHealthy: true, nowMs: 6_000 })
    assert.equal(recovered.action, 'healthy')
    assert.equal(recovered.state.consecutiveMisses, 0)

    const miss1 = evaluateTunRouteProbe(recovered.state, { routeHealthy: false, nowMs: 10_000 })
    assert.equal(miss1.action, 'recheck')
    const miss2 = evaluateTunRouteProbe(miss1.state, { routeHealthy: false, nowMs: 15_000 })
    assert.equal(miss2.action, 'rebuild')
    state = miss2.state
    assert.equal(state.consecutiveMisses, 2)
  })

  it('enforces rebuild cooldown and extends backoff after repeated rebuild failures', () => {
    let state = createTunRouteGuardState()
    state = recordTunRebuildOutcome(state, { restored: true, nowMs: 100_000 })
    assert.equal(state.consecutiveRebuildFailures, 0)

    // Still within 60s cooldown after a successful rebuild
    let step = evaluateTunRouteProbe(state, { routeHealthy: false, nowMs: 120_000 })
    step = evaluateTunRouteProbe(step.state, { routeHealthy: false, nowMs: 125_000 })
    assert.equal(step.action, 'cooldown')

    // Allowed again after 60s cooldown
    const afterCooldown = evaluateTunRouteProbe(step.state, {
      routeHealthy: false,
      nowMs: 100_000 + TUN_ROUTE_REBUILD_COOLDOWN_MS
    })
    assert.equal(afterCooldown.action, 'rebuild')

    // Two consecutive failed rebuilds trigger 5-minute backoff
    state = recordTunRebuildOutcome(state, { restored: false, nowMs: 200_000 })
    state = recordTunRebuildOutcome(state, { restored: false, nowMs: 300_000 })
    assert.equal(state.consecutiveRebuildFailures, 2)

    let backoff = evaluateTunRouteProbe(state, { routeHealthy: false, nowMs: 390_000 })
    backoff = evaluateTunRouteProbe(backoff.state, { routeHealthy: false, nowMs: 395_000 })
    assert.equal(backoff.action, 'cooldown')

    const afterBackoff = evaluateTunRouteProbe(backoff.state, {
      routeHealthy: false,
      nowMs: 300_000 + TUN_ROUTE_FAILURE_BACKOFF_MS
    })
    assert.equal(afterBackoff.action, 'rebuild')

    // A healthy probe clears failure backoff immediately
    const healthy = evaluateTunRouteProbe(state, { routeHealthy: true, nowMs: 310_000 })
    assert.equal(healthy.state.consecutiveRebuildFailures, 0)
  })
})
