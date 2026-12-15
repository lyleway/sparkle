// [INPUT] scripts/testing/fakeSparkleService.ts::FakeService (POS: 测试专用的假 sparkle-service，逐请求校验签名) ·
//         directCoreProcess::DirectCoreHost/DirectCoreLaunchOptions (POS: 非 service 模式的 mihomo 子进程) ·
//         network::NetworkCoreController (POS: 默认网卡、公共 DNS 与网络状态检测) ·
//         serviceFallbackPolicyCore::ServiceInstallState (POS: 「service 不可用时能否改回非服务模式」的政策) · node:test
// [OUTPUT] world · resetWorld · mockProcessBoundaries · decisionLogs · facadeSources · PendingDelay · DirectChild ·
//          StreamState
// [POS] 测试专用：core/manager 整条装配链（service/api、可用性监视器、回退政策、执行者、会话、manager）共用的进程边界替身与状态。
//       只替换 electron、配置、日志、通知、事件流、内核进程、网络与权限这些边界，替身只注册一次（mock.module 在进程内永久有效）、
//       读写 world，每个场景的状态因此互相隔离；所有副作用按发生顺序记入 world.calls。
import path from 'node:path'
import { mock } from 'node:test'
import type { FakeService } from '../../../scripts/testing/fakeSparkleService'
import type { DirectCoreHost, DirectCoreLaunchOptions } from './directCoreProcess'
import type { NetworkCoreController } from './network'
import type { ServiceInstallState } from './serviceFallbackPolicyCore'

export interface PendingDelay {
  due: number
  resolve: () => void
}

export interface DirectChild {
  pid?: number
  killed?: boolean
}

export type StreamState = 'connected' | 'disconnected'

interface WorldInit {
  dataDir: string
  osRelease: string
  installState: ServiceInstallState
  appConfig: Record<string, unknown>
}

export const world: {
  fake: FakeService | null
  dataDir: string
  appConfig: Record<string, unknown>
  appConfigError: Error | null
  osRelease: string
  installState: ServiceInstallState
  installStateError: Error | null
  calls: string[]
  logs: string[]
  patches: unknown[]
  networkController: NetworkCoreController | null
  directCoreHost: DirectCoreHost | null
  directChild: DirectChild | undefined
  directLaunchError: Error | null
  /** 直启内核「就绪」的 Promise 工厂；缺省为立即就绪。 */
  directReady: (() => Promise<void>) | null
  /** 会话订阅的事件流状态处理器，用例借它模拟事件流断开与重连。 */
  streamStateHandler: ((state: StreamState) => void | Promise<void>) | null
  recoverDnsError: Error | null
  axiosRefreshError: Error | null
  /** 内核控制器是否在响应：决定回退时旧内核「是否值得保住」；探测每次愿意等多久也记下来。 */
  controllerLive: boolean
  controllerProbeWaits: Array<number | undefined>
  /** 改回非服务模式前预先授权的结果。 */
  elevatedPermission: 'ready' | 'declined'
  pendingDelays: PendingDelay[]
} = {
  fake: null,
  dataDir: '',
  appConfig: {},
  appConfigError: null,
  osRelease: '',
  installState: 'running',
  installStateError: null,
  calls: [],
  logs: [],
  patches: [],
  networkController: null,
  directCoreHost: null,
  directChild: undefined,
  directLaunchError: null,
  directReady: null,
  streamStateHandler: null,
  recoverDnsError: null,
  axiosRefreshError: null,
  controllerLive: false,
  controllerProbeWaits: [],
  elevatedPermission: 'ready',
  pendingDelays: []
}

export function resetWorld(init: WorldInit): void {
  world.dataDir = init.dataDir
  world.appConfig = init.appConfig
  world.appConfigError = null
  world.osRelease = init.osRelease
  world.installState = init.installState
  world.installStateError = null
  world.calls = []
  world.logs = []
  world.patches = []
  world.networkController = null
  world.directCoreHost = null
  world.directChild = undefined
  world.directLaunchError = null
  world.directReady = null
  world.streamStateHandler = null
  world.recoverDnsError = null
  world.axiosRefreshError = null
  world.controllerLive = false
  world.controllerProbeWaits = []
  world.elevatedPermission = 'ready'
  world.pendingDelays = []
}

export const decisionLogs = (): string[] =>
  world.logs.filter((line) => line.startsWith('[ServiceFallback]'))

/**
 * manager 门面原样转出的函数。身份相同才说明转出的就是同一个函数，没有被包一层或换成别的。
 * 每个都是独一无二的函数对象，只供身份比较。
 */
export const facadeSources = {
  checkCorePermission: () => undefined,
  checkCorePermissionSync: () => undefined,
  manualGrantCorePermition: () => undefined,
  revokeCorePermission: () => undefined,
  getDefaultDevice: async () => 'en0',
  stopNetworkDetection: async () => undefined
}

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
  current: () => world.directChild,
  stop: async () => {
    world.calls.push('direct.stop')
  },
  launch: async (options: DirectCoreLaunchOptions) => {
    world.calls.push(options.detached ? 'direct.launch:detached' : 'direct.launch')
    if (world.directLaunchError) throw world.directLaunchError
    return [world.directReady ? world.directReady() : Promise.resolve()]
  }
}

let boundariesMocked = false

export function mockProcessBoundaries(): void {
  if (boundariesMocked) return
  boundariesMocked = true

  mock.module('electron', {
    exports: { app: { exit: recordCall('app.exit') }, ipcMain: { emit: () => true } }
  })
  mock.module('..', { exports: { mainWindow: windowStub('mainWindow') } })
  mock.module('../resolve/floatingWindow', {
    exports: { floatingWindow: windowStub('floatingWindow') }
  })
  mock.module('../resolve/trafficMonitor', {
    exports: {
      startMonitor: async (quit: boolean) => {
        world.calls.push(`monitor.start:${quit}`)
      }
    }
  })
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
  mock.module('../service/manager', {
    exports: {
      serviceStatus: async () => {
        if (world.installStateError) throw world.installStateError
        return world.installState
      }
    }
  })
  mock.module('../service/serviceEventStreams', {
    exports: {
      startServiceCoreEventStream: async () => {
        world.calls.push('coreEventStream.start')
      },
      stopServiceCoreEventStream: recordCall('coreEventStream.stop'),
      stopServiceSysproxyEventStream: recordCall('sysproxyEventStream.stop'),
      subscribeServiceCoreEvents: () => () => undefined,
      subscribeServiceCoreEventStream: (handler: (state: StreamState) => void | Promise<void>) => {
        world.streamStateHandler = handler
        return () => {
          world.streamStateHandler = null
        }
      }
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
      getAxios: async (force?: boolean) => {
        world.calls.push(`axios.refresh:${force === true}`)
        if (world.axiosRefreshError) throw world.axiosRefreshError
      },
      mihomoProxyProviders: async () => ({ providers: {} })
    }
  })
  mock.module('./postCoreBootstrap', {
    exports: {
      waitForMihomoControllerReady: async (maxWaitMs?: number) => {
        world.controllerProbeWaits.push(maxWaitMs)
        return world.controllerLive
      }
    }
  })
  mock.module('./profileCheckRetry', { exports: { checkProfileWithRetry: async () => undefined } })
  mock.module('./startupHook', {
    exports: { createCoreStartupHook: async () => undefined, createCoreHookWaiter: () => undefined }
  })
  mock.module('./startup-chain', {
    exports: { createCoreEnvironment: () => ({}), createCoreSpawnArgs: () => [] }
  })
  mock.module('./tunRouteGuard', {
    exports: { stopTunRouteGuard: () => undefined }
  })
  mock.module('./tunStartupGuard', {
    exports: {
      ensureTunCorePermissionBeforeStart: async () => undefined,
      requestElevatedCorePermission: async () => {
        world.calls.push('tun.authorize')
        return world.elevatedPermission
      },
      resetTunStartupGuardState: () => undefined
    }
  })
  mock.module('./coreLifecycle', {
    exports: {
      setPendingCoreReadyReason: (reason: string) => {
        world.calls.push(`readyReason:${reason}`)
      }
    }
  })
  mock.module('./coreInitialization', {
    exports: {
      completeCoreInitialization: async () => undefined,
      startMihomoApiStreams: async () => undefined,
      stopMihomoApiStreams: recordCall('mihomoStreams.stop')
    }
  })
  mock.module('./coreLogNotifications', {
    exports: {
      clearTailscaleAuthNotifications: recordCall('tailscale.clear'),
      notifyCoreLog: () => undefined
    }
  })
  mock.module('./directCoreProcess', {
    exports: {
      createDirectCoreProcess: (host: DirectCoreHost) => {
        world.directCoreHost = host
        return directCoreStub
      }
    }
  })
  mock.module('./permission', {
    exports: {
      checkCorePermission: facadeSources.checkCorePermission,
      checkCorePermissionSync: facadeSources.checkCorePermissionSync,
      manualGrantCorePermition: facadeSources.manualGrantCorePermition,
      revokeCorePermission: facadeSources.revokeCorePermission
    }
  })
  mock.module('./network', {
    exports: {
      getDefaultDevice: facadeSources.getDefaultDevice,
      recoverDNS: async () => {
        world.calls.push('dns.recover')
        if (world.recoverDnsError) throw world.recoverDnsError
      },
      setPublicDNS: async () => undefined,
      stopNetworkDetection: facadeSources.stopNetworkDetection,
      startNetworkDetection: async (controller: NetworkCoreController) => {
        world.networkController = controller
      }
    }
  })
}
