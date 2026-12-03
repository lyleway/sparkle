// [INPUT] node:test · node:timers/promises
// [OUTPUT] world · resetWorld · loadTunStartupGuard · advance · Notification · RECOVERY_DEBOUNCE_MS ·
//          TUN_PERMISSION_TIMEOUT_MS · PERMISSION_ERROR_LINE
// [POS] tunStartupGuard 行为测试的共享状态与替身：world 是配置、授权、日志、通知、重启等替身读写的唯一状态，
//       授权替身还记录每次授权请求收到的 signal。仅供测试使用。

import { mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'

type CorePermissionMode = 'elevated' | 'service' | undefined

export interface Notification {
  title: string
  body?: string
  variant?: string
}

export const RECOVERY_DEBOUNCE_MS = 3_000
export const TUN_PERMISSION_TIMEOUT_MS = 60_000
export const PERMISSION_ERROR_LINE =
  'Start TUN listening error: configure tun interface: operation not permitted'

export const world: {
  tunEnabled: boolean
  mode: CorePermissionMode
  core: string
  hasSetuid: boolean
  setuidChecks: number
  grantImpl: (cores: string[], signal: AbortSignal | undefined) => Promise<void>
  grants: string[][]
  grantSignals: Array<AbortSignal | undefined>
  restartImpl: () => Promise<void>
  restarts: number
  logs: string[]
  notifications: Notification[]
  sysProxyEnabled: boolean
  patches: unknown[]
  sysProxyCalls: unknown[][]
} = {
  tunEnabled: true,
  mode: 'elevated',
  core: 'mihomo',
  hasSetuid: false,
  setuidChecks: 0,
  grantImpl: async () => undefined,
  grants: [],
  grantSignals: [],
  restartImpl: async () => undefined,
  restarts: 0,
  logs: [],
  notifications: [],
  sysProxyEnabled: false,
  patches: [],
  sysProxyCalls: []
}

let moduleMocked = false

export function loadTunStartupGuard(): typeof import('./tunStartupGuard') {
  if (!moduleMocked) {
    mock.module('../config', {
      exports: {
        getControledMihomoConfig: async () => ({ tun: { enable: world.tunEnabled } }),
        getAppConfig: async () => ({
          core: world.core,
          corePermissionMode: world.mode,
          sysProxy: { enable: world.sysProxyEnabled },
          onlyActiveDevice: false
        }),
        patchAppConfig: async (patch: unknown) => {
          world.patches.push(patch)
        }
      }
    })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (message: string) => {
          world.logs.push(message)
        }
      }
    })
    mock.module('../utils/notification', {
      exports: {
        showNotification: async (notification: Notification) => {
          world.notifications.push(notification)
        }
      }
    })
    mock.module('./permission', {
      exports: {
        checkCorePermissionSync: () => {
          world.setuidChecks += 1
          return world.hasSetuid
        },
        manualGrantCorePermition: async (cores: string[], options?: { signal?: AbortSignal }) => {
          world.grants.push(cores)
          world.grantSignals.push(options?.signal)
          await world.grantImpl(cores, options?.signal)
        }
      }
    })
    mock.module('../sys/sysproxy', {
      exports: {
        triggerSysProxy: async (...args: unknown[]) => {
          world.sysProxyCalls.push(args)
        }
      }
    })
    mock.module('electron', {
      exports: { BrowserWindow: { getAllWindows: () => [] } }
    })
    mock.module('./manager', {
      exports: {
        restartCore: async () => {
          world.restarts += 1
          await world.restartImpl()
        }
      }
    })
    moduleMocked = true
  }
  delete require.cache[require.resolve('./tunStartupGuard')]
  return require('./tunStartupGuard')
}

/** 推进假时钟，再让回调里的 await 链跑完（timers/promises 的 setImmediate 不受假时钟影响）。 */
export async function advance(ms: number): Promise<void> {
  mock.timers.tick(ms)
  await settle()
  await settle()
}

export function resetWorld(): void {
  world.tunEnabled = true
  world.mode = 'elevated'
  world.core = 'mihomo'
  world.hasSetuid = false
  world.setuidChecks = 0
  world.grantImpl = async () => undefined
  world.grants = []
  world.grantSignals = []
  world.restartImpl = async () => undefined
  world.restarts = 0
  world.logs = []
  world.notifications = []
  world.sysProxyEnabled = false
  world.patches = []
  world.sysProxyCalls = []
}
