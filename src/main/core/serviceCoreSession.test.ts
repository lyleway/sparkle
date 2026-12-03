import assert from 'node:assert/strict'
import { beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { ServiceAPIError } from '../service/serviceErrors'

type StreamState = 'connected' | 'disconnected'
type StreamStateHandler = (state: StreamState) => void | Promise<void>
type ProbeResult =
  | { reachable: true; running: boolean; error: unknown }
  | { reachable: false; running: false; error: unknown }

const world: {
  mode: 'service' | 'elevated' | undefined
  coreStatus: () => Promise<unknown>
  stopServiceCore: () => Promise<unknown>
  launchServiceCore: (profile: unknown, running: boolean) => Promise<void>
  waitForConnection: (error: unknown) => Promise<ProbeResult>
  logs: string[]
  sent: string[]
  calls: string[]
  eventHandlers: Set<unknown>
  streamHandlers: Set<StreamStateHandler>
  unsubscribed: string[]
} = {
  mode: 'service',
  coreStatus: async () => ({}),
  stopServiceCore: async () => ({}),
  launchServiceCore: async () => undefined,
  waitForConnection: async (error) => ({ reachable: false, running: false, error }),
  logs: [],
  sent: [],
  calls: [],
  eventHandlers: new Set(),
  streamHandlers: new Set(),
  unsubscribed: []
}

let moduleMocked = false

function loadModule(): typeof import('./serviceCoreSession') {
  if (!moduleMocked) {
    mock.module('electron', { exports: { ipcMain: { emit: () => true } } })
    mock.module('..', {
      exports: {
        mainWindow: { webContents: { send: (channel: string) => world.sent.push(channel) } }
      }
    })
    mock.module('../config', {
      exports: { getAppConfig: async () => ({ corePermissionMode: world.mode }) }
    })
    mock.module('../service/api', {
      exports: {
        getCoreStatus: () => world.coreStatus(),
        stopCore: () => world.stopServiceCore()
      }
    })
    mock.module('../service/serviceEventStreams', {
      exports: {
        startServiceCoreEventStream: async () => {
          world.calls.push('startEventStream')
        },
        stopServiceCoreEventStream: () => {
          world.calls.push('stopEventStream')
        },
        subscribeServiceCoreEvents: (handler: unknown) => {
          world.eventHandlers.add(handler)
          world.calls.push('subscribeEvents')
          return () => {
            world.eventHandlers.delete(handler)
            world.unsubscribed.push('events')
          }
        },
        subscribeServiceCoreEventStream: (handler: StreamStateHandler) => {
          world.streamHandlers.add(handler)
          world.calls.push('subscribeStreamState')
          return () => {
            world.streamHandlers.delete(handler)
            world.unsubscribed.push('streamState')
          }
        }
      }
    })
    mock.module('../utils/delay', { exports: { delay: async () => undefined } })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string) => {
          world.logs.push(line)
        },
        setMihomoLogSource: (source: string) => {
          world.calls.push(`logSource:${source}`)
        }
      }
    })
    mock.module('./coreInitialization', {
      exports: {
        startMihomoApiStreams: async () => {
          world.calls.push('startMihomoStreams')
        },
        stopMihomoApiStreams: () => {
          world.calls.push('stopMihomoStreams')
        }
      }
    })
    mock.module('./coreLogNotifications', { exports: { notifyCoreLog: () => undefined } })
    mock.module('./mihomoApi', { exports: { getAxios: async () => undefined } })
    mock.module('./serviceCoreLauncher', {
      exports: {
        launchServiceCore: (profile: unknown, running: boolean) =>
          world.launchServiceCore(profile, running),
        waitForServiceCoreConnection: (error: unknown) => world.waitForConnection(error)
      }
    })
    moduleMocked = true
  }
  delete require.cache[require.resolve('./serviceCoreSession')]
  return require('./serviceCoreSession')
}

/** 模拟事件流连上/断开：把状态派发给当前所有订阅者，和真实派发器一样逐个等待。 */
async function emitStreamState(state: StreamState): Promise<void> {
  for (const handler of [...world.streamHandlers]) {
    await handler(state)
  }
}

function createSession(startCore: () => Promise<Promise<void>[]>): {
  session: ReturnType<ReturnType<typeof loadModule>['createServiceCoreSession']>
  startCoreCalls: () => number
} {
  let calls = 0
  const { createServiceCoreSession } = loadModule()
  const session = createServiceCoreSession({
    startCore: () => {
      calls++
      return startCore()
    }
  })
  return { session, startCoreCalls: () => calls }
}

const serviceReportsNoCore = (): Promise<never> =>
  Promise.reject(new ServiceAPIError('进程未运行', { status: 500 }))

beforeEach(() => {
  world.mode = 'service'
  world.coreStatus = async () => ({})
  world.stopServiceCore = async () => ({})
  world.launchServiceCore = async () => undefined
  world.waitForConnection = async (error) => ({ reachable: false, running: false, error })
  world.logs = []
  world.sent = []
  world.calls = []
  world.eventHandlers = new Set()
  world.streamHandlers = new Set()
  world.unsubscribed = []
})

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
