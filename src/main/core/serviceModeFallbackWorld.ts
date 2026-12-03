// [INPUT] node:test · serviceFallbackPolicyCore::ServiceFallbackInput (POS: 「service 不可用时能否改回非服务模式」的政策) ·
//         tunStartupGuardCore::ElevatedCorePermission (POS: TUN 启动守卫的纯判定层)
// [OUTPUT] world · resetWorld · loadServiceModeFallback · createFallback · decisionLogs · macOs15 ·
//          macOs26ServiceRunning · macOs26ServiceStopped · macOs26NoService · AppConfigFixture ·
//          ServiceModeFallbackModule
// [POS] serviceModeFallback 行为测试的共享状态与替身：world 是替身（配置、窗口、通知、日志、会话、环境、内核存活与授权）
//       读写的唯一状态，所有副作用按发生顺序记入 world.calls，用例通过它编排场景、读取观察结果。仅供测试使用。

import { mock } from 'node:test'
import type { ServiceFallbackInput } from './serviceFallbackPolicyCore'
import type { ElevatedCorePermission } from './tunStartupGuardCore'

export type ServiceModeFallbackModule = typeof import('./serviceModeFallback')

export interface AppConfigFixture {
  corePermissionMode?: 'service' | 'elevated'
  sysProxy?: { enable: boolean; settingMode?: 'service' | 'exec'; guard?: boolean }
  autoSetDNSMode?: 'service' | 'exec' | 'none'
}

export const macOs15: ServiceFallbackInput = {
  platform: 'darwin',
  osRelease: '24.6.0',
  installState: 'running'
}
export const macOs26ServiceRunning: ServiceFallbackInput = {
  platform: 'darwin',
  osRelease: '25.5.0',
  installState: 'running'
}
export const macOs26ServiceStopped: ServiceFallbackInput = {
  ...macOs26ServiceRunning,
  installState: 'stopped'
}
export const macOs26NoService: ServiceFallbackInput = {
  ...macOs26ServiceRunning,
  installState: 'not-installed'
}

export const world: {
  appConfig: AppConfigFixture
  skipForAppUpdate: boolean
  environment: ServiceFallbackInput
  environmentReads: number
  /** 服务内核是否仍在响应；探测次数单独计数，不进 calls（只有授权这个会弹框的动作进 calls）。 */
  coreServing: boolean
  coreProbes: number
  authorizeImpl: () => Promise<ElevatedCorePermission>
  calls: string[]
  logs: string[]
  notifications: string[]
  patches: unknown[]
  startCoreImpl: () => Promise<Promise<void>[]>
  openRecoveryChannelImpl: () => Promise<void>
} = {
  appConfig: {},
  skipForAppUpdate: false,
  environment: macOs15,
  environmentReads: 0,
  coreServing: false,
  coreProbes: 0,
  authorizeImpl: async () => 'ready',
  calls: [],
  logs: [],
  notifications: [],
  patches: [],
  startCoreImpl: async () => [],
  openRecoveryChannelImpl: async () => undefined
}

export function resetWorld(): void {
  world.appConfig = { corePermissionMode: 'service' }
  world.skipForAppUpdate = false
  world.environment = macOs15
  world.environmentReads = 0
  world.coreServing = false
  world.coreProbes = 0
  world.authorizeImpl = async () => 'ready'
  world.calls = []
  world.logs = []
  world.notifications = []
  world.patches = []
  world.startCoreImpl = async () => []
  world.openRecoveryChannelImpl = async () => undefined
}

let effectsMocked = false

/** 首次调用时替换执行者的全部副作用依赖；每次调用都返回一份全新的模块实例，错误类与执行者因此来自同一份。 */
export function loadServiceModeFallback(): ServiceModeFallbackModule {
  if (!effectsMocked) {
    const windowStub = (name: string): unknown => ({
      webContents: {
        send: (channel: string) => world.calls.push(`${name}.send:${channel}`),
        reload: () => world.calls.push(`${name}.reload`)
      }
    })
    mock.module('..', { exports: { mainWindow: windowStub('mainWindow') } })
    mock.module('../resolve/floatingWindow', {
      exports: { floatingWindow: windowStub('floatingWindow') }
    })
    mock.module('../config', {
      exports: {
        getAppConfig: async () => world.appConfig,
        patchAppConfig: async (patch: unknown) => {
          world.calls.push('config.patch')
          world.patches.push(patch)
        }
      }
    })
    mock.module('../service/fallback', {
      exports: { shouldSkipServiceUnavailableFallback: () => world.skipForAppUpdate }
    })
    mock.module('../service/serviceEventStreams', {
      exports: {
        stopServiceSysproxyEventStream: () => {
          world.calls.push('sysproxyStream.stop')
        }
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
          world.notifications.push(title)
        }
      }
    })
    effectsMocked = true
  }
  delete require.cache[require.resolve('./serviceModeFallback')]
  return require('./serviceModeFallback')
}

export function createFallback(
  subject: ServiceModeFallbackModule
): ReturnType<ServiceModeFallbackModule['createServiceModeFallback']> {
  return subject.createServiceModeFallback({
    startCore: async (detached) => {
      world.calls.push(`startCore:${detached}`)
      return world.startCoreImpl()
    },
    session: {
      suspendStreams: () => {
        world.calls.push('session.suspendStreams')
      },
      releaseChannel: () => {
        world.calls.push('session.releaseChannel')
      },
      openRecoveryChannel: async () => {
        world.calls.push('session.openRecoveryChannel')
        await world.openRecoveryChannelImpl()
      }
    },
    environment: async () => {
      world.environmentReads++
      return world.environment
    },
    isCoreServing: async () => {
      world.coreProbes++
      return world.coreServing
    },
    authorizeElevatedCore: async () => {
      world.calls.push('host.authorizeElevatedCore')
      return world.authorizeImpl()
    }
  })
}

export const decisionLogs = (): string[] =>
  world.logs.filter((line) => line.startsWith('[ServiceFallback]'))
