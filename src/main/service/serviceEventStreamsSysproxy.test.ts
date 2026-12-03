import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  auth,
  fake,
  keyManager,
  loadFresh,
  startService,
  stopService,
  streams,
  sysproxyEvent,
  waitFor,
  watchUnhandledRejections,
  world
} from './serviceEventStreamsWorld'

beforeEach(loadFresh)
afterEach(stopService)

describe('系统代理事件流', () => {
  it('带签名握手并派发事件；取消订阅后不再收到', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    const received: unknown[] = []
    const stopListening = streams().subscribeServiceSysproxyEvents((next) => {
      received.push(next)
    })
    streams().subscribeServiceSysproxyEvents(() => {
      throw new Error('sysproxy handler boom')
    })

    await streams().startServiceSysproxyEventStream()
    await waitFor(() => fake().sockets.length === 1, '握手完成')
    fake().sockets[0].send(JSON.stringify(sysproxyEvent))
    await waitFor(() => received.length === 1, '事件派发')
    stopListening()
    fake().sockets[0].send(JSON.stringify(sysproxyEvent))
    await sleep(50)

    assert.equal(fake().requests[0].path, '/sysproxy/events')
    assert.equal(fake().requests[0].signatureValid, true)
    assert.deepEqual(received, [sysproxyEvent])
    assert.ok(world.logs.some((line) => line.includes('sysproxy event handler failed')))
  })

  it('无法解析的消息只记日志', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())

    await streams().startServiceSysproxyEventStream()
    await waitFor(() => fake().sockets.length === 1, '握手完成')
    fake().sockets[0].send('not json')
    await waitFor(
      () => world.logs.some((line) => line.includes('handle sysproxy event failed')),
      '解析失败记日志'
    )
  })

  it('已连接再次启动是空操作', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())

    await streams().startServiceSysproxyEventStream()
    await streams().startServiceSysproxyEventStream()

    assert.equal(fake().requests.length, 1)
  })

  it('服务端断开：向触发层上报信号并约 1 秒后自动重连', async () => {
    await startService()
    auth().setServiceKeyManager(keyManager())
    await streams().startServiceSysproxyEventStream()
    await waitFor(() => fake().sockets.length === 1, '首次握手')

    fake().sockets[0].terminate()
    await waitFor(() => world.signals.length === 1, '上报断开信号')
    assert.match(String(world.signals[0]), /sysproxy events websocket disconnected/)
    await waitFor(() => fake().sockets.length === 1, '自动重连')
  })

  it('握手被拒或服务不在：启动不抛错，记日志并上报', async () => {
    await startService((request) =>
      request.path === '/sysproxy/events' ? { statusCode: 503 } : { statusCode: 200 }
    )
    auth().setServiceKeyManager(keyManager())

    await streams().startServiceSysproxyEventStream()

    assert.ok(world.signals.length >= 1)
    assert.ok(world.logs.some((line) => line.includes('sysproxy events ws error')))
  })

  it('没有鉴权密钥时创建连接失败：记日志、上报、安排重连；密钥就绪后自动连上', async () => {
    await startService()

    await streams().startServiceSysproxyEventStream()

    assert.ok(world.logs.some((line) => line.includes('create sysproxy events ws failed')))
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
      await streams().startServiceSysproxyEventStream()
      await waitFor(
        () =>
          world.logs.some((line) =>
            line.includes('reconnect sysproxy events ws failed, Error: trigger layer down')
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
    await streams().startServiceSysproxyEventStream()
    await waitFor(() => fake().sockets.length === 1, '握手完成')

    streams().stopServiceSysproxyEventStream()
    await sleep(1300)

    assert.equal(fake().requests.length, 1)
    assert.deepEqual(world.signals, [])
  })

  it('握手还没完成时主动停止，不会让进程因未处理的 error 事件崩溃', async () => {
    await startService((request) =>
      request.path === '/sysproxy/events'
        ? { statusCode: 200, delayMs: 'never' }
        : { statusCode: 200 }
    )
    auth().setServiceKeyManager(keyManager())
    const uncaught: Error[] = []
    const record = (error: Error): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', record)

    try {
      const starting = streams().startServiceSysproxyEventStream()
      await waitFor(() => fake().requests.length === 1, '服务收到握手请求')
      streams().stopServiceSysproxyEventStream()
      await sleep(50)
      await starting
    } finally {
      process.off('uncaughtException', record)
    }

    assert.deepEqual(uncaught, [])
  })
})
