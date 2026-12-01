// [INPUT] sparkleGeminiLiveness（被测，每个用例重新加载）· sparkleGeminiLivenessRig（mihomo 控制器与日志的替身）· dedicatedGroupsRig 的开关替身 · dedicatedLivenessCore 的参数 · sparkleGeminiProviderCore::GEMINI_NODE_PROVIDER_ID
// [OUTPUT] gemini专用 存活层的断言：拨号失败触发、按组成员顺序单点拨测（固定的节点先测）、冷却与在途去重、开关门控、各类失败的静默与自愈
// [POS] 存活层平时只纠正内核里的存活标记，不改 provider、不断连接；出口降级时的轮换接线见 sparkleGeminiLivenessRotation.test.ts，轮换决策见 sparkleGeminiExitRotation.test.ts。
// 这里钉死它拨谁、何时拨、什么时候一声不吭。

import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { DEFAULT_GENERAL_DELAY_TEST_URL, GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { GATE_OPEN } from './dedicatedGroupsRig'
import { DEGRADED_FAILURE_THRESHOLD, LIVENESS_LOG_INTERVAL_MS } from './dedicatedLivenessCore'
import { GEMINI_NODE_PROVIDER_ID } from './sparkleGeminiProviderCore'
import type * as GeminiLiveness from './sparkleGeminiLiveness'
import {
  COOLDOWN_MS,
  GROUP_URL,
  NOW,
  drain,
  emit,
  failedDial,
  installMocks,
  loadLiveness,
  resetWorld,
  tested,
  verdictLogs,
  world
} from './sparkleGeminiLivenessRig'

describe('sparkleGeminiLiveness', () => {
  let liveness: typeof GeminiLiveness

  before(installMocks)

  beforeEach(() => {
    resetWorld()
    mock.timers.enable({ apis: ['Date'], now: NOW })
    liveness = loadLiveness()
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it('listens to the core alerts once however often it is started', () => {
    liveness.startSparkleGeminiLiveness(GATE_OPEN)
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    assert.equal(world.listeners.length, 1)
  })

  it('leaves one line when it starts watching, however often it is started', async () => {
    liveness.startSparkleGeminiLiveness(GATE_OPEN)
    liveness.startSparkleGeminiLiveness(GATE_OPEN)
    await drain()

    assert.deepEqual(world.logs, [
      `[SparkleGeminiLiveness]: watching dial failures group=${GEMINI_DEDICATED_GROUP_NAME} cooldown=30s degraded=${DEGRADED_FAILURE_THRESHOLD}/120s\n`
    ])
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
    assert.deepEqual(verdictLogs(), [
      '[SparkleGeminiLiveness]: unreachable n1; first reachable n2\n'
    ])
  })

  it('tests a pinned member first however late it sits in the group order, so a dead pin gets let go', async () => {
    world.group = { ...world.group, now: 'n6', fixed: 'n6' }
    world.unreachable.add('n6')
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.deepEqual(tested(), ['n6', 'n1', 'n2', 'n3'])
    assert.deepEqual(verdictLogs(), [
      '[SparkleGeminiLiveness]: unreachable n6; first reachable n1\n'
    ])
  })

  it('ignores a pin on a node that is not a member: no probe channel exists for it', async () => {
    world.group = { ...world.group, now: 'n1', fixed: 'gone' }
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.deepEqual(tested(), ['n1', 'n2', 'n3', 'n4'])
  })

  it('stops after the batch that holds the first reachable member', async () => {
    world.unreachable = new Set(['n1', 'n2', 'n3', 'n4'])
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.deepEqual(tested(), ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'])
    assert.deepEqual(verdictLogs(), [
      '[SparkleGeminiLiveness]: unreachable n1, n2, n3, n4; first reachable n5\n'
    ])
  })

  it('stays silent when every tested member answers: the failure was not the exit', async () => {
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.equal(world.leafTests.length, 4)
    assert.deepEqual(verdictLogs(), [])
  })

  it('says so when no member answers', async () => {
    world.unreachable = new Set(world.group.all)
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.deepEqual(verdictLogs(), [
      '[SparkleGeminiLiveness]: unreachable n1, n2, n3, n4, n5, n6; first reachable none\n'
    ])
  })

  it('falls back to the default delay-test URL when the group reports none', async () => {
    world.group = { all: ['n1'], now: 'n1' }
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()

    assert.equal(world.leafTests[0]?.url, DEFAULT_GENERAL_DELAY_TEST_URL)
  })

  it('verifies a burst of failures once, and again only after the cooldown if they go on', async () => {
    liveness.startSparkleGeminiLiveness(GATE_OPEN)
    // 三批加起来仍低于降级阈值：这里只看触发与冷却，降级轮换另见下面的用例。
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME), DEGRADED_FAILURE_THRESHOLD - 3)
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

  it('writes the same unreachable conclusion once per interval while the failures go on', async () => {
    world.unreachable.add('n1')
    liveness.startSparkleGeminiLiveness(GATE_OPEN)

    for (let round = 0; round < 3; round++) {
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()
      mock.timers.tick(COOLDOWN_MS)
    }
    assert.equal(verdictLogs().length, 1, 'the same conclusion is not repeated every cooldown')

    mock.timers.tick(LIVENESS_LOG_INTERVAL_MS)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    assert.equal(verdictLogs().length, 2)

    world.unreachable = new Set(['n1', 'n2'])
    mock.timers.tick(COOLDOWN_MS)
    emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
    await drain()
    assert.equal(verdictLogs().length, 3, 'a different conclusion is written right away')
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
    assert.deepEqual(verdictLogs(), [])
  })

  describe('when there is nothing to verify', () => {
    it('is silent while the provider is not in the running config yet', async () => {
      world.providerMissing = true
      liveness.startSparkleGeminiLiveness(GATE_OPEN)

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      assert.deepEqual(verdictLogs(), [])
    })

    it('is silent while the group does not exist', async () => {
      world.groupFailure = new Error('Resource not found')
      liveness.startSparkleGeminiLiveness(GATE_OPEN)

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      assert.deepEqual(world.leafTests, [])
      assert.deepEqual(verdictLogs(), [])
    })

    it('reports any other controller failure once and tries again on the next failure', async () => {
      world.groupFailure = new Error('mihomo is down')
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()
      assert.deepEqual(verdictLogs(), ['[SparkleGeminiLiveness]: refresh error=mihomo is down\n'])

      world.groupFailure = undefined
      mock.timers.tick(COOLDOWN_MS)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      assert.equal(world.leafTests.length, 4)
    })

    it('survives a log file that cannot be written and writes again once it can', async () => {
      world.unreachable.add('n1')
      world.logFails = true
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()
      assert.equal(world.leafTests.length, 4, 'the failed write did not abort the round')

      world.logFails = false
      world.unreachable = new Set(['n1', 'n2'])
      mock.timers.tick(COOLDOWN_MS)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()

      assert.deepEqual(verdictLogs(), [
        '[SparkleGeminiLiveness]: unreachable n1, n2; first reachable n3\n'
      ])
    })
  })
})
