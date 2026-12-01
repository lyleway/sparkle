// [INPUT] sparkleGeminiLiveness（被测，每个用例重新加载；mihomo 控制器与日志用替身）· dedicatedGroupsRig 的开关替身 · sparkleGeminiProviderCore::GEMINI_NODE_PROVIDER_ID
// [OUTPUT] gemini专用 存活层的断言：拨号失败触发、按组成员顺序单点拨测、冷却与在途去重、开关门控、各类失败的静默与自愈
// [POS] 存活层只纠正内核里的存活标记，不改 provider、不断连接、不换队首；这里钉死它拨谁、何时拨、什么时候一声不吭。

import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { DEFAULT_GENERAL_DELAY_TEST_URL, GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { GATE_OPEN } from './dedicatedGroupsRig'
import { flush } from './groupFailoverEngineHarness'
import { GEMINI_NODE_PROVIDER_ID } from './sparkleGeminiProviderCore'
import type * as GeminiLiveness from './sparkleGeminiLiveness'

const NOW = 1_700_000_000_000
const COOLDOWN_MS = 30_000
/** 与默认测试 URL 刻意不同：证明拨测用的是组自己的 URL，而不是写死的默认值。 */
const GROUP_URL = 'https://probe.example/generate_204'

interface LeafTest {
  provider: string
  node: string
  url: string
  timeoutMs: number
}

const world = {
  group: { all: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'], testUrl: GROUP_URL } as {
    all: string[]
    testUrl?: string
  },
  groupFailure: undefined as undefined | Error,
  unreachable: new Set<string>(),
  /** 拨测一律报「找不到资源」（provider 还没进入运行配置）。 */
  providerMissing: false,
  leafTests: [] as LeafTest[],
  /** 每次拨测给出结果之前调用，可以挂起拨测。 */
  onLeafTest: undefined as undefined | (() => Promise<void>),
  listeners: [] as Array<(log: ControllerLog) => void>,
  logs: [] as string[],
  logFails: false
}

function resetWorld(): void {
  world.group = { all: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'], testUrl: GROUP_URL }
  world.groupFailure = undefined
  world.unreachable = new Set()
  world.providerMissing = false
  world.leafTests = []
  world.onLeafTest = undefined
  world.listeners = []
  world.logs = []
  world.logFails = false
}

/** 内核对一条拨号失败的 TCP 连接打的 warning（真实日志的形状，见 verify:failover 对真实内核的校验）。 */
const failedDial = (group: string): string =>
  `[TCP] dial ${group} (match DomainSuffix/gemini.google.com) 127.0.0.1:62817(curl) --> gemini.google.com:443 error: i/o timeout`

function emit(payload: string, count = 1): void {
  for (let index = 0; index < count; index++) {
    for (const listener of world.listeners) {
      listener({ type: 'warning', payload } as ControllerLog)
    }
  }
}

/** 订阅触发的核实是脱离调用方的后台任务：让它跑完。 */
async function drain(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    await flush()
  }
}

const tested = (): string[] => world.leafTests.map(({ node }) => node)

describe('sparkleGeminiLiveness', () => {
  let liveness: typeof GeminiLiveness

  before(() => {
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string): Promise<void> => {
          if (world.logFails) {
            throw new Error('disk full')
          }
          world.logs.push(line)
        }
      }
    })
    mock.module('./mihomoApi', {
      exports: {
        mihomoGroupDetail: async (): Promise<typeof world.group> => {
          if (world.groupFailure) {
            throw world.groupFailure
          }
          return world.group
        },
        mihomoProviderLeafDelay: async (
          provider: string,
          node: string,
          url: string,
          timeoutMs: number
        ): Promise<{ delay: number }> => {
          world.leafTests.push({ provider, node, url, timeoutMs })
          await world.onLeafTest?.()
          if (world.providerMissing) {
            throw new Error('Resource not found')
          }
          if (world.unreachable.has(node)) {
            throw new Error('An error occurred in the delay test')
          }
          return { delay: 120 }
        },
        subscribeMihomoAlerts: (listener: (log: ControllerLog) => void): (() => void) => {
          world.listeners.push(listener)
          return () => undefined
        }
      }
    })
  })

  beforeEach(() => {
    resetWorld()
    mock.timers.enable({ apis: ['Date'], now: NOW })
    delete require.cache[require.resolve('./sparkleGeminiLiveness')]
    liveness = require('./sparkleGeminiLiveness') as typeof GeminiLiveness
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it('listens to the core alerts once however often it is started', () => {
    liveness.startSparkleGeminiLiveness(GATE_OPEN)
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    assert.equal(world.listeners.length, 1)
  })

  it('tests the members in group order with the group’s own URL once a dial fails on the group', async () => {
    world.unreachable.add('n1')
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.deepEqual(world.leafTests, [
      { provider: GEMINI_NODE_PROVIDER_ID, node: 'n1', url: GROUP_URL, timeoutMs: 5000 },
      { provider: GEMINI_NODE_PROVIDER_ID, node: 'n2', url: GROUP_URL, timeoutMs: 5000 },
      { provider: GEMINI_NODE_PROVIDER_ID, node: 'n3', url: GROUP_URL, timeoutMs: 5000 },
      { provider: GEMINI_NODE_PROVIDER_ID, node: 'n4', url: GROUP_URL, timeoutMs: 5000 }
    ])
    assert.deepEqual(world.logs, ['[SparkleGeminiLiveness]: unreachable n1; first reachable n2\n'])
  })

  it('stops after the batch that holds the first reachable member', async () => {
    world.unreachable = new Set(['n1', 'n2', 'n3', 'n4'])
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.deepEqual(tested(), ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'])
    assert.deepEqual(world.logs, [
      '[SparkleGeminiLiveness]: unreachable n1, n2, n3, n4; first reachable n5\n'
    ])
  })

  it('stays silent when every tested member answers: the failure was not the exit', async () => {
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.equal(world.leafTests.length, 4)
    assert.deepEqual(world.logs, [])
  })

  it('says so when no member answers', async () => {
    world.unreachable = new Set(world.group.all)
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.deepEqual(world.logs, [
      '[SparkleGeminiLiveness]: unreachable n1, n2, n3, n4, n5, n6; first reachable none\n'
    ])
  })

  it('falls back to the default delay-test URL when the group reports none', async () => {
    world.group = { all: ['n1'] }
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.equal(world.leafTests[0]?.url, DEFAULT_GENERAL_DELAY_TEST_URL)
  })

  it('verifies a burst of failures once, and again only after the cooldown if they go on', async () => {
    liveness.startSparkleGeminiLiveness(GATE_OPEN)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME), 200)
    await drain()
    assert.equal(world.leafTests.length, 4)

    mock.timers.tick(COOLDOWN_MS - 1)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    assert.equal(world.leafTests.length, 4, 'cooling down')

    mock.timers.tick(1)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    assert.equal(world.leafTests.length, 8)
  })

  it('does not start a second round while one is still testing', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    world.onLeafTest = () => held
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    mock.timers.tick(COOLDOWN_MS)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    assert.equal(world.leafTests.length, 4, 'the first round is still in flight')

    world.onLeafTest = undefined
    release()
    await drain()
    mock.timers.tick(COOLDOWN_MS)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    assert.equal(world.leafTests.length, 8)
  })

  it('does not test anything while the gemini group is switched off, and resumes once it is on', async () => {
    let open = false
    liveness.startSparkleGeminiLiveness(async () => open)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    assert.deepEqual(world.leafTests, [])

    open = true
    mock.timers.tick(COOLDOWN_MS)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.equal(world.leafTests.length, 4)
  })

  it('treats an unreadable switch as “skip this time”', async () => {
    let failing = true
    liveness.startSparkleGeminiLiveness(async () => {
      if (failing) {
        throw new Error('config unreadable')
      }
      return true
    })

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    assert.deepEqual(world.leafTests, [])

    failing = false
    mock.timers.tick(COOLDOWN_MS)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.equal(world.leafTests.length, 4)
  })

  it('reacts only to failed TCP dials on its own group', async () => {
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial('🎯 agy 专用'), 20)
    emit(failedDial('grok 专用'), 20)
    emit(`because ${GEMINI_DEDICATED_GROUP_NAME} failed multiple times, activate health check`, 20)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME).replace('[TCP]', '[UDP]'), 20)
    await drain()

    assert.deepEqual(world.leafTests, [])
    assert.deepEqual(world.logs, [])
  })

  describe('when there is nothing to verify', () => {
    it('is silent while the provider is not in the running config yet', async () => {
      world.providerMissing = true
      liveness.startSparkleGeminiLiveness(GATE_OPEN)

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      assert.deepEqual(world.logs, [])
    })

    it('is silent while the group does not exist', async () => {
      world.groupFailure = new Error('Resource not found')
      liveness.startSparkleGeminiLiveness(GATE_OPEN)

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      assert.deepEqual(world.leafTests, [])
      assert.deepEqual(world.logs, [])
    })

    it('reports any other controller failure once and tries again on the next failure', async () => {
      world.groupFailure = new Error('mihomo is down')
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()
      assert.deepEqual(world.logs, ['[SparkleGeminiLiveness]: refresh error=mihomo is down\n'])

      world.groupFailure = undefined
      mock.timers.tick(COOLDOWN_MS)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      assert.equal(world.leafTests.length, 4)
    })

    it('survives a log file that cannot be written', async () => {
      world.unreachable.add('n1')
      world.logFails = true
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      world.logFails = false
      mock.timers.tick(COOLDOWN_MS)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      assert.equal(world.logs.length, 1)
    })
  })
})
