import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { ServiceAPIError } from '../service/serviceErrors'
import {
  createSession,
  emitStreamState,
  happenedBefore,
  resetWorld,
  serviceReportsNoCore,
  world
} from './serviceCoreSessionWorld'

beforeEach(resetWorld)

describe('service core session recovery channel', () => {
  it('subscribes to core events and the stream state, then starts the event stream', async () => {
    const { session } = createSession(async () => [])

    await session.openRecoveryChannel()

    assert.deepEqual(world.calls, ['subscribeEvents', 'subscribeStreamState', 'startEventStream'])
  })

  it('does not subscribe twice when the channel is opened again', async () => {
    const { session } = createSession(async () => [])

    await session.openRecoveryChannel()
    await session.openRecoveryChannel()

    assert.equal(world.eventHandlers.size, 1)
    assert.equal(world.streamHandlers.size, 1)
  })

  it('starts the core when the service comes back without one', async () => {
    world.coreStatus = serviceReportsNoCore
    const { session, startCoreCalls } = createSession(async () => [Promise.resolve()])
    await session.openRecoveryChannel()

    await emitStreamState('connected')

    assert.equal(startCoreCalls(), 1)
    assert.ok(world.sent.includes('core-started'))
    assert.match(world.logs.join(''), /Service reconnected without running core, starting core/)
  })

  it('leaves a core that is already running alone', async () => {
    world.coreStatus = async () => ({ pid: 4242 })
    const { session, startCoreCalls } = createSession(async () => [])
    await session.openRecoveryChannel()

    await emitStreamState('connected')

    assert.equal(startCoreCalls(), 0)
  })

  it('does nothing when the service is still unreachable after the stream reconnects', async () => {
    world.coreStatus = () =>
      Promise.reject(new Error('connect ECONNREFUSED /tmp/sparkle-service.sock'))
    const { session, startCoreCalls } = createSession(async () => [])
    await session.openRecoveryChannel()

    await emitStreamState('connected')

    assert.equal(startCoreCalls(), 0)
  })

  it('does not take over a core the user runs without the service', async () => {
    world.mode = 'elevated'
    world.coreStatus = serviceReportsNoCore
    const { session, startCoreCalls } = createSession(async () => [])
    await session.openRecoveryChannel()

    await emitStreamState('connected')

    assert.equal(startCoreCalls(), 0)
  })

  it('ignores a disconnect', async () => {
    world.coreStatus = serviceReportsNoCore
    const { session, startCoreCalls } = createSession(async () => [])
    await session.openRecoveryChannel()

    await emitStreamState('disconnected')

    assert.equal(startCoreCalls(), 0)
  })

  it('starts the core once even when the stream reports connected twice in a row', async () => {
    world.coreStatus = serviceReportsNoCore
    let finishStart: () => void = () => undefined
    const { session, startCoreCalls } = createSession(
      () =>
        new Promise((resolve) => {
          finishStart = () => resolve([])
        })
    )
    await session.openRecoveryChannel()

    const first = emitStreamState('connected')
    await settle()
    const second = emitStreamState('connected')
    await settle()
    finishStart()
    await Promise.all([first, second])

    assert.equal(startCoreCalls(), 1)
  })

  it('surfaces a failed core start to the stream dispatcher instead of swallowing it', async () => {
    world.coreStatus = serviceReportsNoCore
    const { session } = createSession(async () => {
      throw new Error('profile check failed')
    })
    await session.openRecoveryChannel()

    await assert.rejects(emitStreamState('connected'), /profile check failed/)
  })

  it('stops reacting to the stream once the channel is released', async () => {
    world.coreStatus = serviceReportsNoCore
    const { session, startCoreCalls } = createSession(async () => [])
    await session.openRecoveryChannel()

    session.releaseChannel()
    await emitStreamState('connected')

    assert.deepEqual(world.unsubscribed.sort(), ['events', 'streamState'])
    assert.ok(world.calls.includes('stopEventStream'))
    assert.equal(startCoreCalls(), 0)
  })
})

describe('service core session start', () => {
  const profile = { core_path: '/tmp/mihomo' }

  it('launches the core, then brings up the data streams', async () => {
    const launches: Array<[unknown, boolean]> = []
    world.launchServiceCore = async (launched, running) => {
      launches.push([launched, running])
    }
    const { session } = createSession(async () => [])

    const outcome = await session.start(profile, true)

    assert.deepEqual(outcome, { started: true })
    assert.deepEqual(launches, [[profile, true]])
    assert.ok(world.calls.indexOf('startMihomoStreams') > world.calls.indexOf('startEventStream'))
    assert.ok(world.calls.includes('logSource:ws'))
  })

  it('refreshes the controller client before it brings up the data streams', async () => {
    const { session } = createSession(async () => [])

    await session.start(profile, false)

    assert.ok(happenedBefore('refreshClient', 'startMihomoStreams'))
  })

  it('still brings up the data streams when the controller client cannot be refreshed', async () => {
    world.refreshControllerClient = () => Promise.reject(new Error('config unreadable'))
    const { session } = createSession(async () => [])

    const outcome = await session.start(profile, false)

    assert.deepEqual(outcome, { started: true })
    assert.ok(world.calls.includes('startMihomoStreams'))
  })

  it('reports an unreachable service instead of throwing, so the caller decides what to do', async () => {
    const unavailable = new ServiceAPIError('Service Unavailable', { status: 503 })
    world.launchServiceCore = () => Promise.reject(unavailable)
    const { session } = createSession(async () => [])

    const outcome = await session.start(profile, false)

    assert.deepEqual(outcome, { started: false, error: unavailable })
    assert.ok(!world.calls.includes('startMihomoStreams'))
  })

  it('relaunches with what the connection probe found once the service answers again', async () => {
    const launches: boolean[] = []
    let failFirst = true
    world.launchServiceCore = async (_launched, running) => {
      launches.push(running)
      if (failFirst) {
        failFirst = false
        throw new Error('connect ECONNREFUSED /tmp/sparkle-service.sock')
      }
    }
    world.waitForConnection = async (error) => ({ reachable: true, running: true, error })
    const { session } = createSession(async () => [])

    const outcome = await session.start(profile, false)

    assert.deepEqual(outcome, { started: true })
    assert.deepEqual(launches, [false, true])
  })

  it('rethrows errors that do not mean the service is unavailable', async () => {
    world.launchServiceCore = () =>
      Promise.reject(new ServiceAPIError('bad profile', { status: 400 }))
    const { session } = createSession(async () => [])

    await assert.rejects(session.start(profile, false), /bad profile/)
  })

  it('lets a reconnect resume the core again once start has finished, even after a failure', async () => {
    world.launchServiceCore = () =>
      Promise.reject(new ServiceAPIError('bad profile', { status: 400 }))
    const { session, startCoreCalls } = createSession(async () => [])
    await assert.rejects(session.start(profile, false))

    world.coreStatus = serviceReportsNoCore
    await emitStreamState('connected')

    assert.equal(startCoreCalls(), 1)
  })

  it('does not resume a core while start is still in progress', async () => {
    let finishLaunch: () => void = () => undefined
    world.launchServiceCore = () =>
      new Promise<void>((resolve) => {
        finishLaunch = resolve
      })
    world.coreStatus = serviceReportsNoCore
    const { session, startCoreCalls } = createSession(async () => [])

    const starting = session.start(profile, false)
    await settle()
    await emitStreamState('connected')
    finishLaunch()
    await starting

    assert.equal(startCoreCalls(), 0)
  })
})

describe('service core session stop', () => {
  it('stops a core the session started and releases the channel', async () => {
    let stops = 0
    world.stopServiceCore = async () => {
      stops++
    }
    world.mode = 'elevated'
    const { session } = createSession(async () => [])
    await session.start({}, false)

    await session.stopManagedCore()

    assert.equal(stops, 1)
    assert.ok(world.calls.includes('stopEventStream'))
  })

  it('stops the core in service mode even if this session never started it', async () => {
    let stops = 0
    world.stopServiceCore = async () => {
      stops++
    }
    const { session } = createSession(async () => [])

    await session.stopManagedCore()

    assert.equal(stops, 1)
  })

  it('leaves the service alone when the core is neither managed nor in service mode', async () => {
    let stops = 0
    world.stopServiceCore = async () => {
      stops++
    }
    world.mode = 'elevated'
    const { session } = createSession(async () => [])

    await session.stopManagedCore()

    assert.equal(stops, 0)
    assert.ok(!world.calls.includes('stopEventStream'))
  })

  it('logs a failed stop and still releases the channel', async () => {
    world.stopServiceCore = () => Promise.reject(new Error('service is gone'))
    const { session } = createSession(async () => [])

    await session.stopManagedCore()

    assert.match(world.logs.join(''), /stop service core failed, Error: service is gone/)
    assert.ok(world.calls.includes('stopEventStream'))
  })

  it('suspends the mihomo data streams', () => {
    const { session } = createSession(async () => [])

    session.suspendStreams()

    assert.ok(world.calls.includes('stopMihomoStreams'))
  })
})
