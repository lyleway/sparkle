import assert from 'node:assert/strict'
import { beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'

type InitModule = typeof import('./coreInitialization')

const world: {
  calls: string[]
  logs: string[]
  delays: number[]
  /** immediate：等待立刻结束；never：等待永不结束（用来让被计时的操作先完成）。 */
  delayMode: 'immediate' | 'never'
  sent: string[]
  groupProbes: number
  startTraffic: () => Promise<void>
  groups: () => Promise<unknown>
  uploadRuntimeConfig: () => Promise<void>
  patches: unknown[]
} = {
  calls: [],
  logs: [],
  delays: [],
  delayMode: 'immediate',
  sent: [],
  groupProbes: 0,
  startTraffic: async () => undefined,
  groups: async () => ({}),
  uploadRuntimeConfig: async () => undefined,
  patches: []
}

let initialization: InitModule

const record = (name: string) => (): void => {
  world.calls.push(name)
}

const recordAsync = (name: string) => async (): Promise<void> => {
  world.calls.push(name)
}

function load(): InitModule {
  mock.module('..', {
    exports: {
      mainWindow: { webContents: { send: (channel: string) => world.sent.push(channel) } }
    }
  })
  mock.module('../resolve/gistApi', {
    exports: { uploadRuntimeConfig: () => world.uploadRuntimeConfig() }
  })
  mock.module('../utils/delay', {
    exports: {
      delay: (ms: number) => {
        world.delays.push(ms)
        return world.delayMode === 'immediate'
          ? Promise.resolve()
          : new Promise<void>(() => {
              // 永不结束
            })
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
  mock.module('./coreLifecycle', {
    exports: { runPostCoreReadyLifecycle: recordAsync('postCoreReadyLifecycle') }
  })
  mock.module('./coreRetryBudget', {
    exports: { resetCoreRetryBudget: record('resetRetryBudget') }
  })
  mock.module('./mihomoApi', {
    exports: {
      mihomoGroups: () => {
        world.groupProbes += 1
        return world.groups()
      },
      patchMihomoConfig: async (patch: unknown) => {
        world.patches.push(patch)
      },
      startMihomoTraffic: async () => {
        world.calls.push('traffic.start')
        await world.startTraffic()
      },
      startMihomoConnections: recordAsync('connections.start'),
      startMihomoLogs: recordAsync('logs.start'),
      startMihomoMemory: recordAsync('memory.start'),
      stopMihomoTraffic: record('traffic.stop'),
      stopMihomoConnections: record('connections.stop'),
      stopMihomoLogs: record('logs.stop'),
      stopMihomoMemory: record('memory.stop')
    }
  })
  mock.module('./tunStartupGuard', {
    exports: { verifyTunAfterCoreReady: recordAsync('verifyTun') }
  })
  return require('./coreInitialization')
}

beforeEach(() => {
  world.calls = []
  world.logs = []
  world.delays = []
  world.delayMode = 'immediate'
  world.sent = []
  world.groupProbes = 0
  world.startTraffic = async () => undefined
  world.groups = async () => ({})
  world.uploadRuntimeConfig = async () => undefined
  world.patches = []
  initialization ??= load()
})

describe('mihomo 数据流', () => {
  it('按流量、连接、日志、内存的顺序启动，之后复位自动重启预算', async () => {
    await initialization.startMihomoApiStreams()

    assert.deepEqual(world.calls, [
      'traffic.start',
      'connections.start',
      'logs.start',
      'memory.start',
      'resetRetryBudget'
    ])
  })

  it('一次停掉四条数据流', () => {
    initialization.stopMihomoApiStreams()

    assert.deepEqual(world.calls, ['traffic.stop', 'connections.stop', 'logs.stop', 'memory.stop'])
  })

  it('带宽限启动：按时完成则不记日志', async () => {
    world.delayMode = 'never'

    await initialization.startMihomoApiStreamsWithGrace()

    assert.equal(world.calls.at(-1), 'resetRetryBudget')
    assert.deepEqual(world.logs, [])
    assert.deepEqual(world.delays, [10_000])
  })

  it('带宽限启动：超时只记日志并继续，不抛错', async () => {
    world.startTraffic = () =>
      new Promise<void>(() => {
        // 永不完成：模拟控制器一直不应答
      })

    await initialization.startMihomoApiStreamsWithGrace(2_500)

    assert.deepEqual(world.delays, [2_500])
    assert.match(
      world.logs.join(''),
      /startMihomoApiStreams timed out after 2500ms \(continuing core init\)/
    )
  })

  it('带宽限启动：启动失败也只记日志并继续', async () => {
    world.delayMode = 'never'
    world.startTraffic = () => Promise.reject(new Error('controller refused'))

    await initialization.startMihomoApiStreamsWithGrace()

    assert.match(world.logs.join(''), /controller refused \(continuing core init\)/)
  })

  it('带宽限启动：非 Error 的失败也能记日志', async () => {
    world.delayMode = 'never'
    world.startTraffic = () => Promise.reject('plain text failure')

    await initialization.startMihomoApiStreamsWithGrace()

    assert.match(world.logs.join(''), /plain text failure \(continuing core init\)/)
  })
})

describe('completeCoreInitialization', () => {
  it('通知界面刷新、上传运行时配置、切换日志来源，并异步触发就绪后卫生与 TUN 校验', async () => {
    await initialization.completeCoreInitialization()
    await settle()

    assert.deepEqual(world.sent, ['groupsUpdated', 'rulesUpdated'])
    assert.deepEqual(world.patches, [])
    assert.ok(world.calls.includes('logSource:ws'))
    assert.ok(world.calls.includes('postCoreReadyLifecycle'))
    assert.ok(world.delays.includes(5_000))
    assert.ok(world.calls.includes('verifyTun'))
  })

  it('指定日志级别时把它写回内核配置', async () => {
    await initialization.completeCoreInitialization('debug')

    assert.deepEqual(world.patches, [{ 'log-level': 'debug' }])
  })

  it('上传运行时配置失败会让初始化失败，而不是被吞掉', async () => {
    world.uploadRuntimeConfig = () => Promise.reject(new Error('gist unreachable'))

    await assert.rejects(initialization.completeCoreInitialization(), /gist unreachable/)
    assert.ok(!world.calls.includes('logSource:ws'))
  })
})

describe('waitForMihomoReady', () => {
  it('控制器一可用就返回，不等待', async () => {
    await initialization.waitForMihomoReady()

    assert.equal(world.groupProbes, 1)
    assert.deepEqual(world.delays, [])
  })

  it('控制器暂时不可用：每 100 ms 重试，恢复即返回', async () => {
    let failures = 2
    world.groups = async () => {
      if (failures-- > 0) throw new Error('not ready')
      return {}
    }

    await initialization.waitForMihomoReady()

    assert.equal(world.groupProbes, 3)
    assert.deepEqual(world.delays, [100, 100])
  })

  it('一直不可用：最多重试 30 次后放弃，不抛错', async () => {
    world.groups = () => Promise.reject(new Error('not ready'))

    await initialization.waitForMihomoReady()

    assert.equal(world.groupProbes, 30)
    assert.deepEqual(world.delays, Array<number>(30).fill(100))
  })
})
