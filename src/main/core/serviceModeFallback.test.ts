import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import {
  createFallback as createFallbackFor,
  decisionLogs,
  loadServiceModeFallback,
  macOs26NoService,
  macOs26ServiceRunning,
  macOs26ServiceStopped,
  resetWorld,
  world,
  type ServiceModeFallbackModule
} from './serviceModeFallbackWorld'

const report = {
  trigger: new Error('core events websocket disconnected'),
  probes: 3,
  elapsedMs: 10_000
}

const refusalCooldownMs = 10 * 60_000

let subject: ServiceModeFallbackModule

const createFallback = (): ReturnType<typeof createFallbackFor> => createFallbackFor(subject)

beforeEach(() => {
  resetWorld()
  mock.timers.enable({ apis: ['Date'] })
  mock.timers.setTime(1_000_000)
  subject = loadServiceModeFallback()
})

afterEach(() => {
  mock.timers.reset()
})

describe('fallbackToElevatedCore (start-core path)', () => {
  it('switches to elevated and starts the core when the environment allows it', async () => {
    const started = [Promise.resolve()]
    world.startCoreImpl = async () => started
    const fallback = createFallback()

    const result = await fallback.fallbackToElevatedCore(false, new Error('connect ECONNREFUSED'))

    assert.equal(result, started)
    assert.deepEqual(world.calls, [
      'session.releaseChannel',
      'config.patch',
      'mainWindow.send:appConfigUpdated',
      'floatingWindow.send:appConfigUpdated',
      'notify:服务不可用，已切换到非服务模式',
      'startCore:false'
    ])
    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
    assert.equal(decisionLogs().length, 1)
    assert.match(
      decisionLogs()[0],
      /decision=fallback source=start-core trigger="connect ECONNREFUSED"/
    )
    assert.match(world.logs.join(''), /fallback to elevated core, connect ECONNREFUSED/)
  })

  it('still falls back on macOS 26 when no service is installed at all', async () => {
    world.environment = macOs26NoService
    const fallback = createFallback()

    await fallback.fallbackToElevatedCore(false, 'service missing')

    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
  })

  for (const environment of [macOs26ServiceRunning, macOs26ServiceStopped]) {
    it(`refuses on macOS 26 with the service ${environment.installState}: keeps service mode and waits for the service`, async () => {
      world.environment = environment
      const fallback = createFallback()

      await assert.rejects(
        fallback.fallbackToElevatedCore(false, new Error('Service Unavailable')),
        (error: unknown) => {
          assert.ok(error instanceof subject.ServiceFallbackRefusedError)
          assert.equal(error.reason, 'macos26-service-installed')
          return true
        }
      )

      assert.deepEqual(world.calls, ['session.openRecoveryChannel'])
      assert.deepEqual(world.patches, [])
      assert.deepEqual(world.notifications, [])
      assert.equal(decisionLogs().length, 1)
      assert.match(
        decisionLogs()[0],
        /decision=refuse reason=macos26-service-installed source=start-core trigger="Service Unavailable" probes=- elapsed_ms=- install_state=\w+ os=darwin-25\n$/
      )
    })
  }

  it('gives the user a plain sentence, without a class-name prefix', async () => {
    world.environment = macOs26ServiceRunning
    const fallback = createFallback()

    await assert.rejects(fallback.fallbackToElevatedCore(false, 'x'), (error: unknown) => {
      assert.equal(
        String(error),
        '服务暂时无法连接，已保持服务模式；服务恢复后会自动重新连接。如长时间未恢复，请检查 Sparkle 服务是否在运行'
      )
      assert.equal(`${error}`.includes('Error'), false)
      return true
    })
  })

  it('still reports the refusal when the recovery channel itself cannot be opened', async () => {
    world.environment = macOs26ServiceRunning
    world.openRecoveryChannelImpl = async () => {
      throw new Error('socket creation failed')
    }
    const fallback = createFallback()

    await assert.rejects(
      fallback.fallbackToElevatedCore(false, 'x'),
      (error: unknown) => error instanceof subject.ServiceFallbackRefusedError
    )
    assert.match(world.logs.join(''), /open recovery channel failed, Error: socket creation failed/)
  })

  it('evaluates and logs every refusal, since each one is a user-visible startup failure', async () => {
    world.environment = macOs26ServiceRunning
    const fallback = createFallback()

    for (let attempt = 0; attempt < 3; attempt++) {
      await assert.rejects(fallback.fallbackToElevatedCore(false, 'x'))
    }

    assert.equal(world.environmentReads, 3)
    assert.equal(decisionLogs().length, 3)
  })
})

describe('ignoreServiceFallbackRefusal', () => {
  it('lets a successful start through untouched', async () => {
    let starts = 0

    await subject.ignoreServiceFallbackRefusal(async () => {
      starts++
    })

    assert.equal(starts, 1)
  })

  it('treats a refused fallback as handled, because the recovery channel brings the core back', async () => {
    world.environment = macOs26ServiceRunning
    const fallback = createFallback()

    await subject.ignoreServiceFallbackRefusal(async () => {
      await fallback.fallbackToElevatedCore(false, new Error('Service Unavailable'))
    })

    assert.deepEqual(world.calls, ['session.openRecoveryChannel'])
    assert.deepEqual(world.patches, [])
  })

  it('still reports every other startup failure', async () => {
    await assert.rejects(
      subject.ignoreServiceFallbackRefusal(async () => {
        throw new Error('port already in use')
      }),
      /port already in use/
    )
  })
})

describe('handleServiceUnavailable (confirmed outage path)', () => {
  it('does nothing, and reads no environment, when nothing still points at the service', async () => {
    world.appConfig = {
      corePermissionMode: 'elevated',
      sysProxy: { enable: true, settingMode: 'exec' }
    }
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.equal(world.environmentReads, 0)
    assert.deepEqual(world.calls, [])
    assert.deepEqual(world.logs, [])
  })

  it('does nothing while the fallback is paused for an app update', async () => {
    world.skipForAppUpdate = true
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.equal(world.environmentReads, 0)
    assert.deepEqual(world.patches, [])
    assert.match(world.logs.join(''), /skip service unavailable fallback during app update/)
  })

  it('moves the service core to elevated, restarts it, and reloads the windows when allowed', async () => {
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.deepEqual(world.calls, [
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
    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
    assert.match(
      decisionLogs()[0],
      /decision=fallback source=async trigger="core events websocket disconnected" probes=3 elapsed_ms=10000 install_state=running os=darwin-24\n$/
    )
    assert.match(world.logs.join(''), /fallback service modes, core events websocket disconnected/)
  })

  it('moves service system proxy and DNS modes to exec without touching a core that is not in service mode', async () => {
    world.appConfig = {
      corePermissionMode: 'elevated',
      sysProxy: { enable: true, settingMode: 'service', guard: true },
      autoSetDNSMode: 'service'
    }
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)

    assert.deepEqual(world.patches, [
      {
        sysProxy: { enable: true, settingMode: 'exec', guard: false, guardNotify: false },
        autoSetDNSMode: 'exec'
      }
    ])
    assert.ok(world.calls.includes('sysproxyStream.stop'))
    assert.ok(!world.calls.some((call) => call.startsWith('startCore')))
    assert.ok(!world.calls.includes('session.suspendStreams'))
  })

  it('reloads the windows even when restarting the core fails', async () => {
    world.startCoreImpl = async () => {
      throw new Error('core refused to start')
    }
    const fallback = createFallback()

    await assert.rejects(fallback.handleServiceUnavailable(report), /core refused to start/)

    assert.ok(world.calls.includes('mainWindow.reload'))
    assert.ok(world.calls.includes('floatingWindow.reload'))
    assert.deepEqual(world.notifications, [])
  })

  it('runs one fallback at a time and shares its result with concurrent callers', async () => {
    let finishStart: () => void = () => undefined
    world.startCoreImpl = () =>
      new Promise((resolve) => {
        finishStart = () => resolve([])
      })
    const fallback = createFallback()

    const first = fallback.handleServiceUnavailable(report)
    await settle()
    const second = fallback.handleServiceUnavailable(report)
    await settle()
    finishStart()
    await Promise.all([first, second])

    assert.equal(world.calls.filter((call) => call.startsWith('startCore')).length, 1)
    assert.equal(world.patches.length, 1)
  })

  for (const [name, config] of [
    ['service core', { corePermissionMode: 'service' }],
    [
      'service core, system proxy and DNS',
      {
        corePermissionMode: 'service',
        sysProxy: { enable: true, settingMode: 'service', guard: true },
        autoSetDNSMode: 'service'
      }
    ]
  ] as const) {
    it(`refuses on macOS 26 with an installed service and leaves ${name} exactly as it was`, async () => {
      world.environment = macOs26ServiceRunning
      world.appConfig = config
      const fallback = createFallback()

      await fallback.handleServiceUnavailable(report)

      assert.deepEqual(world.calls, [])
      assert.deepEqual(world.patches, [])
      assert.deepEqual(world.notifications, [])
      assert.equal(decisionLogs().length, 1)
      assert.match(
        decisionLogs()[0],
        /decision=refuse reason=macos26-service-installed source=async trigger="core events websocket disconnected" probes=3 elapsed_ms=10000 install_state=running os=darwin-25\n$/
      )
    })
  }

  it('does not re-read the environment or log again while an identical refusal is cooling down', async () => {
    world.environment = macOs26ServiceRunning
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)
    for (let repeat = 0; repeat < 5; repeat++) {
      mock.timers.tick(15_000)
      await fallback.handleServiceUnavailable(report)
    }

    assert.equal(world.environmentReads, 1)
    assert.equal(decisionLogs().length, 1)
  })

  it('evaluates again once the cooldown is over and says how many refusals it skipped', async () => {
    world.environment = macOs26ServiceRunning
    const fallback = createFallback()

    await fallback.handleServiceUnavailable(report)
    mock.timers.tick(60_000)
    await fallback.handleServiceUnavailable(report)
    await fallback.handleServiceUnavailable(report)
    mock.timers.tick(refusalCooldownMs)
    await fallback.handleServiceUnavailable(report)

    assert.equal(world.environmentReads, 2)
    assert.equal(decisionLogs().length, 2)
    assert.match(decisionLogs()[1], / suppressed=2\n$/)
  })

  it('falls back normally after a refusal once the service has been uninstalled and the cooldown is over', async () => {
    world.environment = macOs26ServiceRunning
    const fallback = createFallback()
    await fallback.handleServiceUnavailable(report)

    mock.timers.tick(refusalCooldownMs)
    world.environment = macOs26NoService
    await fallback.handleServiceUnavailable(report)

    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
  })
})
