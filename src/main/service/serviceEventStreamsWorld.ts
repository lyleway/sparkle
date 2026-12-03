// [INPUT] scripts/testing/fakeSparkleService.ts::startFakeService (POS: 测试专用的假 sparkle-service，逐请求校验签名) ·
//         key::KeyManager (POS: service 通信的密钥对与签名) · node:test
// [OUTPUT] world · loadFresh · startService · stopService · fake · streams · auth · keyManager · waitFor ·
//          watchUnhandledRejections · event · sysproxyEvent
// [POS] 测试专用：serviceEventStreams 行为测试的共享脚手架——假服务、每个用例全新的模块实例（事件流与鉴权都带进程级状态：
//       连接、重连定时器、密钥）与进程边界替身（服务地址、日志、不可用触发层）。world 是替身读写的唯一状态，
//       用例经 fake()/streams()/auth() 取得当前这一轮的对象。
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startFakeService } from '../../../scripts/testing/fakeSparkleService'
import type { FakeService, ServiceResponder } from '../../../scripts/testing/fakeSparkleService'
import { KeyManager } from './key'

type StreamsModule = typeof import('./serviceEventStreams')
type AuthModule = typeof import('./serviceAuth')

export const world: {
  socketPath: string
  signals: unknown[]
  logs: string[]
  /** 不可用触发层每次被调用时执行；用它让触发层抛错。 */
  onSignal: (() => void) | undefined
} = {
  socketPath: '',
  signals: [],
  logs: [],
  onSignal: undefined
}

let moduleMocked = false
let currentFake: FakeService | undefined
let currentKeyManager: KeyManager | undefined
let currentStreams: StreamsModule | undefined
let currentAuth: AuthModule | undefined

function present<T>(value: T | undefined, name: string): T {
  assert.ok(value, `${name} 尚未就绪`)
  return value
}

export const fake = (): FakeService => present(currentFake, 'fake')
export const keyManager = (): KeyManager => present(currentKeyManager, 'keyManager')
export const streams = (): StreamsModule => present(currentStreams, 'streams')
export const auth = (): AuthModule => present(currentAuth, 'auth')

/** 每个用例拿全新的模块实例，并清空替身记录。 */
export function loadFresh(): void {
  world.signals = []
  world.logs = []
  world.onSignal = undefined
  if (!moduleMocked) {
    mock.module('../utils/dirs', { exports: { serviceIpcPath: () => world.socketPath } })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string) => {
          world.logs.push(line)
        }
      }
    })
    mock.module('./serviceAvailability', {
      exports: {
        scheduleServiceUnavailableFallback: (trigger: unknown) => {
          world.signals.push(trigger)
          world.onSignal?.()
        }
      }
    })
    moduleMocked = true
  }
  delete require.cache[require.resolve('./serviceAuth')]
  delete require.cache[require.resolve('./serviceEventStreams')]
  currentAuth = require('./serviceAuth')
  currentStreams = require('./serviceEventStreams')
}

export async function startService(responder?: ServiceResponder): Promise<void> {
  const service = await startFakeService(responder)
  currentFake = service
  world.socketPath = service.socketPath
  currentKeyManager = new KeyManager()
  currentKeyManager.setKeyPair(
    service.keyPair.publicKey,
    service.keyPair.privateKey,
    service.keyPair.keyId
  )
}

/** 用例结束：停掉两条事件流，关闭假服务。 */
export async function stopService(): Promise<void> {
  currentStreams?.stopServiceCoreEventStream()
  currentStreams?.stopServiceSysproxyEventStream()
  await currentFake?.close()
}

export async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 20_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    assert.ok(Date.now() < deadline, `等待超时：${description}`)
    await sleep(10)
  }
}

/** 收集进程里未处理的拒绝：主进程没有全局兜底，漏掉的拒绝会直接变成崩溃对话框。 */
export function watchUnhandledRejections(): { reasons: unknown[]; stop: () => void } {
  const reasons: unknown[] = []
  const record = (reason: unknown): void => {
    reasons.push(reason)
  }
  process.on('unhandledRejection', record)
  return { reasons, stop: () => process.off('unhandledRejection', record) }
}

export const event = {
  type: 'started',
  time: '2026-12-03T00:00:00Z',
  running: true,
  pid: 7
} as const
export const sysproxyEvent = {
  type: 'guard_changed',
  time: '2026-12-03T00:00:00Z',
  guard: true
} as const
