import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { ServiceResponder } from '../../../scripts/testing/fakeSparkleService'
import { decisionLogs, world } from './managerBoundaryWorld'
import {
  advance,
  beginScenario,
  endScenario,
  macOs15Release,
  macOs26Release,
  runUntilSettled
} from './serviceOutageWorld'
import type { Scenario } from './serviceOutageWorld'

const delayTestFailure = JSON.stringify({ message: 'An error occurred in the delay test' })
const controllerPath = '/core/controller/proxies/node/delay'
const fallbackNotice = 'notify:服务不可用，已切换到非服务模式'

/** 12-02 事故的服务端行为：服务本身健康，但内核控制器代理对延迟测试回 503。 */
const healthyServiceWithFailingControllerProxy: ServiceResponder = (request) =>
  request.path.startsWith('/core/controller/')
    ? { statusCode: 503, body: delayTestFailure }
    : { statusCode: 200, body: '{}' }

const hasNotification = (): boolean => world.calls.some((call) => call.startsWith('notify:'))
const hasWindowReload = (): boolean => world.calls.some((call) => call.endsWith('.reload'))
const authorizations = (): number => world.calls.filter((call) => call === 'tun.authorize').length

/** 服务模式下内核已正常运行，随后服务整个消失；返回时已有一个服务不可用的信号交给确认路径。 */
async function serviceGoneAfterStart(options: {
  coreAlive: boolean
  permission?: 'ready' | 'declined'
}): Promise<Scenario> {
  const scenario = await beginScenario({ osRelease: macOs15Release })
  await Promise.all(await runUntilSettled(scenario.manager.startCore()))
  world.controllerLive = options.coreAlive
  world.elevatedPermission = options.permission ?? 'ready'
  world.calls.length = 0
  world.controllerProbeWaits = []
  await scenario.fake.close()
  await assert.rejects(scenario.api.getServiceAxios().get('/core'))
  return scenario
}

afterEach(endScenario)

describe('服务不可用链路（真实 api 拦截器 → 监视器 → 政策 → 执行者 → manager，真实 unix socket 与签名）', () => {
  describe('瞬时信号：服务本身是好的', () => {
    it('内核控制器代理反复回 503，每次都只探测一次服务，从不降级（12-02 事故重放）', async () => {
      const { api, fake } = await beginScenario({
        osRelease: macOs26Release,
        responder: healthyServiceWithFailingControllerProxy
      })

      for (let round = 0; round < 6; round++) {
        await assert.rejects(api.getServiceAxios().get(controllerPath), {
          name: 'ServiceAPIError',
          status: 503
        })
        await advance(5 * 60_000)
      }

      const probes = fake.requests.filter((request) => request.path === '/test')
      assert.equal(probes.length, 6, '每个信号恰好引发一次对服务本身的探测')
      assert.ok(fake.requests.every((request) => request.signatureValid))
      assert.deepEqual(world.patches, [])
      assert.equal(hasNotification(), false)
      assert.deepEqual(decisionLogs(), [])
    })

    it('503 不带响应体时同样被识别为信号（状态码只存在于原始错误上）', async () => {
      const { api, fake } = await beginScenario({
        osRelease: macOs26Release,
        responder: (request) =>
          request.path === '/test' ? { statusCode: 200, body: '{}' } : { statusCode: 503 }
      })

      await assert.rejects(api.getServiceAxios().get(controllerPath))
      await advance(10_000)

      assert.equal(fake.requests.filter((request) => request.path === '/test').length, 1)
      assert.deepEqual(world.patches, [])
    })

    it('其他状态码（404、500）不是服务不可用的信号，不引发探测', async () => {
      const { api, fake } = await beginScenario({
        osRelease: macOs26Release,
        responder: (request) => ({
          statusCode: request.path === '/missing' ? 404 : 500,
          body: '{"error":"x"}'
        })
      })

      await assert.rejects(api.getServiceAxios().get('/missing'))
      await assert.rejects(api.getServiceAxios().get('/broken'))
      await advance(60_000)

      assert.equal(fake.requests.filter((request) => request.path === '/test').length, 0)
    })

    it('探测只失败一次随后恢复：记「已恢复」，不降级', async () => {
      let probeCount = 0
      const { api, fake } = await beginScenario({
        osRelease: macOs26Release,
        responder: (request) => {
          if (request.path.startsWith('/core/controller/')) {
            return { statusCode: 503, body: delayTestFailure }
          }
          return request.path === '/test' && ++probeCount === 1
            ? { statusCode: 503 }
            : { statusCode: 200, body: '{}' }
        }
      })

      await assert.rejects(api.getServiceAxios().get(controllerPath))
      await advance(30_000)

      assert.equal(fake.requests.filter((request) => request.path === '/test').length, 2)
      assert.ok(world.logs.some((line) => line.includes('reachable again after 1 failed probe(s)')))
      assert.deepEqual(world.patches, [])
      assert.deepEqual(decisionLogs(), [])
    })
  })

  describe('持续故障：服务真的连不上', () => {
    it('macOS 26 且服务已安装：启动被拒绝，保持服务模式并建好恢复通道，确认路径只再记一条拒绝', async () => {
      const { manager, fallback, fake } = await beginScenario({ osRelease: macOs26Release })
      await fake.close()

      const outcome = await runUntilSettled(
        manager.startCore().then(
          () => 'started',
          (error: unknown) => error
        )
      )
      await advance(60_000)

      assert.ok(outcome instanceof fallback.ServiceFallbackRefusedError)
      assert.ok(world.calls.includes('coreEventStream.start'), '恢复通道已建立')
      assert.deepEqual(world.patches, [])
      assert.equal(hasNotification(), false)
      assert.equal(hasWindowReload(), false)

      const logs = decisionLogs()
      assert.equal(logs.length, 2)
      assert.match(
        logs[0],
        /decision=refuse reason=macos26-service-installed source=start-core .* install_state=running os=darwin-25/
      )
      assert.match(
        logs[1],
        /decision=refuse reason=macos26-service-installed source=async .* probes=3/
      )
    })

    it('服务安装状态读不出来：按 unknown 处理，macOS 26 上同样拒绝降级，不把未知当成「未安装」', async () => {
      const { manager, fallback, fake } = await beginScenario({ osRelease: macOs26Release })
      world.installStateError = new Error('launchctl unavailable')
      await fake.close()

      const outcome = await runUntilSettled(
        manager.startCore().then(
          () => 'started',
          (error: unknown) => error
        )
      )

      assert.ok(outcome instanceof fallback.ServiceFallbackRefusedError)
      assert.deepEqual(world.patches, [])
      assert.match(decisionLogs()[0], /decision=refuse .* install_state=unknown os=darwin-25/)
    })

    it('macOS 15：允许降级，改为 elevated 并直接启动内核，确认路径随后无事可做', async () => {
      const { manager, fake } = await beginScenario({ osRelease: macOs15Release })
      await fake.close()

      const started = await runUntilSettled(manager.startCore())
      await Promise.all(started)
      await advance(60_000)

      assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
      assert.ok(world.calls.includes('direct.launch'))
      assert.equal(world.calls.filter((call) => call === fallbackNotice).length, 1)
      const logs = decisionLogs()
      assert.equal(logs.length, 1)
      assert.match(logs[0], /decision=fallback source=start-core/)
    })

    it('服务未安装的 macOS 26：没有可保持的服务，允许降级', async () => {
      const { manager, fake } = await beginScenario({
        osRelease: macOs26Release,
        installState: 'not-installed'
      })
      await fake.close()

      await Promise.all(await runUntilSettled(manager.startCore()))

      assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
    })
  })

  describe('持续故障：运行中的内核遇上服务不可用（macOS 15，政策允许降级）', () => {
    it('授权框先于一切：拒绝后没有任何东西被停、被改，冷却期内不再弹框', async () => {
      const { api } = await serviceGoneAfterStart({ coreAlive: true, permission: 'declined' })

      await advance(60_000)

      assert.deepEqual(world.calls, ['tun.authorize'], '拒绝之后没有停流、断连、改配置或重启')
      assert.deepEqual(
        world.controllerProbeWaits,
        [3_000],
        '判断旧内核是否还在服务，比启动前探测等得更久'
      )
      assert.deepEqual(world.patches, [])
      assert.equal(decisionLogs().length, 1)
      assert.match(
        decisionLogs()[0],
        /decision=refuse reason=authorization-declined source=async .* probes=3 .* install_state=running os=darwin-24/
      )

      await assert.rejects(api.getServiceAxios().get('/core'))
      await advance(60_000)

      assert.equal(authorizations(), 1, '冷却期内同一场故障不再弹框')
      assert.deepEqual(world.controllerProbeWaits, [3_000], '冷却期内也不再探测内核')
      assert.equal(decisionLogs().length, 1)
      assert.deepEqual(world.patches, [])
    })

    it('授权通过后才开始降级：先授权，再改成 elevated 并直接启动内核', async () => {
      await serviceGoneAfterStart({ coreAlive: true, permission: 'ready' })

      await advance(60_000)

      assert.equal(world.calls[0], 'tun.authorize', '授权先于任何停内核或改配置的动作')
      assert.equal(authorizations(), 1)
      assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
      assert.ok(world.calls.includes('direct.launch'))
      assert.equal(decisionLogs().length, 1)
      assert.match(decisionLogs()[0], /decision=fallback source=async/)
    })

    it('内核已经不在运行：没有要保护的东西，不预先授权，直接降级', async () => {
      await serviceGoneAfterStart({ coreAlive: false })

      await advance(60_000)

      assert.equal(authorizations(), 0)
      assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
      assert.ok(world.calls.includes('direct.launch'))
    })
  })

  describe('网络恢复后重新拉起内核（network 控制器经 manager 装配）', () => {
    it('服务不可用被拒绝降级不算错误；其他错误照常抛出', async () => {
      const { manager, fake } = await beginScenario({ osRelease: macOs26Release })
      await manager.startNetworkDetection()
      const controller = world.networkController
      assert.ok(controller)

      await fake.close()
      await runUntilSettled(controller.startCore())
      assert.deepEqual(world.patches, [])

      world.appConfigError = new Error('config unreadable')
      await assert.rejects(runUntilSettled(controller.startCore()), /config unreadable/)
    })
  })

  describe('服务健康', () => {
    it('启动内核经签名请求交给服务，不触发任何降级', async () => {
      const { manager, fake } = await beginScenario({ osRelease: macOs26Release })

      await Promise.all(await runUntilSettled(manager.startCore()))

      const start = fake.requests.find(
        (request) => request.method === 'POST' && request.path === '/core/start'
      )
      assert.ok(start, '内核经服务的 /core/start 启动')
      assert.equal(JSON.parse(start.body.toString()).core_path, `${world.dataDir}/mihomo`)
      assert.ok(fake.requests.every((request) => request.signatureValid))
      assert.ok(world.calls.includes('coreEventStream.start'))
      assert.deepEqual(world.patches, [])
      assert.deepEqual(decisionLogs(), [])
    })
  })
})
