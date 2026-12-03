// [INPUT] scripts/testing/fakeSparkleService.ts::startFakeService (POS: 测试专用的假 sparkle-service，逐请求校验签名) ·
//         scripts/testing/tempDirs.ts::makeTempDir (POS: 脚本测试共用的临时目录) ·
//         serviceFallbackPolicyCore::ServiceInstallState (POS: 「service 不可用时能否改回非服务模式」的政策) ·
//         service/key::KeyManager (POS: service 通信的密钥对与签名) · network::NetworkCoreController (POS: 默认网卡、公共 DNS 与网络状态检测) · node:test
// [OUTPUT] world · beginScenario · endScenario · advance · runUntilSettled · decisionLogs · macOs15Release ·
//          macOs26Release · Scenario · ChainModules
// [POS] 测试专用：「服务不可用」整条真实链路（service/api 拦截器 → 可用性监视器 → 回退政策 → 执行者 → core/manager）
//       接在 unix socket 的假 sparkle-service 上运行，只替换进程边界（electron、配置、日志、通知、事件流、内核进程）
//       与时间（虚拟延时 + 模拟 Date；真实请求按在途计数判定落定，不靠固定等待）；world 是替身读写的唯一状态，
//       所有副作用按发生顺序记入 world.calls。
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { mock } from 'node:test'
import { setImmediate as settle, setTimeout as realSleep } from 'node:timers/promises'
import { startFakeService } from '../../../scripts/testing/fakeSparkleService'
import type { FakeService, ServiceResponder } from '../../../scripts/testing/fakeSparkleService'
import { makeTempDir } from '../../../scripts/testing/tempDirs'
import type { NetworkCoreController } from './network'
import type { ServiceInstallState } from './serviceFallbackPolicyCore'

export const macOs15Release = '24.6.0'
export const macOs26Release = '25.5.0'

/** 虚拟时间的起点：取一个真实的墙钟量级，签名的时间戳窗口校验才有意义。 */
const virtualEpochMs = 1_800_000_000_000
/** 在途的真实请求迟迟不结束时放弃等待并判失败，而不是让测试挂起。 */
const ioBudgetMs = 30_000

export type ChainModules = {
  manager: typeof import('./manager')
  fallback: typeof import('./serviceModeFallback')
  api: typeof import('../service/api')
}

export interface Scenario extends ChainModules {
  fake: FakeService
}

interface PendingDelay {
  due: number
  resolve: () => void
}

export const world: {
  fake: FakeService | null
  dataDir: string
  appConfig: Record<string, unknown>
  appConfigError: Error | null
  osRelease: string
  installState: ServiceInstallState
  calls: string[]
  logs: string[]
  patches: unknown[]
  networkController: NetworkCoreController | null
  pendingDelays: PendingDelay[]
} = {
  fake: null,
  dataDir: '',
  appConfig: {},
  appConfigError: null,
  osRelease: macOs26Release,
  installState: 'running',
  calls: [],
  logs: [],
  patches: [],
  networkController: null,
  pendingDelays: []
}

export const decisionLogs = (): string[] =>
  world.logs.filter((line) => line.startsWith('[ServiceFallback]'))

const recordCall = (name: string) => (): void => {
  world.calls.push(name)
}

const windowStub = (name: string): unknown => ({
  webContents: {
    send: (channel: string) => world.calls.push(`${name}.send:${channel}`),
    reload: () => world.calls.push(`${name}.reload`)
  }
})

const directCoreStub = {
  current: () => undefined,
  stop: async () => {
    world.calls.push('direct.stop')
  },
  launch: async () => {
    world.calls.push('direct.launch')
    return [Promise.resolve()]
  }
}

let boundariesMocked = false

/** 进程边界的替身只注册一次（mock.module 在进程内永久有效）；它们读写 world，每个场景的状态因此互相隔离。 */
function mockProcessBoundaries(): void {
  if (boundariesMocked) return
  boundariesMocked = true

  mock.module('electron', {
    exports: { app: { exit: recordCall('app.exit') }, ipcMain: { emit: () => true } }
  })
  mock.module('..', { exports: { mainWindow: windowStub('mainWindow') } })
  mock.module('../resolve/floatingWindow', {
    exports: { floatingWindow: windowStub('floatingWindow') }
  })
  mock.module('../resolve/trafficMonitor', { exports: { startMonitor: async () => undefined } })
  mock.module('../config', {
    exports: {
      getAppConfig: async () => {
        if (world.appConfigError) throw world.appConfigError
        return world.appConfig
      },
      getControledMihomoConfig: async () => ({}),
      getProfileConfig: async () => ({ current: 'default' }),
      patchAppConfig: async (patch: Record<string, unknown>) => {
        world.calls.push('config.patch')
        world.patches.push(patch)
        Object.assign(world.appConfig, patch)
      }
    }
  })
  mock.module('../utils/dirs', {
    exports: {
      dataDir: () => world.dataDir,
      serviceIpcPath: () => world.fake?.socketPath ?? path.join(world.dataDir, 'no-service.sock'),
      mihomoCorePath: () => path.join(world.dataDir, 'mihomo'),
      coreLogPath: () => path.join(world.dataDir, 'core.log'),
      profilesDir: () => path.join(world.dataDir, 'profiles'),
      ensureLogDir: () => undefined
    }
  })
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
  mock.module('../utils/notification', {
    exports: {
      showNotification: async ({ title }: { title: string }) => {
        world.calls.push(`notify:${title}`)
      }
    }
  })
  mock.module('../utils/switchTiming', {
    exports: { timeSwitchOperation: (_name: string, run: () => Promise<void>) => run() }
  })
  mock.module('../utils/delay', {
    exports: {
      delay: (ms: number) =>
        new Promise<void>((resolve) => {
          world.pendingDelays.push({ due: Date.now() + ms, resolve })
        })
    }
  })
  mock.module('../service/manager', { exports: { serviceStatus: async () => world.installState } })
  mock.module('../service/serviceEventStreams', {
    exports: {
      startServiceCoreEventStream: async () => {
        world.calls.push('coreEventStream.start')
      },
      stopServiceCoreEventStream: recordCall('coreEventStream.stop'),
      stopServiceSysproxyEventStream: recordCall('sysproxyEventStream.stop'),
      subscribeServiceCoreEvents: () => () => undefined,
      subscribeServiceCoreEventStream: () => () => undefined
    }
  })
  mockCoreInternals()
}

/** core 目录内与「服务不可用」链路无关的协作者：启动流水线的各步骤、内核进程、网络与权限。 */
function mockCoreInternals(): void {
  mock.module('./factory', {
    exports: {
      generateProfile: async () => undefined,
      getRuntimeConfig: async () => ({}),
      loadRuntimeConfigFromDisk: async () => ({})
    }
  })
  mock.module('./mihomoApi', {
    exports: {
      getAxios: async () => undefined,
      mihomoProxyProviders: async () => ({ providers: {} })
    }
  })
  mock.module('./postCoreBootstrap', {
    exports: { waitForMihomoControllerReady: async () => false }
  })
  mock.module('./profileCheckRetry', { exports: { checkProfileWithRetry: async () => undefined } })
  mock.module('./startupHook', {
    exports: { createCoreStartupHook: async () => undefined, createCoreHookWaiter: () => undefined }
  })
  mock.module('./startup-chain', {
    exports: { createCoreEnvironment: () => ({}), createCoreSpawnArgs: () => [] }
  })
  mock.module('./tunStartupGuard', {
    exports: {
      ensureTunCorePermissionBeforeStart: async () => undefined,
      resetTunStartupGuardState: () => undefined
    }
  })
  mock.module('./coreLifecycle', { exports: { setPendingCoreReadyReason: () => undefined } })
  mock.module('./coreInitialization', {
    exports: {
      completeCoreInitialization: async () => undefined,
      startMihomoApiStreams: async () => undefined,
      stopMihomoApiStreams: () => undefined
    }
  })
  mock.module('./coreLogNotifications', {
    exports: { clearTailscaleAuthNotifications: () => undefined, notifyCoreLog: () => undefined }
  })
  mock.module('./directCoreProcess', { exports: { createDirectCoreProcess: () => directCoreStub } })
  mock.module('./permission', { exports: {} })
  mock.module('./network', {
    exports: {
      getDefaultDevice: async () => 'en0',
      recoverDNS: async () => undefined,
      setPublicDNS: async () => undefined,
      stopNetworkDetection: async () => undefined,
      startNetworkDetection: async (controller: NetworkCoreController) => {
        world.networkController = controller
      }
    }
  })
}

/** 链路上的模块都带单例状态（取证证据、冷却、会话、密钥）；清掉缓存才能让每个场景从全新状态开始。 */
function clearChainModuleCache(): void {
  const chainDirs = ['service', 'core', 'utils'].map(
    (dir) => path.join('src', 'main', dir) + path.sep
  )
  for (const key of Object.keys(require.cache)) {
    if (chainDirs.some((dir) => key.includes(dir)) && !/(World|\.test)\.ts$/.test(key)) {
      delete require.cache[key]
    }
  }
}

let originalPlatform: PropertyDescriptor | undefined
let releaseMock: { mock: { restore(): void } } | undefined
let httpRequestMock: { mock: { restore(): void } } | undefined
let httpInFlight = 0

/** 记录在途的真实 HTTP 请求（含探测用的独立 axios）：请求以 close 事件收尾，成功、失败、超时都会触发。 */
function trackHttpRequests(): void {
  httpInFlight = 0
  const nativeRequest = http.request
  httpRequestMock = mock.method(http, 'request', (...args: Parameters<typeof http.request>) => {
    const request = nativeRequest(...args)
    httpInFlight += 1
    request.once('close', () => {
      httpInFlight -= 1
    })
    return request
  })
}

export async function beginScenario(options: {
  osRelease: string
  installState?: ServiceInstallState
  responder?: ServiceResponder
  appConfig?: Record<string, unknown>
}): Promise<Scenario> {
  mockProcessBoundaries()
  world.dataDir = makeTempDir('spk-outage-')
  world.appConfig = { corePermissionMode: 'service', ...options.appConfig }
  world.appConfigError = null
  world.osRelease = options.osRelease
  world.installState = options.installState ?? 'running'
  world.calls = []
  world.logs = []
  world.patches = []
  world.networkController = null
  world.pendingDelays = []

  mock.timers.enable({ apis: ['Date'] })
  mock.timers.setTime(virtualEpochMs)
  originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  releaseMock = mock.method(os, 'release', () => world.osRelease)
  trackHttpRequests()

  const fake = await startFakeService(options.responder)
  world.fake = fake

  clearChainModuleCache()
  const manager: ChainModules['manager'] = require('./manager')
  const fallback: ChainModules['fallback'] = require('./serviceModeFallback')
  const api: ChainModules['api'] = require('../service/api')
  const { KeyManager }: typeof import('../service/key') = require('../service/key')
  const keyManager = new KeyManager()
  keyManager.setKeyPair(fake.keyPair.publicKey, fake.keyPair.privateKey, fake.keyPair.keyId)
  api.initServiceAPI(keyManager)
  return { fake, manager, fallback, api }
}

export async function endScenario(): Promise<void> {
  mock.timers.reset()
  // 不能用 mock.restoreAll()：它会把 mock.module 注册的进程边界替身一并撤掉。
  releaseMock?.mock.restore()
  httpRequestMock?.mock.restore()
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
  world.pendingDelays = []
  await world.fake?.close()
  world.fake = null
}

/**
 * 等真实 I/O 与微任务排空：在途请求归零后，连续两轮让出事件循环仍无新请求才算落定。
 * 不用固定时长的等待：机器满载时 unix socket 往返可以远超任何固定值，等多久够取决于负载。
 */
async function quiesce(): Promise<void> {
  const startedAt = performance.now()
  for (let quietRounds = 0; quietRounds < 2; ) {
    await settle()
    if (httpInFlight === 0) {
      quietRounds += 1
      continue
    }
    quietRounds = 0
    assert.ok(performance.now() - startedAt < ioBudgetMs, `真实请求在 ${ioBudgetMs} ms 内没有完成`)
    await realSleep(1)
  }
}

/** 把虚拟时间推进 ms：按到期顺序逐个放行延时，每放行一个就先让它引发的真实 I/O 完成。 */
export async function advance(ms: number): Promise<void> {
  const target = Date.now() + ms
  for (;;) {
    await quiesce()
    const due = world.pendingDelays.filter((delay) => delay.due <= target)
    const next = due.reduce<PendingDelay | undefined>(
      (earliest, delay) => (!earliest || delay.due < earliest.due ? delay : earliest),
      undefined
    )
    if (!next) break
    world.pendingDelays.splice(world.pendingDelays.indexOf(next), 1)
    mock.timers.setTime(Math.max(Date.now(), next.due))
    next.resolve()
  }
  mock.timers.setTime(target)
  await quiesce()
}

/** 推进虚拟时间直到 promise 落定；超过 maxVirtualMs 仍未落定说明链路卡住了，直接判失败而不是挂起测试。 */
export async function runUntilSettled<T>(promise: Promise<T>, maxVirtualMs = 120_000): Promise<T> {
  const state = { settled: false }
  const mark = (): void => {
    state.settled = true
  }
  promise.then(mark, mark)
  for (let elapsed = 0; !state.settled && elapsed < maxVirtualMs; elapsed += 500) {
    await advance(500)
  }
  assert.ok(state.settled, `链路在 ${maxVirtualMs} ms 虚拟时间内没有落定`)
  return promise
}
