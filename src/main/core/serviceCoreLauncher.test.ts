import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { ServiceAPIError } from '../service/serviceErrors'

type LauncherModule = typeof import('./serviceCoreLauncher')
type InstallState = 'running' | 'stopped' | 'not-installed' | 'paused' | 'unknown' | 'need-init'
type Behavior = () => Promise<unknown>

const world: {
  coreStatus: Behavior
  coreStatusCalls: number
  installState: () => Promise<InstallState>
  policy: { pausedForAppUpdate: boolean; connectionRetryTimeout: number }
  pauseCleared: number
  controllerLive: () => Promise<boolean>
  controllerChecks: number
  runtimeConfig: () => Promise<Record<string, unknown>>
  runningProviders: Record<string, { vehicleType: string }>
  starts: unknown[]
  restarts: unknown[]
  logs: string[]
  delays: number[]
} = {
  coreStatus: async () => ({}),
  coreStatusCalls: 0,
  installState: async () => 'running',
  policy: { pausedForAppUpdate: false, connectionRetryTimeout: 10_000 },
  pauseCleared: 0,
  controllerLive: async () => true,
  controllerChecks: 0,
  runtimeConfig: async () => ({}),
  runningProviders: {},
  starts: [],
  restarts: [],
  logs: [],
  delays: []
}

const profile = { core_path: '/tmp/mihomo' }
const ok: Behavior = async () => ({})
const failWith =
  (error: unknown): Behavior =>
  () =>
    Promise.reject(error)
const connectionRefused = (): Error => new Error('connect ECONNREFUSED /tmp/sparkle-service.sock')
const serviceStatusError = (status: number): ServiceAPIError =>
  new ServiceAPIError(`service answered ${status}`, { status })

/** 依次执行给定行为，用完后重复最后一个。 */
function scripted<T>(steps: Array<() => Promise<T>>): () => Promise<T> {
  let index = 0
  return () => steps[Math.min(index++, steps.length - 1)]()
}

let launcher: LauncherModule
let loaded: LauncherModule | undefined

/** 启动器无状态：替身只注册一次，模块也只加载一次；每个用例通过 world 编排场景。 */
function loadLauncher(): LauncherModule {
  if (loaded) return loaded
  mock.module('../service/api', {
    exports: {
      getCoreStatus: () => {
        world.coreStatusCalls++
        return world.coreStatus()
      },
      startCore: async (launched: unknown) => {
        world.starts.push(launched)
      },
      restartCore: async (launched: unknown) => {
        world.restarts.push(launched)
      }
    }
  })
  mock.module('../service/fallback', {
    exports: {
      getServiceFallbackPolicy: () => world.policy,
      clearAppUpdateServiceFallbackPause: async () => {
        world.pauseCleared++
      }
    }
  })
  mock.module('../service/manager', { exports: { serviceStatus: () => world.installState() } })
  mock.module('../utils/delay', {
    exports: {
      delay: async (ms: number) => {
        world.delays.push(ms)
        mock.timers.setTime(Date.now() + ms)
      }
    }
  })
  mock.module('../utils/log', {
    exports: {
      appendAppLog: async (line: string) => {
        world.logs.push(line)
      }
    }
  })
  mock.module('./factory', {
    exports: {
      getRuntimeConfig: () => world.runtimeConfig(),
      loadRuntimeConfigFromDisk: async () => null
    }
  })
  mock.module('./mihomoApi', {
    exports: { mihomoProxyProviders: async () => ({ providers: world.runningProviders }) }
  })
  mock.module('./postCoreBootstrap', {
    exports: {
      waitForMihomoControllerReady: () => {
        world.controllerChecks++
        return world.controllerLive()
      }
    }
  })
  const instance: LauncherModule = require('./serviceCoreLauncher')
  loaded = instance
  return instance
}

beforeEach(() => {
  world.coreStatus = ok
  world.coreStatusCalls = 0
  world.installState = async () => 'running'
  world.policy = { pausedForAppUpdate: false, connectionRetryTimeout: 10_000 }
  world.pauseCleared = 0
  world.controllerLive = async () => true
  world.controllerChecks = 0
  world.runtimeConfig = async () => ({})
  world.runningProviders = {}
  world.starts = []
  world.restarts = []
  world.logs = []
  world.delays = []
  mock.timers.enable({ apis: ['Date'] })
  mock.timers.setTime(1_800_000_000_000)
  launcher = loadLauncher()
})

afterEach(() => {
  mock.timers.reset()
})

const logged = (text: string): boolean => world.logs.some((line) => line.includes(text))

describe('waitForServiceCoreConnection', () => {
  it('服务回了拒绝类状态码（服务在、但拒绝服务）：立即判不可达，不轮询、不查服务状态', async () => {
    let statusQueries = 0
    world.installState = async () => {
      statusQueries++
      return 'running'
    }
    const initial = serviceStatusError(503)

    const probe = await launcher.waitForServiceCoreConnection(initial)

    assert.deepEqual(probe, { reachable: false, running: false, error: initial })
    assert.equal(world.coreStatusCalls, 0)
    assert.equal(statusQueries, 0)
    assert.ok(logged('Service connection failed, waiting before fallback'))
  })

  for (const state of ['stopped', 'not-installed', 'need-init', 'paused', 'unknown'] as const) {
    it(`连不上且服务状态是 ${state}：不必等，立即判不可达`, async () => {
      world.installState = async () => state
      const initial = connectionRefused()

      const probe = await launcher.waitForServiceCoreConnection(initial)

      assert.deepEqual(probe, { reachable: false, running: false, error: initial })
      assert.equal(world.coreStatusCalls, 0)
      assert.ok(logged(`Service status is ${state}, fallback immediately`))
    })
  }

  it('查询服务状态失败：记日志，仍然等待服务恢复', async () => {
    world.installState = () => Promise.reject(new Error('launchctl timed out'))
    world.coreStatus = ok

    const probe = await launcher.waitForServiceCoreConnection(connectionRefused())

    assert.equal(probe.reachable, true)
    assert.ok(logged('query service status failed before fallback, Error: launchctl timed out'))
  })

  it('服务在运行但暂时连不上：每 500 ms 轮询一次，恢复即判可达', async () => {
    world.coreStatus = scripted([failWith(connectionRefused()), failWith(connectionRefused()), ok])

    const probe = await launcher.waitForServiceCoreConnection(connectionRefused())

    assert.equal(probe.reachable, true)
    assert.equal(probe.running, true)
    assert.equal(world.coreStatusCalls, 3)
    assert.deepEqual(world.delays, [500, 500, 500])
    assert.equal(world.pauseCleared, 0)
  })

  it('轮询中服务回拒绝类状态码：立即判不可达并带上该错误', async () => {
    const refusal = serviceStatusError(503)
    world.coreStatus = scripted([failWith(connectionRefused()), failWith(refusal)])

    const probe = await launcher.waitForServiceCoreConnection(connectionRefused())

    assert.deepEqual(probe, { reachable: false, running: false, error: refusal })
    assert.equal(world.coreStatusCalls, 2)
  })

  it('轮询中遇到与服务可用性无关的错误：服务可达，内核没在跑', async () => {
    const unrelated = serviceStatusError(400)
    world.coreStatus = failWith(unrelated)

    const probe = await launcher.waitForServiceCoreConnection(connectionRefused())

    assert.deepEqual(probe, { reachable: true, running: false, error: unrelated })
  })

  it('一直连不上：等满回退窗口（10 秒）后判不可达，并记日志', async () => {
    const refused = connectionRefused()
    world.coreStatus = failWith(refused)

    const probe = await launcher.waitForServiceCoreConnection(refused)

    assert.deepEqual(probe, { reachable: false, running: false, error: refused })
    assert.equal(world.coreStatusCalls, 20)
    assert.ok(logged('Service still unavailable after 10000ms'))
  })

  describe('应用更新期间（暂停回退）', () => {
    beforeEach(() => {
      world.policy = { pausedForAppUpdate: true, connectionRetryTimeout: 60_000 }
    })

    it('窗口放宽到 60 秒；服务恢复后清除暂停标记', async () => {
      world.coreStatus = scripted([
        ...Array.from({ length: 100 }, () => failWith(connectionRefused())),
        ok
      ])

      const probe = await launcher.waitForServiceCoreConnection(connectionRefused())

      assert.equal(probe.reachable, true)
      assert.equal(world.coreStatusCalls, 101)
      assert.equal(world.pauseCleared, 1)
    })

    it('拒绝类的初始错误也不立即放弃：继续等', async () => {
      world.coreStatus = ok

      const probe = await launcher.waitForServiceCoreConnection(serviceStatusError(503))

      assert.equal(probe.reachable, true)
      assert.equal(world.pauseCleared, 1)
    })

    it('服务状态不是 running 也继续等，并记日志', async () => {
      world.installState = async () => 'stopped'
      world.coreStatus = ok

      const probe = await launcher.waitForServiceCoreConnection(connectionRefused())

      assert.equal(probe.reachable, true)
      assert.ok(logged('Service status is stopped during app update, keep waiting'))
    })

    it('轮询中的拒绝类状态码不放弃，继续等到恢复', async () => {
      world.coreStatus = scripted([failWith(serviceStatusError(503)), ok])

      const probe = await launcher.waitForServiceCoreConnection(connectionRefused())

      assert.equal(probe.reachable, true)
      assert.equal(world.coreStatusCalls, 2)
    })
  })
})

describe('probeServiceCoreBeforeStart', () => {
  it('服务可达、内核控制器在响应：报告内核在运行', async () => {
    assert.deepEqual(await launcher.probeServiceCoreBeforeStart(), {
      available: true,
      running: true
    })
  })

  it('服务可达、内核控制器没响应：报告内核没在运行', async () => {
    world.controllerLive = async () => false

    assert.deepEqual(await launcher.probeServiceCoreBeforeStart(), {
      available: true,
      running: false
    })
  })

  it('与服务可用性无关的错误：当作内核没在跑照常启动，不等待', async () => {
    world.coreStatus = failWith(serviceStatusError(500))
    let statusQueries = 0
    world.installState = async () => {
      statusQueries++
      return 'running'
    }

    assert.deepEqual(await launcher.probeServiceCoreBeforeStart(), {
      available: true,
      running: false
    })
    assert.equal(statusQueries, 0)
  })

  it('服务暂时连不上、随后恢复：报告可用', async () => {
    world.coreStatus = scripted([failWith(connectionRefused()), ok])

    assert.deepEqual(await launcher.probeServiceCoreBeforeStart(), {
      available: true,
      running: true
    })
  })

  it('服务一直连不上：报告不可用并带上错误', async () => {
    const refused = connectionRefused()
    world.coreStatus = failWith(refused)

    assert.deepEqual(await launcher.probeServiceCoreBeforeStart(), {
      available: false,
      error: refused
    })
  })

  it('服务回拒绝类状态码：不等待，直接报告不可用', async () => {
    const refusal = serviceStatusError(503)
    world.coreStatus = failWith(refusal)

    assert.deepEqual(await launcher.probeServiceCoreBeforeStart(), {
      available: false,
      error: refusal
    })
    assert.deepEqual(world.delays, [])
  })
})

describe('launchServiceCore', () => {
  it('内核没在运行：启动，不必探测控制器', async () => {
    await launcher.launchServiceCore(profile, false)

    assert.deepEqual(world.starts, [profile])
    assert.deepEqual(world.restarts, [])
    assert.equal(world.controllerChecks, 0)
  })

  it('内核在运行但控制器没响应：启动', async () => {
    world.controllerLive = async () => false

    await launcher.launchServiceCore(profile, true)

    assert.deepEqual(world.starts, [profile])
  })

  it('内核在运行、控制器在响应、provider 一致：接管，不启动也不重启', async () => {
    world.runtimeConfig = async () => ({ 'proxy-providers': { sub: {} } })
    world.runningProviders = { sub: { vehicleType: 'HTTP' } }

    await launcher.launchServiceCore(profile, true)

    assert.deepEqual(world.starts, [])
    assert.deepEqual(world.restarts, [])
  })

  it('provider 不一致：重启，并把期望与实际记进日志', async () => {
    world.runtimeConfig = async () => ({ 'proxy-providers': { sub: {} } })
    world.runningProviders = {}

    await launcher.launchServiceCore(profile, true)

    assert.deepEqual(world.restarts, [profile])
    assert.deepEqual(world.starts, [])
    assert.ok(logged('proxy-provider mismatch — restarting expected=[sub] running=[]'))
  })

  it('provider 检查本身失败：记日志；控制器仍在响应就接管', async () => {
    world.runtimeConfig = () => Promise.reject(new Error('config unreadable'))

    await launcher.launchServiceCore(profile, true)

    assert.ok(logged('provider parity check skipped: config unreadable'))
    assert.deepEqual(world.starts, [])
    assert.deepEqual(world.restarts, [])
  })

  it('provider 检查失败且控制器随后不再响应：启动', async () => {
    world.runtimeConfig = () => Promise.reject(new Error('config unreadable'))
    world.controllerLive = scripted([async () => true, async () => false])

    await launcher.launchServiceCore(profile, true)

    assert.deepEqual(world.starts, [profile])
  })
})
