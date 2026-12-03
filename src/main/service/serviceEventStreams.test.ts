import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  auth,
  event,
  fake,
  keyManager,
  loadFresh,
  startService,
  stopService,
  streams,
  waitFor,
  watchUnhandledRejections,
  world
} from './serviceEventStreamsWorld'

beforeEach(loadFresh)
afterEach(stopService)

describe('内核事件流', () => {
  it('带签名握手；连上后通知订阅者，事件按 JSON 派发给全部订阅者', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    const states: string[] = []
    const first: unknown[] = []
    const second: unknown[] = []
    streams().subscribeServiceCoreEventStream((state) => {
      states.push(state)
    })
    streams().subscribeServiceCoreEvents((received) => {
      first.push(received)
    })
    streams().subscribeServiceCoreEvents(async (received) => {
      second.push(received)
    })

    await streams().startServiceCoreEventStream()
    await waitFor(() => fake().sockets.length === 1, '握手完成')
    fake().sockets[0].send(JSON.stringify(event))
    await waitFor(() => first.length === 1 && second.length === 1, '事件派发')

    assert.equal(fake().requests[0].path, '/core/events')
    assert.equal(fake().requests[0].signatureValid, true)
    assert.deepEqual(states, ['connected'])
    assert.deepEqual(first, [event])
    assert.deepEqual(second, [event])
    assert.deepEqual(world.signals, [])
  })

  it('订阅者抛错只记日志，不影响其他订阅者与后续事件', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    const received: unknown[] = []
    streams().subscribeServiceCoreEvents(() => {
      throw new Error('handler boom')
    })
    streams().subscribeServiceCoreEvents((next) => {
      received.push(next)
    })

    await streams().startServiceCoreEventStream()
    await waitFor(() => fake().sockets.length === 1, '握手完成')
    fake().sockets[0].send(JSON.stringify(event))
    fake().sockets[0].send(JSON.stringify({ ...event, pid: 8 }))
    await waitFor(() => received.length === 2, '两条事件都送达')

    assert.ok(
      world.logs.some((line) => line.includes('core event handler failed, Error: handler boom'))
    )
  })

  it('状态订阅者抛错只记日志，不影响其他状态订阅者，也不留下未处理的拒绝', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    const states: string[] = []
    streams().subscribeServiceCoreEventStream(() => {
      throw new Error('state boom')
    })
    streams().subscribeServiceCoreEventStream((state) => {
      states.push(state)
    })
    const unhandled = watchUnhandledRejections()

    try {
      await streams().startServiceCoreEventStream()
      await waitFor(() => states.length === 1, '连上后通知状态')
      fake().sockets[0].terminate()
      await waitFor(() => states.length === 2, '断开后通知状态')
      await sleep(20)
    } finally {
      unhandled.stop()
    }

    assert.deepEqual(states, ['connected', 'disconnected'])
    assert.ok(
      world.logs.some((line) =>
        line.includes('core event stream state handler failed, Error: state boom')
      )
    )
    assert.deepEqual(unhandled.reasons, [])
  })

  it('取消订阅后不再收到事件与状态', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    const events: unknown[] = []
    const states: string[] = []
    const stopEvents = streams().subscribeServiceCoreEvents((next) => {
      events.push(next)
    })
    const stopStates = streams().subscribeServiceCoreEventStream((state) => {
      states.push(state)
    })
    stopEvents()
    stopStates()

    await streams().startServiceCoreEventStream()
    await waitFor(() => fake().sockets.length === 1, '握手完成')
    fake().sockets[0].send(JSON.stringify(event))
    await sleep(50)

    assert.deepEqual(events, [])
    assert.deepEqual(states, [])
  })

  it('无法解析的消息只记日志，流不受影响，下一条有效消息照常送达', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    const received: unknown[] = []
    streams().subscribeServiceCoreEvents((next) => {
      received.push(next)
    })

    await streams().startServiceCoreEventStream()
    await waitFor(() => fake().sockets.length === 1, '握手完成')
    fake().sockets[0].send('not json')
    fake().sockets[0].send(JSON.stringify(event))
    await waitFor(() => received.length === 1, '有效消息送达')

    assert.ok(world.logs.some((line) => line.includes('handle core event failed')))
  })

  it('已连接或连接中再次启动是空操作：不会建第二条连接', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())

    await Promise.all([
      streams().startServiceCoreEventStream(),
      streams().startServiceCoreEventStream()
    ])
    await streams().startServiceCoreEventStream()

    assert.equal(fake().requests.filter((request) => request.path === '/core/events').length, 1)
  })

  it('服务端断开：通知 disconnected、向触发层上报信号，约 1 秒后自动重连', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    const states: string[] = []
    streams().subscribeServiceCoreEventStream((state) => {
      states.push(state)
    })
    await streams().startServiceCoreEventStream()
    await waitFor(() => fake().sockets.length === 1, '首次握手')

    fake().sockets[0].terminate()
    await waitFor(() => states.includes('disconnected'), '感知断开')

    assert.equal(world.signals.length, 1)
    assert.match(String(world.signals[0]), /core events websocket disconnected/)
    await waitFor(() => states.filter((state) => state === 'connected').length === 2, '自动重连')
    assert.equal(fake().sockets.length, 1)
  })

  it('握手被服务拒绝：启动不抛错，错误记日志并上报信号', async () => {
    await startService((request) =>
      request.path === '/core/events' ? { statusCode: 503 } : { statusCode: 200 }
    )
    auth().setServiceKeyManager(keyManager())

    await streams().startServiceCoreEventStream()

    assert.ok(world.signals.length >= 1)
    assert.ok(world.logs.some((line) => line.includes('core events ws error')))
    assert.equal(fake().sockets.length, 0)
  })

  it('服务不在（连不上 socket）：启动不抛错，错误记日志并上报信号', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    await fake().close()

    await streams().startServiceCoreEventStream()

    assert.ok(world.signals.length >= 1)
    assert.ok(world.logs.some((line) => line.includes('core events ws error')))
  })

  it('没有鉴权密钥时创建连接失败：记日志、上报、安排重连；密钥就绪后自动连上', async () => {
    await startService()

    await streams().startServiceCoreEventStream()

    assert.ok(world.logs.some((line) => line.includes('create core events ws failed')))
    assert.equal(world.signals.length, 1)
    auth().setServiceKeyManager(keyManager())
    await waitFor(() => fake().sockets.length === 1, '重连成功')
  })

  it('重连时触发层抛错：只记日志，不留下未处理的拒绝', async () => {
    await startService()
    world.onSignal = () => {
      if (world.signals.length > 1) throw new Error('trigger layer down')
    }
    const unhandled = watchUnhandledRejections()

    try {
      await streams().startServiceCoreEventStream()
      await waitFor(
        () =>
          world.logs.some((line) =>
            line.includes('reconnect core events ws failed, Error: trigger layer down')
          ),
        '重连失败被记录'
      )
      await sleep(20)
    } finally {
      unhandled.stop()
    }

    assert.deepEqual(unhandled.reasons, [])
  })

  it('主动停止：不重连、不上报信号', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    await streams().startServiceCoreEventStream()
    await waitFor(() => fake().sockets.length === 1, '握手完成')

    streams().stopServiceCoreEventStream()
    await sleep(1300)

    assert.equal(fake().requests.length, 1)
    assert.deepEqual(world.signals, [])
  })

  it('握手还没完成时主动停止，不会让进程因未处理的 error 事件崩溃', async () => {
    await startService((request) =>
      request.path === '/core/events' ? { statusCode: 200, delayMs: 'never' } : { statusCode: 200 }
    )
    auth().setServiceKeyManager(keyManager())
    const uncaught: Error[] = []
    const record = (error: Error): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', record)

    try {
      const starting = streams().startServiceCoreEventStream()
      await waitFor(() => fake().requests.length === 1, '服务收到握手请求')
      streams().stopServiceCoreEventStream()
      await sleep(50)
      await starting
    } finally {
      process.off('uncaughtException', record)
    }

    assert.deepEqual(uncaught, [])
  })
})
