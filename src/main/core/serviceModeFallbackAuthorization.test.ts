import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import {
  createFallback as createFallbackFor,
  decisionLogs,
  loadServiceModeFallback,
  macOs26ServiceRunning,
  resetWorld,
  world,
  type ServiceModeFallbackModule
} from './serviceModeFallbackWorld'

const report = {
  trigger: new Error('core events websocket disconnected'),
  probes: 3,
  elapsedMs: 10_000
}

const cooldownMs = 10 * 60_000

const authorize = 'host.authorizeElevatedCore'

let subject: ServiceModeFallbackModule

const createFallback = (): ReturnType<typeof createFallbackFor> => createFallbackFor(subject)

const askedTimes = (): number => world.calls.filter((call) => call === authorize).length

beforeEach(() => {
  resetWorld()
  mock.timers.enable({ apis: ['Date'] })
  mock.timers.setTime(1_000_000)
  subject = loadServiceModeFallback()
  world.coreServing = true
})

afterEach(() => {
  mock.timers.reset()
})

describe('handleServiceUnavailable: the password prompt comes before anything is stopped', () => {
  it('asks first, and only then detaches, rewrites the config and restarts the core', async () => {
    let decisionLinesWhenAsked = -1
    world.authorizeImpl = async () => {
      decisionLinesWhenAsked = decisionLogs().length
      return 'ready'
    }
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.deepEqual(world.calls, [
      authorize,
      'session.suspendStreams',
      'session.releaseChannel',
      'logSource:out',
      'config.patch',
      'mainWindow.send:appConfigUpdated',
      'floatingWindow.send:appConfigUpdated',
      'startCore:undefined',
      'mainWindow.send:core-started',
      'notify:服务不可用，已切换到非服务模式',
      'mainWindow.reload',
      'floatingWindow.reload'
    ])
    assert.equal(decisionLinesWhenAsked, 0, 'the fallback is not announced before it is certain')
    assert.equal(decisionLogs().length, 1)
    assert.match(decisionLogs()[0], /decision=fallback source=async /)
  })

  it('leaves everything exactly as it was when the prompt is declined, and says why in one line', async () => {
    world.authorizeImpl = async () => 'declined'
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.deepEqual(world.calls, [authorize])
    assert.deepEqual(world.patches, [])
    assert.deepEqual(world.notifications, [])
    assert.equal(decisionLogs().length, 1)
    assert.match(
      decisionLogs()[0],
      /decision=refuse reason=authorization-declined source=async trigger="core events websocket disconnected" probes=3 elapsed_ms=10000 install_state=running os=darwin-24\n$/
    )
    assert.equal(
      world.logs.some((line) => line.includes('fallback service modes')),
      false
    )
  })

  it('touches nothing while the prompt is open: the old core and the config stay as they are until the user answers', async () => {
    let answer: (value: 'ready') => void = () => undefined
    world.authorizeImpl = () =>
      new Promise((resolve) => {
        answer = resolve
      })
    const fallback = createFallback()

    const pending = fallback.handleServiceUnavailable(report)
    await settle()

    assert.deepEqual(world.calls, [authorize])
    assert.deepEqual(world.patches, [])
    assert.deepEqual(decisionLogs(), [])

    answer('ready')
    await pending

    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
  })

  it('shares a single prompt between confirmations that arrive while it is open', async () => {
    let answer: (value: 'ready') => void = () => undefined
    world.authorizeImpl = () =>
      new Promise((resolve) => {
        answer = resolve
      })
    const fallback = createFallback()

    const first = fallback.handleServiceUnavailable(report)
    await settle()
    const second = fallback.handleServiceUnavailable(report)
    await settle()
    answer('ready')
    await Promise.all([first, second])

    assert.equal(askedTimes(), 1)
    assert.equal(world.patches.length, 1)
  })

  it('goes ahead without asking when no core is running: there is nothing to protect', async () => {
    world.coreServing = false
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.equal(askedTimes(), 0)
    assert.equal(world.coreProbes, 1)
    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
    assert.match(decisionLogs()[0], /decision=fallback /)
  })

  it('does not even look at the core when only system proxy and DNS point at the service', async () => {
    world.appConfig = {
      corePermissionMode: 'elevated',
      sysProxy: { enable: true, settingMode: 'service', guard: true },
      autoSetDNSMode: 'service'
    }
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.equal(world.coreProbes, 0)
    assert.equal(askedTimes(), 0)
    assert.equal(world.patches.length, 1)
  })

  it('never asks, and never looks at the core, when the policy refuses', async () => {
    world.environment = macOs26ServiceRunning
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.equal(world.coreProbes, 0)
    assert.deepEqual(world.calls, [])
    assert.match(decisionLogs()[0], /decision=refuse reason=macos26-service-installed /)
  })
})

describe('handleServiceUnavailable: a declined prompt is not asked again right away', () => {
  it('neither asks nor looks at the core while the refusal is cooling down', async () => {
    world.authorizeImpl = async () => 'declined'
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)
    for (let repeat = 0; repeat < 5; repeat++) {
      mock.timers.tick(15_000)
      await fallback.handleServiceUnavailable(report)
    }

    assert.equal(askedTimes(), 1)
    assert.equal(world.coreProbes, 1)
    assert.equal(world.environmentReads, 1)
    assert.equal(decisionLogs().length, 1)
  })

  it('asks again after the cooldown, and says how many confirmations it skipped in between', async () => {
    world.authorizeImpl = async () => 'declined'
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)
    mock.timers.tick(60_000)
    await fallback.handleServiceUnavailable(report)
    await fallback.handleServiceUnavailable(report)
    mock.timers.tick(cooldownMs)
    await fallback.handleServiceUnavailable(report)

    assert.equal(askedTimes(), 2)
    assert.equal(decisionLogs().length, 2)
    assert.match(
      decisionLogs()[1],
      /decision=refuse reason=authorization-declined .* suppressed=2\n$/
    )
    assert.deepEqual(world.patches, [])
  })

  it('falls back after the cooldown once the user finally agrees', async () => {
    world.authorizeImpl = async () => 'declined'
    const fallback = createFallback()
    await fallback.handleServiceUnavailable(report)

    mock.timers.tick(cooldownMs)
    world.authorizeImpl = async () => 'ready'
    await fallback.handleServiceUnavailable(report)

    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
    assert.match(decisionLogs()[1], /decision=fallback /)
  })
})

describe('fallbackToElevatedCore (start-core path)', () => {
  it('never asks first: a start request already replaces the core, and the TUN guard asks when the core is started', async () => {
    const fallback = createFallback()

    await fallback.fallbackToElevatedCore(false, new Error('connect ECONNREFUSED'))

    assert.equal(askedTimes(), 0)
    assert.equal(world.coreProbes, 0)
    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
  })
})
