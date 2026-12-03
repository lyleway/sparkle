import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { ServiceCoreEvent } from '../service/serviceEventStreams'
import {
  createSession,
  emitCoreEvent,
  happenedBefore,
  resetWorld,
  world
} from './serviceCoreSessionWorld'

type EventOverrides = Partial<ServiceCoreEvent> & Pick<ServiceCoreEvent, 'type'>

let nextSeq = 1
const coreEvent = (overrides: EventOverrides): ServiceCoreEvent => ({
  seq: nextSeq++,
  time: '2026-12-03T00:00:00Z',
  running: true,
  ...overrides
})

const count = (call: string): number => world.calls.filter((entry) => entry === call).length

/** 事件处理里「数据流启动」是不等待的后台动作，让出几轮事件循环等它落定。 */
async function drain(): Promise<void> {
  for (let round = 0; round < 5; round++) await settle()
}

async function openSession(): Promise<ReturnType<typeof createSession>['session']> {
  const { session } = createSession(async () => [])
  await session.openRecoveryChannel()
  return session
}

beforeEach(() => {
  nextSeq = 1
  resetWorld()
})

afterEach(() => {
  mock.timers.reset()
})

describe('service core session event handling', () => {
  it('forwards log events to the log notifier and does nothing else', async () => {
    await openSession()

    await emitCoreEvent(coreEvent({ type: 'log', message: 'hello' }))

    assert.equal(count('notifyCoreLog'), 1)
    assert.deepEqual(world.logs, [])
    assert.deepEqual(world.sent, [])
  })

  it('handles an event with the same sequence number only once', async () => {
    await openSession()
    const started = coreEvent({ type: 'started', pid: 7 })

    await emitCoreEvent(started)
    await emitCoreEvent({ ...started })

    assert.equal(world.sent.filter((channel) => channel === 'core-status-changed').length, 1)
  })

  it('treats identical events without a sequence number as duplicates, but only back to back', async () => {
    await openSession()
    const exited = { type: 'exited', time: 'a', running: false, pid: 1 } as const
    const stopped = { type: 'stopped', time: 'b', running: false } as const
    const stoppedCount = (): number =>
      world.sent.filter((channel) => channel === 'core-stopped').length

    await emitCoreEvent(exited)
    await emitCoreEvent(exited)
    assert.equal(stoppedCount(), 1)

    await emitCoreEvent(stopped)
    await emitCoreEvent(exited)
    assert.equal(stoppedCount(), 3)
  })

  it('does not mistake events that differ in pid or error for duplicates', async () => {
    await openSession()
    const base = { type: 'exited', time: 'a', running: false } as const

    await emitCoreEvent({ ...base, pid: 1 })
    await emitCoreEvent({ ...base, pid: 2 })
    await emitCoreEvent({ ...base, pid: 2, old_pid: 1 })
    await emitCoreEvent({ ...base, pid: 2, old_pid: 1, error: 'crashed' })

    assert.equal(world.sent.filter((channel) => channel === 'core-stopped').length, 4)
  })

  it('tells the user about a started core and brings up the data streams', async () => {
    await openSession()

    await emitCoreEvent(coreEvent({ type: 'started', pid: 4242 }))
    await drain()

    assert.deepEqual(world.sent, [
      'core-status-changed',
      'core-started',
      'groupsUpdated',
      'rulesUpdated'
    ])
    assert.equal(count('emit:updateTrayMenu'), 1)
    assert.match(world.logs.join(''), /Service core event: started, pid: 4242/)
    assert.equal(count('startMihomoStreams'), 1)
    assert.ok(world.calls.includes('logSource:ws'))
    assert.ok(happenedBefore('refreshClient', 'send:core-started'))
  })

  it('does not start the data streams again while they are already running', async () => {
    await openSession()

    await emitCoreEvent(coreEvent({ type: 'started' }))
    await drain()
    await emitCoreEvent(coreEvent({ type: 'started' }))
    await drain()

    assert.equal(count('startMihomoStreams'), 1)
  })

  it('logs the error of a failed event', async () => {
    await openSession()

    await emitCoreEvent(coreEvent({ type: 'failed', error: 'port in use' }))

    assert.match(world.logs.join(''), /Service core event: failed, error: port in use/)
  })

  it('makes the session the owner of a core that started, so it can stop it outside service mode', async () => {
    world.mode = 'elevated'
    let stops = 0
    world.stopServiceCore = async () => {
      stops++
    }
    const session = await openSession()

    await emitCoreEvent(coreEvent({ type: 'started' }))
    await session.stopManagedCore()

    assert.equal(stops, 1)
  })

  it('shares one in-flight data-stream start between a started event and start()', async () => {
    let release: () => void = () => undefined
    world.startMihomoStreams = () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
    const session = await openSession()

    await emitCoreEvent(coreEvent({ type: 'started' }))
    const starting = session.start({}, false)
    await drain()
    release()
    await starting

    assert.equal(count('startMihomoStreams'), 1)
  })

  it('logs a data-stream start failure instead of throwing from the event handler', async () => {
    world.startMihomoStreams = () => Promise.reject(new Error('controller down'))
    await openSession()

    await emitCoreEvent(coreEvent({ type: 'started' }))
    await drain()

    assert.match(world.logs.join(''), /start service core streams failed, Error: controller down/)
  })
})

describe('service core session takeover and restart', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] })
  })

  for (const type of ['takeover', 'ready'] as const) {
    it(`${type}: announces the core and restarts the data streams after a short delay`, async () => {
      await openSession()

      await emitCoreEvent(coreEvent({ type }))
      assert.equal(count('startMihomoStreams'), 0)
      assert.deepEqual(world.sent, [
        'core-status-changed',
        'core-started',
        'groupsUpdated',
        'rulesUpdated'
      ])
      assert.ok(happenedBefore('refreshClient', 'send:core-started'))

      mock.timers.tick(300)
      await drain()

      assert.equal(count('stopMihomoStreams'), 1)
      assert.equal(count('startMihomoStreams'), 1)
    })
  }

  it('restarts the streams once when events arrive in quick succession', async () => {
    await openSession()

    await emitCoreEvent(coreEvent({ type: 'takeover' }))
    mock.timers.tick(200)
    await emitCoreEvent(coreEvent({ type: 'ready' }))
    mock.timers.tick(299)
    await drain()
    assert.equal(count('startMihomoStreams'), 0)

    mock.timers.tick(1)
    await drain()

    assert.equal(count('startMihomoStreams'), 1)
  })

  it('cancels a pending restart when the streams are suspended', async () => {
    const session = await openSession()
    await emitCoreEvent(coreEvent({ type: 'takeover' }))

    session.suspendStreams()
    mock.timers.tick(300)
    await drain()

    assert.equal(count('startMihomoStreams'), 0)
    assert.equal(count('stopMihomoStreams'), 1)
  })

  it('logs a failed stream restart instead of throwing', async () => {
    world.startMihomoStreams = () => Promise.reject(new Error('controller down'))
    await openSession()
    await emitCoreEvent(coreEvent({ type: 'takeover' }))

    mock.timers.tick(300)
    await drain()

    assert.match(world.logs.join(''), /restart service core streams failed, Error: controller down/)
  })
})

describe('service core session when the controller client cannot be refreshed', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] })
    world.refreshControllerClient = () => Promise.reject(new Error('config unreadable'))
  })

  for (const type of ['started', 'takeover', 'ready'] as const) {
    it(`${type}: still announces the core to the user`, async () => {
      await openSession()

      await emitCoreEvent(coreEvent({ type }))

      assert.ok(world.sent.includes('core-started'))
      assert.ok(count('refreshClient') >= 1)
    })
  }

  it('still brings up the data streams of a started core', async () => {
    await openSession()

    await emitCoreEvent(coreEvent({ type: 'started' }))
    await drain()

    assert.equal(count('startMihomoStreams'), 1)
    assert.ok(world.calls.includes('logSource:ws'))
  })

  it('still restarts the data streams after a takeover', async () => {
    await openSession()
    await emitCoreEvent(coreEvent({ type: 'takeover' }))

    mock.timers.tick(300)
    await drain()

    assert.equal(count('startMihomoStreams'), 1)
  })
})

describe('service core session stop-type events', () => {
  const cases = [
    { type: 'exited', reload: false, keepsOwnership: true },
    { type: 'failed', reload: false, keepsOwnership: false },
    { type: 'restart_failed', reload: true, keepsOwnership: false }
  ] as const

  for (const { type, reload, keepsOwnership } of cases) {
    it(`${type}: stops the data streams and tells the user the core stopped`, async () => {
      world.mode = 'elevated'
      let stops = 0
      world.stopServiceCore = async () => {
        stops++
      }
      const session = await openSession()
      await emitCoreEvent(coreEvent({ type: 'started' }))
      await drain()
      world.sent = []
      world.calls = []

      await emitCoreEvent(coreEvent({ type }))
      await session.stopManagedCore()

      assert.equal(count('stopMihomoStreams'), 1)
      assert.ok(world.calls.includes('logSource:out'))
      assert.ok(world.sent.includes('core-stopped'))
      assert.equal(world.sent.includes('reload'), reload)
      assert.equal(stops, keepsOwnership ? 1 : 0)
    })
  }

  it('stopped: releases ownership and lets the next started event bring the streams up again', async () => {
    world.mode = 'elevated'
    let stops = 0
    world.stopServiceCore = async () => {
      stops++
    }
    const session = await openSession()
    await emitCoreEvent(coreEvent({ type: 'started' }))
    await drain()

    await emitCoreEvent(coreEvent({ type: 'stopped' }))
    assert.ok(world.sent.includes('core-stopped'))
    await session.stopManagedCore()
    assert.equal(stops, 0)

    await emitCoreEvent(coreEvent({ type: 'started' }))
    await drain()
    assert.equal(count('startMihomoStreams'), 2)
  })
})
