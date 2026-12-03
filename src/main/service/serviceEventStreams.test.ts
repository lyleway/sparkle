import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startFakeService } from '../../../scripts/testing/fakeSparkleService'
import type { FakeService, ServiceResponder } from '../../../scripts/testing/fakeSparkleService'
import { KeyManager } from './key'

type StreamsModule = typeof import('./serviceEventStreams')
type AuthModule = typeof import('./serviceAuth')

const world: { socketPath: string; signals: unknown[]; logs: string[] } = {
  socketPath: '',
  signals: [],
  logs: []
}

let moduleMocked = false
let fake: FakeService
let streams: StreamsModule
let auth: AuthModule
let keyManager: KeyManager

/** 每个用例拿全新的模块实例：事件流与鉴权都带进程级状态（连接、重连定时器、密钥）。 */
function loadFresh(): void {
  if (!moduleMocked) {
    mock.module('../utils/dirs', { exports: { serviceIpcPath: () => world.socketPath } })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string) => {
          world.logs.push(line)
        }
      }
    })
    mock.module('./serviceAvailability', {
      exports: {
        scheduleServiceUnavailableFallback: (trigger: unknown) => world.signals.push(trigger)
      }
    })
    moduleMocked = true
  }
  delete require.cache[require.resolve('./serviceAuth')]
  delete require.cache[require.resolve('./serviceEventStreams')]
  auth = require('./serviceAuth')
  streams = require('./serviceEventStreams')
}

async function startService(responder?: ServiceResponder): Promise<void> {
  fake = await startFakeService(responder)
  world.socketPath = fake.socketPath
  keyManager = new KeyManager()
  keyManager.setKeyPair(fake.keyPair.publicKey, fake.keyPair.privateKey, fake.keyPair.keyId)
}

async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 20_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    assert.ok(Date.now() < deadline, `等待超时：${description}`)
    await sleep(10)
  }
}

const event = { type: 'started', time: '2026-12-03T00:00:00Z', running: true, pid: 7 } as const
const sysproxyEvent = { type: 'guard_changed', time: '2026-12-03T00:00:00Z', guard: true } as const

beforeEach(() => {
  world.signals = []
  world.logs = []
  loadFresh()
})

afterEach(async () => {
  streams.stopServiceCoreEventStream()
  streams.stopServiceSysproxyEventStream()
  await fake?.close()
})

describe('内核事件流', () => {
  it('带签名握手；连上后通知订阅者，事件按 JSON 派发给全部订阅者', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    const states: string[] = []
    const first: unknown[] = []
    const second: unknown[] = []
    streams.subscribeServiceCoreEventStream((state) => {
      states.push(state)
    })
    streams.subscribeServiceCoreEvents((received) => {
      first.push(received)
    })
    streams.subscribeServiceCoreEvents(async (received) => {
      second.push(received)
    })

    await streams.startServiceCoreEventStream()
    await waitFor(() => fake.sockets.length === 1, '握手完成')
    fake.sockets[0].send(JSON.stringify(event))
    await waitFor(() => first.length === 1 && second.length === 1, '事件派发')

    assert.equal(fake.requests[0].path, '/core/events')
    assert.equal(fake.requests[0].signatureValid, true)
    assert.deepEqual(states, ['connected'])
    assert.deepEqual(first, [event])
    assert.deepEqual(second, [event])
    assert.deepEqual(world.signals, [])
  })

  it('订阅者抛错只记日志，不影响其他订阅者与后续事件', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    const received: unknown[] = []
    streams.subscribeServiceCoreEvents(() => {
      throw new Error('handler boom')
    })
    streams.subscribeServiceCoreEvents((next) => {
      received.push(next)
    })

    await streams.startServiceCoreEventStream()
    await waitFor(() => fake.sockets.length === 1, '握手完成')
    fake.sockets[0].send(JSON.stringify(event))
    fake.sockets[0].send(JSON.stringify({ ...event, pid: 8 }))
    await waitFor(() => received.length === 2, '两条事件都送达')

    assert.ok(
      world.logs.some((line) => line.includes('core event handler failed, Error: handler boom'))
    )
  })

  it('取消订阅后不再收到事件与状态', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    const events: unknown[] = []
    const states: string[] = []
    const stopEvents = streams.subscribeServiceCoreEvents((next) => {
      events.push(next)
    })
    const stopStates = streams.subscribeServiceCoreEventStream((state) => {
      states.push(state)
    })
    stopEvents()
    stopStates()

    await streams.startServiceCoreEventStream()
    await waitFor(() => fake.sockets.length === 1, '握手完成')
    fake.sockets[0].send(JSON.stringify(event))
    await sleep(50)

    assert.deepEqual(events, [])
    assert.deepEqual(states, [])
  })

  it('无法解析的消息只记日志，流不受影响，下一条有效消息照常送达', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    const received: unknown[] = []
    streams.subscribeServiceCoreEvents((next) => {
      received.push(next)
    })

    await streams.startServiceCoreEventStream()
    await waitFor(() => fake.sockets.length === 1, '握手完成')
    fake.sockets[0].send('not json')
    fake.sockets[0].send(JSON.stringify(event))
    await waitFor(() => received.length === 1, '有效消息送达')

    assert.ok(world.logs.some((line) => line.includes('handle core event failed')))
  })

  it('已连接或连接中再次启动是空操作：不会建第二条连接', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)

    await Promise.all([
      streams.startServiceCoreEventStream(),
      streams.startServiceCoreEventStream()
    ])
    await streams.startServiceCoreEventStream()

    assert.equal(fake.requests.filter((request) => request.path === '/core/events').length, 1)
  })

  it('服务端断开：通知 disconnected、向触发层上报信号，约 1 秒后自动重连', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    const states: string[] = []
    streams.subscribeServiceCoreEventStream((state) => {
      states.push(state)
    })
    await streams.startServiceCoreEventStream()
    await waitFor(() => fake.sockets.length === 1, '首次握手')

    fake.sockets[0].terminate()
    await waitFor(() => states.includes('disconnected'), '感知断开')

    assert.equal(world.signals.length, 1)
    assert.match(String(world.signals[0]), /core events websocket disconnected/)
    await waitFor(() => states.filter((state) => state === 'connected').length === 2, '自动重连')
    assert.equal(fake.sockets.length, 1)
  })

  it('握手被服务拒绝：启动不抛错，错误记日志并上报信号', async () => {
    await startService((request) =>
      request.path === '/core/events' ? { statusCode: 503 } : { statusCode: 200 }
    )
    auth.setServiceKeyManager(keyManager)

    await streams.startServiceCoreEventStream()

    assert.ok(world.signals.length >= 1)
    assert.ok(world.logs.some((line) => line.includes('core events ws error')))
    assert.equal(fake.sockets.length, 0)
  })

  it('服务不在（连不上 socket）：启动不抛错，错误记日志并上报信号', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    await fake.close()

    await streams.startServiceCoreEventStream()

    assert.ok(world.signals.length >= 1)
    assert.ok(world.logs.some((line) => line.includes('core events ws error')))
  })

  it('没有鉴权密钥时创建连接失败：记日志、上报、安排重连；密钥就绪后自动连上', async () => {
    await startService()

    await streams.startServiceCoreEventStream()

    assert.ok(world.logs.some((line) => line.includes('create core events ws failed')))
    assert.equal(world.signals.length, 1)
    auth.setServiceKeyManager(keyManager)
    await waitFor(() => fake.sockets.length === 1, '重连成功')
  })

  it('主动停止：不重连、不上报信号', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    await streams.startServiceCoreEventStream()
    await waitFor(() => fake.sockets.length === 1, '握手完成')

    streams.stopServiceCoreEventStream()
    await sleep(1300)

    assert.equal(fake.requests.length, 1)
    assert.deepEqual(world.signals, [])
  })

  it('握手还没完成时主动停止，不会让进程因未处理的 error 事件崩溃', async () => {
    await startService((request) =>
      request.path === '/core/events' ? { statusCode: 200, delayMs: 'never' } : { statusCode: 200 }
    )
    auth.setServiceKeyManager(keyManager)
    const uncaught: Error[] = []
    const record = (error: Error): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', record)

    try {
      const starting = streams.startServiceCoreEventStream()
      await waitFor(() => fake.requests.length === 1, '服务收到握手请求')
      streams.stopServiceCoreEventStream()
      await sleep(50)
      await starting
    } finally {
      process.off('uncaughtException', record)
    }

    assert.deepEqual(uncaught, [])
  })
})

describe('系统代理事件流', () => {
  it('带签名握手并派发事件；取消订阅后不再收到', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    const received: unknown[] = []
    const stopListening = streams.subscribeServiceSysproxyEvents((next) => {
      received.push(next)
    })
    streams.subscribeServiceSysproxyEvents(() => {
      throw new Error('sysproxy handler boom')
    })

    await streams.startServiceSysproxyEventStream()
    await waitFor(() => fake.sockets.length === 1, '握手完成')
    fake.sockets[0].send(JSON.stringify(sysproxyEvent))
    await waitFor(() => received.length === 1, '事件派发')
    stopListening()
    fake.sockets[0].send(JSON.stringify(sysproxyEvent))
    await sleep(50)

    assert.equal(fake.requests[0].path, '/sysproxy/events')
    assert.equal(fake.requests[0].signatureValid, true)
    assert.deepEqual(received, [sysproxyEvent])
    assert.ok(world.logs.some((line) => line.includes('sysproxy event handler failed')))
  })

  it('无法解析的消息只记日志', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)

    await streams.startServiceSysproxyEventStream()
    await waitFor(() => fake.sockets.length === 1, '握手完成')
    fake.sockets[0].send('not json')
    await waitFor(
      () => world.logs.some((line) => line.includes('handle sysproxy event failed')),
      '解析失败记日志'
    )
  })

  it('已连接再次启动是空操作', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)

    await streams.startServiceSysproxyEventStream()
    await streams.startServiceSysproxyEventStream()

    assert.equal(fake.requests.length, 1)
  })

  it('服务端断开：向触发层上报信号并约 1 秒后自动重连', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    await streams.startServiceSysproxyEventStream()
    await waitFor(() => fake.sockets.length === 1, '首次握手')

    fake.sockets[0].terminate()
    await waitFor(() => world.signals.length === 1, '上报断开信号')
    assert.match(String(world.signals[0]), /sysproxy events websocket disconnected/)
    await waitFor(() => fake.sockets.length === 1, '自动重连')
  })

  it('握手被拒或服务不在：启动不抛错，记日志并上报', async () => {
    await startService((request) =>
      request.path === '/sysproxy/events' ? { statusCode: 503 } : { statusCode: 200 }
    )
    auth.setServiceKeyManager(keyManager)

    await streams.startServiceSysproxyEventStream()

    assert.ok(world.signals.length >= 1)
    assert.ok(world.logs.some((line) => line.includes('sysproxy events ws error')))
  })

  it('没有鉴权密钥时创建连接失败：记日志、上报、安排重连；密钥就绪后自动连上', async () => {
    await startService()

    await streams.startServiceSysproxyEventStream()

    assert.ok(world.logs.some((line) => line.includes('create sysproxy events ws failed')))
    assert.equal(world.signals.length, 1)
    auth.setServiceKeyManager(keyManager)
    await waitFor(() => fake.sockets.length === 1, '重连成功')
  })

  it('主动停止：不重连、不上报信号', async () => {
    await startService()
    auth.setServiceKeyManager(keyManager)
    await streams.startServiceSysproxyEventStream()
    await waitFor(() => fake.sockets.length === 1, '握手完成')

    streams.stopServiceSysproxyEventStream()
    await sleep(1300)

    assert.equal(fake.requests.length, 1)
    assert.deepEqual(world.signals, [])
  })

  it('握手还没完成时主动停止，不会让进程因未处理的 error 事件崩溃', async () => {
    await startService((request) =>
      request.path === '/sysproxy/events'
        ? { statusCode: 200, delayMs: 'never' }
        : { statusCode: 200 }
    )
    auth.setServiceKeyManager(keyManager)
    const uncaught: Error[] = []
    const record = (error: Error): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', record)

    try {
      const starting = streams.startServiceSysproxyEventStream()
      await waitFor(() => fake.requests.length === 1, '服务收到握手请求')
      streams.stopServiceSysproxyEventStream()
      await sleep(50)
      await starting
    } finally {
      process.off('uncaughtException', record)
    }

    assert.deepEqual(uncaught, [])
  })
})
