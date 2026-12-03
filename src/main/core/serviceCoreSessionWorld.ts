// [INPUT] service/serviceErrors::ServiceAPIError (POS: service API 失败的表示与分类) ·
//         service/serviceEventStreams::ServiceCoreEvent (POS: service 事件流) ·
//         serviceCoreLauncher::ServiceCoreConnectionProbe (POS: service 内核的启动前探测与拉起) · node:test
// [OUTPUT] world · resetWorld · loadModule · emitStreamState · emitCoreEvent · createSession · serviceReportsNoCore ·
//          happenedBefore · StreamState
// [POS] serviceCoreSession 行为测试的共享状态与替身：world 是替身（配置、服务 API、事件流、窗口、日志、内核初始化）
//       读写的唯一状态，用例通过它编排场景、读取观察结果；每次 loadModule 都返回全新的会话模块实例。仅供测试使用。
import { mock } from 'node:test'
import { ServiceAPIError } from '../service/serviceErrors'
import type { ServiceCoreEvent } from '../service/serviceEventStreams'
import type { ServiceCoreConnectionProbe } from './serviceCoreLauncher'

export type StreamState = 'connected' | 'disconnected'
type StreamStateHandler = (state: StreamState) => void | Promise<void>
type CoreEventHandler = (event: ServiceCoreEvent) => void | Promise<void>

export const world: {
  mode: 'service' | 'elevated' | undefined
  coreStatus: () => Promise<unknown>
  stopServiceCore: () => Promise<unknown>
  launchServiceCore: (profile: unknown, running: boolean) => Promise<void>
  waitForConnection: (error: unknown) => Promise<ServiceCoreConnectionProbe>
  startMihomoStreams: () => Promise<void>
  refreshControllerClient: () => Promise<void>
  logs: string[]
  sent: string[]
  calls: string[]
  eventHandlers: Set<CoreEventHandler>
  streamHandlers: Set<StreamStateHandler>
  unsubscribed: string[]
} = {
  mode: 'service',
  coreStatus: async () => ({}),
  stopServiceCore: async () => ({}),
  launchServiceCore: async () => undefined,
  waitForConnection: async (error) => ({ reachable: false, running: false, error }),
  startMihomoStreams: async () => undefined,
  refreshControllerClient: async () => undefined,
  logs: [],
  sent: [],
  calls: [],
  eventHandlers: new Set(),
  streamHandlers: new Set(),
  unsubscribed: []
}

export function resetWorld(): void {
  world.mode = 'service'
  world.coreStatus = async () => ({})
  world.stopServiceCore = async () => ({})
  world.launchServiceCore = async () => undefined
  world.waitForConnection = async (error) => ({ reachable: false, running: false, error })
  world.startMihomoStreams = async () => undefined
  world.refreshControllerClient = async () => undefined
  world.logs = []
  world.sent = []
  world.calls = []
  world.eventHandlers = new Set()
  world.streamHandlers = new Set()
  world.unsubscribed = []
}

let moduleMocked = false

export function loadModule(): typeof import('./serviceCoreSession') {
  if (!moduleMocked) {
    mock.module('electron', {
      exports: {
        ipcMain: {
          emit: (channel: string) => {
            world.calls.push(`emit:${channel}`)
            return true
          }
        }
      }
    })
    mock.module('..', {
      exports: {
        mainWindow: {
          webContents: {
            send: (channel: string) => {
              world.sent.push(channel)
              world.calls.push(`send:${channel}`)
            },
            reload: () => world.sent.push('reload')
          }
        }
      }
    })
    mock.module('../config', {
      exports: { getAppConfig: async () => ({ corePermissionMode: world.mode }) }
    })
    mock.module('../service/api', {
      exports: {
        getCoreStatus: () => world.coreStatus(),
        stopCore: () => world.stopServiceCore()
      }
    })
    mock.module('../service/serviceEventStreams', {
      exports: {
        startServiceCoreEventStream: async () => {
          world.calls.push('startEventStream')
        },
        stopServiceCoreEventStream: () => {
          world.calls.push('stopEventStream')
        },
        subscribeServiceCoreEvents: (handler: CoreEventHandler) => {
          world.eventHandlers.add(handler)
          world.calls.push('subscribeEvents')
          return () => {
            world.eventHandlers.delete(handler)
            world.unsubscribed.push('events')
          }
        },
        subscribeServiceCoreEventStream: (handler: StreamStateHandler) => {
          world.streamHandlers.add(handler)
          world.calls.push('subscribeStreamState')
          return () => {
            world.streamHandlers.delete(handler)
            world.unsubscribed.push('streamState')
          }
        }
      }
    })
    mock.module('../utils/delay', { exports: { delay: async () => undefined } })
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
    mock.module('./coreInitialization', {
      exports: {
        startMihomoApiStreams: async () => {
          world.calls.push('startMihomoStreams')
          await world.startMihomoStreams()
        },
        stopMihomoApiStreams: () => {
          world.calls.push('stopMihomoStreams')
        }
      }
    })
    mock.module('./coreLogNotifications', {
      exports: {
        notifyCoreLog: () => {
          world.calls.push('notifyCoreLog')
        }
      }
    })
    mock.module('./mihomoApi', {
      exports: {
        getAxios: async () => {
          world.calls.push('refreshClient')
          await world.refreshControllerClient()
        }
      }
    })
    mock.module('./serviceCoreLauncher', {
      exports: {
        launchServiceCore: (profile: unknown, running: boolean) =>
          world.launchServiceCore(profile, running),
        waitForServiceCoreConnection: (error: unknown) => world.waitForConnection(error)
      }
    })
    moduleMocked = true
  }
  delete require.cache[require.resolve('./serviceCoreSession')]
  return require('./serviceCoreSession')
}

/** 模拟事件流连上/断开：把状态派发给当前所有订阅者，和真实派发器一样逐个等待。 */
export async function emitStreamState(state: StreamState): Promise<void> {
  for (const handler of [...world.streamHandlers]) {
    await handler(state)
  }
}

/** 模拟服务推来一个内核事件：派发给当前所有订阅者，和真实派发器一样逐个等待。 */
export async function emitCoreEvent(event: ServiceCoreEvent): Promise<void> {
  for (const handler of [...world.eventHandlers]) {
    await handler(event)
  }
}

export function createSession(startCore: () => Promise<Promise<void>[]>): {
  session: ReturnType<ReturnType<typeof loadModule>['createServiceCoreSession']>
  startCoreCalls: () => number
} {
  let calls = 0
  const { createServiceCoreSession } = loadModule()
  const session = createServiceCoreSession({
    startCore: () => {
      calls++
      return startCore()
    }
  })
  return { session, startCoreCalls: () => calls }
}

/** 调用记录里 first 出现在 second 之前（两者都必须出现过）。 */
export function happenedBefore(first: string, second: string): boolean {
  const firstAt = world.calls.indexOf(first)
  return firstAt >= 0 && firstAt < world.calls.indexOf(second)
}

export const serviceReportsNoCore = (): Promise<never> =>
  Promise.reject(new ServiceAPIError('进程未运行', { status: 500 }))
