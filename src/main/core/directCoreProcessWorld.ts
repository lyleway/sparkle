// [INPUT] directCoreProcess::DirectCoreHost/DirectCoreLaunchOptions (POS: 非 service 模式的 mihomo 子进程) ·
//         startupHook::CoreHookWaiter (POS: 内核启动钩子文件) · node:test
// [OUTPUT] world · resetWorld · restoreWorld · loadModule · launchOptions · createHook · createHost · deferred · track ·
//          say · settle · setPlatform · controllerReadyLine · controllerListenErrorLine · FakeChild · Deferred · Tracked
// [POS] 测试专用：directCoreProcess 行为测试的共享替身与场景工具。world 是替身（子进程、日志、通知、内核初始化、
//       重启预算、宿主）读写的唯一状态，FakeChild 以内存流模拟 mihomo 子进程的输出与退出事件，用例通过它们编排场景、读取观察结果。
import { EventEmitter } from 'node:events'
import os from 'node:os'
import { mock } from 'node:test'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate as settle } from 'node:timers/promises'
import type { DirectCoreHost, DirectCoreLaunchOptions } from './directCoreProcess'
import type { CoreHookWaiter } from './startupHook'

export { settle }

export class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  pid: number | undefined
  killed = false
  unrefCalls = 0

  constructor(pid?: number) {
    super()
    this.pid = pid
  }

  unref(): void {
    this.unrefCalls += 1
  }
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export interface Tracked<T> {
  state: 'pending' | 'resolved' | 'rejected'
  value: T | undefined
  reason: unknown
}

/** 记录 Promise 的当前状态，让用例能断言「此刻还没完成」。 */
export function track<T>(promise: Promise<T>): Tracked<T> {
  const tracked: Tracked<T> = { state: 'pending', value: undefined, reason: undefined }
  promise.then(
    (value) => {
      tracked.state = 'resolved'
      tracked.value = value
    },
    (reason: unknown) => {
      tracked.state = 'rejected'
      tracked.reason = reason
    }
  )
  return tracked
}

interface SpawnRecord {
  command: string
  args: string[]
  options: { detached: boolean; stdio: unknown; env: unknown }
}

export const world: {
  calls: string[]
  appLogs: string[]
  coreLogs: { info: string; error: string }
  writables: { name: string; level: string }[]
  logChunks: string[]
  notifications: unknown[]
  runtimeConfig: Record<string, unknown>
  retryAllowed: boolean
  spawned: SpawnRecord[]
  child: FakeChild
  stopped: unknown[]
  priorityCalls: [number, number][]
  priorityFailure: Error | undefined
  tunLines: string[]
  initLogLevels: (LogLevel | undefined)[]
  hostStart: () => Promise<Promise<void>[]>
  waitForReady: () => Promise<void>
  completeInitialization: (logLevel: LogLevel | undefined) => Promise<void>
} = {
  calls: [],
  appLogs: [],
  coreLogs: { info: '', error: '' },
  writables: [],
  logChunks: [],
  notifications: [],
  runtimeConfig: {},
  retryAllowed: true,
  spawned: [],
  child: new FakeChild(),
  stopped: [],
  priorityCalls: [],
  priorityFailure: undefined,
  tunLines: [],
  initLogLevels: [],
  hostStart: async () => [],
  waitForReady: async () => undefined,
  completeInitialization: async () => undefined
}

let priorityMock: { mock: { restore(): void } } | undefined
let originalPlatform: PropertyDescriptor | undefined

export function resetWorld(): void {
  world.calls = []
  world.appLogs = []
  world.coreLogs = { info: '', error: '' }
  world.writables = []
  world.logChunks = []
  world.notifications = []
  world.runtimeConfig = {}
  world.retryAllowed = true
  world.spawned = []
  world.child = new FakeChild()
  world.stopped = []
  world.priorityCalls = []
  world.priorityFailure = undefined
  world.tunLines = []
  world.initLogLevels = []
  world.hostStart = async () => []
  world.waitForReady = async () => undefined
  world.completeInitialization = async () => undefined
  priorityMock = mock.method(os, 'setPriority', (pid: number, priority: number) => {
    if (world.priorityFailure) throw world.priorityFailure
    world.priorityCalls.push([pid, priority])
  })
}

export function restoreWorld(): void {
  // 不能用 mock.restoreAll()：它会把 mock.module 注册的进程边界替身一并撤掉。
  priorityMock?.mock.restore()
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
  originalPlatform = undefined
}

export function setPlatform(platform: NodeJS.Platform): void {
  originalPlatform ??= Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform })
}

/** 内核日志里「控制器已监听」与「控制器监听失败」的整行文本，随当前平台变化。 */
export function controllerReadyLine(): string {
  return process.platform === 'win32'
    ? 'RESTful API pipe listening at \\\\.\\pipe\\mihomo\n'
    : 'RESTful API unix listening at /tmp/mihomo.sock\n'
}

export function controllerListenErrorLine(): string {
  const kind = process.platform === 'win32' ? 'pipe' : 'unix'
  return `External controller ${kind} listen error: address already in use\n`
}

export function launchOptions(
  overrides: Partial<DirectCoreLaunchOptions> = {}
): DirectCoreLaunchOptions {
  return {
    corePath: '/opt/sparkle/mihomo',
    spawnArgs: ['-d', '/tmp/work', '-ext-ctl-unix', '/tmp/mihomo.sock'],
    env: { PATH: '/usr/bin' },
    detached: false,
    mihomoCpuPriority: 'PRIORITY_LOW',
    coreStartupMode: 'log',
    hookWaiter: undefined,
    logLevel: undefined,
    ...overrides
  }
}

export interface FakeHook {
  waiter: CoreHookWaiter
  attached: unknown[]
  release(): void
  fail(error: Error): void
}

export function createHook(): FakeHook {
  const gate = deferred<void>()
  const attached: unknown[] = []
  return {
    waiter: {
      promise: gate.promise,
      attachProcess: (child) => {
        attached.push(child)
      }
    },
    attached,
    release: () => gate.resolve(),
    fail: gate.reject
  }
}

export function createHost(): DirectCoreHost {
  return {
    startCore: () => {
      world.calls.push('host.startCore')
      return world.hostStart()
    },
    stopCore: async (force) => {
      world.calls.push(force ? 'host.stopCore:force' : 'host.stopCore')
    },
    restartCore: async () => {
      world.calls.push('host.restartCore')
    }
  }
}

/** 向当前子进程的 stdout / stderr 写一段输出，并等它被所有监听者处理完。 */
export async function say(stream: 'stdout' | 'stderr', text: string): Promise<void> {
  world.child[stream].write(text)
  await settle()
}

let moduleMocked = false

export function loadModule(): typeof import('./directCoreProcess') {
  if (!moduleMocked) {
    moduleMocked = true
    mock.module('child_process', {
      exports: {
        spawn: (command: string, args: string[], options: SpawnRecord['options']) => {
          world.spawned.push({ command, args, options })
          return world.child
        }
      }
    })
    mock.module('../utils/dirs', {
      exports: {
        ensureLogDir: () => {
          world.calls.push('ensureLogDir')
        },
        mihomoIpcPath: () => '/tmp/mihomo.sock',
        mihomoProfileWorkDir: () => '/tmp/profile',
        mihomoWorkDir: () => '/tmp/work'
      }
    })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string) => {
          world.appLogs.push(line)
        },
        createLogWritable: (name: string, level: 'info' | 'error') => {
          world.writables.push({ name, level })
          return new Writable({
            write(chunk: Buffer, _encoding, done) {
              world.coreLogs[level] += chunk.toString()
              done()
            }
          })
        }
      }
    })
    mock.module('../utils/notification', {
      exports: {
        showNotification: async (notification: unknown) => {
          world.notifications.push(notification)
        }
      }
    })
    mock.module('./coreInitialization', {
      exports: {
        completeCoreInitialization: (logLevel: LogLevel | undefined) => {
          world.calls.push('completeInitialization')
          world.initLogLevels.push(logLevel)
          return world.completeInitialization(logLevel)
        },
        startMihomoApiStreamsWithGrace: async () => {
          world.calls.push('startStreamsWithGrace')
        },
        waitForMihomoReady: async () => {
          world.calls.push('waitForMihomoReady')
          await world.waitForReady()
        }
      }
    })
    mock.module('./coreLogNotifications', {
      exports: {
        flushDirectCoreLogNotifications: () => {
          world.calls.push('flushLogNotifications')
        },
        handleDirectCoreLogData: (data: Buffer | string) => {
          world.logChunks.push(data.toString())
        },
        resetDirectCoreLogBuffer: () => {
          world.calls.push('resetLogBuffer')
        }
      }
    })
    mock.module('./coreRetryBudget', { exports: { takeCoreRetry: () => world.retryAllowed } })
    mock.module('./factory', { exports: { getRuntimeConfig: async () => world.runtimeConfig } })
    mock.module('./process-control', {
      exports: {
        stopChildProcess: async (child: unknown) => {
          world.stopped.push(child)
        }
      }
    })
    mock.module('./tunStartupGuard', {
      exports: {
        watchTunStartupLogLine: (line: string) => {
          world.tunLines.push(line)
        }
      }
    })
  }
  return require('./directCoreProcess')
}
