import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { startFakeService } from '../../../scripts/testing/fakeSparkleService'
import type { FakeService, ServiceReply } from '../../../scripts/testing/fakeSparkleService'
import { KeyManager } from './key'
import { ServiceAPIError } from './serviceErrors'

type ApiModule = typeof import('./api')

const world: { socketPath: string; signals: unknown[] } = { socketPath: '', signals: [] }

let moduleMocked = false

function loadApi(): ApiModule {
  if (!moduleMocked) {
    mock.module('../utils/dirs', { exports: { serviceIpcPath: () => world.socketPath } })
    mock.module('./serviceAvailability', {
      exports: {
        scheduleServiceUnavailableFallback: (trigger: unknown) => world.signals.push(trigger)
      }
    })
    moduleMocked = true
  }
  delete require.cache[require.resolve('./api')]
  return require('./api')
}

let fake: FakeService
let reply: ServiceReply = { statusCode: 200, body: '{}' }
let api: ApiModule

beforeEach(async () => {
  reply = { statusCode: 200, body: '{}' }
  world.signals = []
  fake = await startFakeService(() => reply)
  world.socketPath = fake.socketPath
  const keyManager = new KeyManager()
  keyManager.setKeyPair(fake.keyPair.publicKey, fake.keyPair.privateKey, fake.keyPair.keyId)
  api = loadApi()
  api.initServiceAPI(keyManager)
})

afterEach(async () => {
  await fake.close()
})

const lastRequest = (): (typeof fake.requests)[number] => fake.requests[fake.requests.length - 1]

describe('REST 封装：方法、路径、请求体与签名', () => {
  const cases: Array<{
    name: string
    call: () => Promise<unknown>
    method: string
    path: string
    body?: unknown
  }> = [
    { name: 'ping', call: () => api.ping(), method: 'GET', path: '/ping' },
    { name: 'test', call: () => api.test(), method: 'GET', path: '/test' },
    { name: 'getCoreStatus', call: () => api.getCoreStatus(), method: 'GET', path: '/core' },
    {
      name: 'startCore',
      call: () => api.startCore({ core_path: '/core', args: ['-d', 'dir'] }),
      method: 'POST',
      path: '/core/start',
      body: { core_path: '/core', args: ['-d', 'dir'] }
    },
    { name: 'stopCore', call: () => api.stopCore(), method: 'POST', path: '/core/stop' },
    {
      name: 'restartCore',
      call: () => api.restartCore({ log_path: '/log' }),
      method: 'POST',
      path: '/core/restart',
      body: { log_path: '/log' }
    },
    {
      name: 'patchCoreProfile',
      call: () => api.patchCoreProfile({ save_logs: false }),
      method: 'PATCH',
      path: '/core/profile',
      body: { save_logs: false }
    },
    {
      name: 'setPac',
      call: () => api.setPac('http://pac', 'en0', true, false, true),
      method: 'POST',
      path: '/sysproxy/pac',
      body: {
        url: 'http://pac',
        device: 'en0',
        only_active_device: true,
        use_registry: false,
        guard: true
      }
    },
    {
      name: 'setProxy',
      call: () => api.setProxy('127.0.0.1:7890', 'localhost', 'en0', false, undefined, true),
      method: 'POST',
      path: '/sysproxy/proxy',
      body: {
        server: '127.0.0.1:7890',
        bypass: 'localhost',
        device: 'en0',
        only_active_device: false,
        guard: true
      }
    },
    {
      name: 'disableProxy',
      call: () => api.disableProxy('en0', true, false),
      method: 'POST',
      path: '/sysproxy/disable',
      body: { device: 'en0', only_active_device: true, use_registry: false }
    },
    {
      name: 'setSysDns',
      call: () => api.setSysDns('en0', ['223.5.5.5']),
      method: 'POST',
      path: '/sys/dns/set',
      body: { servers: ['223.5.5.5'], device: 'en0' }
    }
  ]

  for (const { name, call, method, path, body } of cases) {
    it(`${name} 发出已签名的 ${method} ${path}`, async () => {
      await call()

      const request = lastRequest()
      assert.equal(request.method, method)
      assert.equal(request.path, path)
      assert.equal(request.signatureValid, true)
      if (body === undefined) {
        assert.equal(request.body.length, 0)
      } else {
        assert.deepEqual(JSON.parse(request.body.toString()), body)
      }
    })
  }

  it('成功时返回响应体本身，不带 axios 的响应包装', async () => {
    reply = { statusCode: 200, body: '{"running":true}' }

    assert.deepEqual(await api.getCoreStatus(), { running: true })
  })

  it('createSignedServiceAxios 创建的实例同样签名、同样解包、同样上报信号', async () => {
    const instance = api.createSignedServiceAxios()

    assert.deepEqual(await instance.get('/anything'), {})
    assert.equal(lastRequest().signatureValid, true)
    assert.equal(world.signals.length, 0)

    reply = { statusCode: 503, body: '{"message":"busy"}' }
    await assert.rejects(instance.get('/anything'), { name: 'ServiceAPIError', status: 503 })
    assert.equal(world.signals.length, 1)
  })

  it('初始化之前使用会明确报错，而不是在 undefined 上崩溃', async () => {
    const uninitialized = loadApi()

    assert.throws(() => uninitialized.getServiceAxios(), /服务 API 未初始化/)
    await assert.rejects(uninitialized.ping(), /服务 API 未初始化/)
  })
})

describe('响应拦截器：失败翻成 ServiceAPIError，并按信号分类上报', () => {
  for (const status of [401, 403, 409, 503]) {
    it(`${status} 带错误体：翻成带状态码与服务端消息的错误，并上报一次信号`, async () => {
      reply = { statusCode: status, body: '{"message":"service says no"}' }

      await assert.rejects(api.getCoreStatus(), (error: unknown) => {
        assert.ok(error instanceof ServiceAPIError)
        assert.equal(error.status, status)
        assert.equal(error.message, 'service says no')
        assert.deepEqual(error.responseData, { message: 'service says no' })
        return true
      })

      assert.equal(world.signals.length, 1)
      assert.ok(world.signals[0] instanceof ServiceAPIError)
    })

    it(`${status} 不带错误体：状态码只在原始错误上，依然上报信号`, async () => {
      reply = { statusCode: status }

      await assert.rejects(api.getCoreStatus())

      assert.equal(world.signals.length, 1)
    })
  }

  for (const status of [400, 404, 500]) {
    it(`${status} 不是服务不可用的信号：错误照常抛出，不上报`, async () => {
      reply = { statusCode: status, body: '{"error":"bad request"}' }

      await assert.rejects(api.getCoreStatus(), { name: 'ServiceAPIError', status })

      assert.equal(world.signals.length, 0)
    })
  }

  it('500 的错误体消息本身是连接类失败（服务转发时连不上下游）：按包装后的消息同样上报', async () => {
    reply = {
      statusCode: 500,
      body: '{"error":"dial unix /tmp/mihomo.sock: connect: no such file or directory"}'
    }

    await assert.rejects(api.getCoreStatus(), { name: 'ServiceAPIError', status: 500 })

    assert.equal(world.signals.length, 1)
  })

  it('服务连不上（连接类错误）：错误抛出并上报信号', async () => {
    await fake.close()

    await assert.rejects(api.getCoreStatus())

    assert.equal(world.signals.length, 1)
  })

  it('成功响应不上报任何信号', async () => {
    await api.getCoreStatus()

    assert.equal(world.signals.length, 0)
  })

  it('错误体的 error 字段也会作为消息，两者都没有时用 axios 的消息', async () => {
    reply = { statusCode: 500, body: '{"error":"disk full"}' }
    await assert.rejects(api.getCoreStatus(), { message: 'disk full' })

    reply = { statusCode: 500, body: '{"detail":"x"}' }
    await assert.rejects(api.getCoreStatus(), { message: 'Request failed with status code 500' })
  })
})

describe('请求体签名：哈希覆盖的就是实际发出的字节', () => {
  const bytes = (...values: number[]): Buffer => Buffer.from(values)
  const octetStream = 'application/octet-stream'
  const cases: Array<{ name: string; data: unknown; contentType?: string; wire: Buffer }> = [
    { name: '对象按 JSON 发出', data: { a: 1 }, wire: Buffer.from('{"a":1}') },
    {
      name: '字符串 + JSON 内容类型：axios 会再做一次 JSON 编码',
      data: 'raw text',
      wire: Buffer.from('"raw text"')
    },
    {
      name: '字符串 + 其他内容类型：原样发出',
      data: 'raw text',
      contentType: 'text/plain',
      wire: Buffer.from('raw text')
    },
    { name: 'Buffer', data: bytes(1, 2, 3), contentType: octetStream, wire: bytes(1, 2, 3) },
    {
      name: 'Uint8Array',
      data: new Uint8Array([4, 5]),
      contentType: octetStream,
      wire: bytes(4, 5)
    },
    {
      name: 'ArrayBuffer',
      data: new Uint8Array([6, 7]).buffer,
      contentType: octetStream,
      wire: bytes(6, 7)
    },
    {
      name: 'URLSearchParams',
      data: new URLSearchParams({ a: '1', b: 'x y' }),
      wire: Buffer.from('a=1&b=x+y')
    }
  ]

  for (const { name, data, contentType, wire } of cases) {
    it(name, async () => {
      const config = contentType ? { headers: { 'Content-Type': contentType } } : undefined

      await api.getServiceAxios().post('/body', data, config)

      const request = lastRequest()
      assert.deepEqual(request.body, wire)
      assert.equal(request.signatureValid, true)
    })
  }
})
