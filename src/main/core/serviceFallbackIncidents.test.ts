import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createServiceAvailabilityMonitor } from '../service/serviceAvailabilityMonitorCore'
import {
  createFallback,
  decisionLogs,
  loadServiceModeFallback,
  macOs15,
  macOs26NoService,
  macOs26ServiceRunning,
  resetWorld,
  world,
  type ServiceModeFallbackModule
} from './serviceModeFallbackWorld'

/**
 * 事故重放：真实的取证监视器 + 真实的执行者（含证据规则与回退政策）一起跑，
 * 只有探测结果、宿主副作用与时钟是替身，时钟只有一条（被替换的 Date）。
 */

const oneHourMs = 3_600_000
/** 拒绝结论 10 分钟内有效：首条之外，一小时里最多再多 6 条。 */
const maxRefusalLinesPerHour = 1 + oneHourMs / (10 * 60_000)

let subject: ServiceModeFallbackModule

interface Chain {
  /** 报告一条「服务可能不可用」的线索，并等这一轮取证与后续处理全部结束。 */
  signal(trigger: unknown): Promise<void>
  probes(): number
  startCorePath(): Promise<unknown>
}

function buildChain(probeAnswers: (probeIndex: number) => boolean): Chain {
  let probes = 0
  const fallback = createFallback(subject)
  const monitor = createServiceAvailabilityMonitor({
    probe: async () => probeAnswers(probes++),
    now: () => Date.now(),
    delay: async (ms) => {
      mock.timers.tick(ms)
    },
    log: async (line) => {
      world.logs.push(line)
    },
    shouldSkip: () => false
  })
  monitor.setHandler((report) => fallback.handleServiceUnavailable(report))

  return {
    signal: async (trigger) => {
      monitor.schedule(trigger)
      await settle()
    },
    probes: () => probes,
    startCorePath: () => fallback.fallbackToElevatedCore(false, new Error('Service Unavailable'))
  }
}

/** 取证期间每一轮的探测序列：先按脚本失败几次，之后全部通。 */
const failsThenAnswers =
  (failures: number) =>
  (probeIndex: number): boolean =>
    probeIndex >= failures

/** 每一轮取证的第一次探测失败、第二次通：一次接一次地永远这样抖动。 */
const failsOnceEveryInvestigation = (probeIndex: number): boolean => probeIndex % 2 === 1

function assertServiceModeUntouched(): void {
  assert.deepEqual(world.calls, [])
  assert.deepEqual(world.patches, [])
  assert.deepEqual(world.notifications, [])
  assert.deepEqual(decisionLogs(), [])
  assert.equal(world.environmentReads, 0)
}

beforeEach(() => {
  resetWorld()
  mock.timers.enable({ apis: ['Date'] })
  mock.timers.setTime(1_000_000)
  subject = loadServiceModeFallback()
})

afterEach(() => {
  mock.timers.reset()
})

for (const [label, environment] of [
  ['macOS 15 with a running service', macOs15],
  ['macOS 26 with a running service', macOs26ServiceRunning]
] as const) {
  describe(`transient signals leave service mode alone (${label})`, () => {
    beforeEach(() => {
      world.environment = environment
    })

    it('waking from sleep: the event stream closes, the first probe fails, the next one answers', async () => {
      const chain = buildChain(failsThenAnswers(1))

      await chain.signal(new Error('core events websocket disconnected'))

      assert.equal(chain.probes(), 2)
      assertServiceModeUntouched()
      assert.match(world.logs.join(''), /reachable again after 1 failed probe/)
    })

    it('two failed probes in a row are still not an outage if the third one answers', async () => {
      const chain = buildChain(failsThenAnswers(2))

      await chain.signal(new Error('connect ECONNRESET'))

      assert.equal(chain.probes(), 3)
      assertServiceModeUntouched()
    })

    it('a storm of 503 responses from the core controller while the service itself answers', async () => {
      const chain = buildChain(() => true)

      for (let response = 0; response < 60; response++) {
        mock.timers.tick(200)
        await chain.signal(new Error('Request failed with status code 503'))
      }

      assert.ok(chain.probes() >= 1)
      assertServiceModeUntouched()
      assert.deepEqual(world.logs, [])
    })

    it('the same storm when the first probe of the first investigation happens to fail', async () => {
      const chain = buildChain(failsThenAnswers(1))

      for (let response = 0; response < 60; response++) {
        mock.timers.tick(200)
        await chain.signal(new Error('Request failed with status code 503'))
      }

      assertServiceModeUntouched()
    })

    it('a service that keeps flapping, failing once per investigation, for a hundred rounds', async () => {
      const chain = buildChain(failsOnceEveryInvestigation)

      for (let round = 0; round < 100; round++) {
        mock.timers.tick(7_000)
        await chain.signal(new Error('core events websocket disconnected'))
      }

      assert.equal(chain.probes(), 200)
      assertServiceModeUntouched()
    })
  })
}

describe('a real outage', () => {
  it('on macOS 26 with the service installed: refused after three probes, nothing is touched, however long it lasts', async () => {
    world.environment = macOs26ServiceRunning
    const chain = buildChain(() => false)

    await chain.signal(new Error('core events websocket disconnected'))

    assert.equal(chain.probes(), 3)
    assert.deepEqual(world.calls, [])
    assert.deepEqual(world.patches, [])
    assert.deepEqual(world.notifications, [])
    assert.equal(decisionLogs().length, 1)
    assert.match(
      decisionLogs()[0],
      /decision=refuse reason=macos26-service-installed source=async trigger="core events websocket disconnected" probes=3 elapsed_ms=10000 install_state=running os=darwin-25/
    )

    // 再持续一个小时：事件流每次重连失败都会发出新的断开线索，一轮取证结束就又开始下一轮
    const startedAt = Date.now()
    while (Date.now() - startedAt < oneHourMs) {
      mock.timers.tick(15_000)
      await chain.signal(new Error('core events websocket disconnected'))
    }

    assert.deepEqual(world.calls, [])
    assert.deepEqual(world.patches, [])
    assert.ok(decisionLogs().length <= maxRefusalLinesPerHour, `lines: ${decisionLogs().length}`)
    assert.ok(world.environmentReads <= maxRefusalLinesPerHour, `reads: ${world.environmentReads}`)
  })

  it('on macOS 15 the fallback still happens, once, with the evidence in the log', async () => {
    world.environment = macOs15
    const chain = buildChain(() => false)

    await chain.signal(new Error('core events websocket disconnected'))

    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
    assert.equal(world.calls.filter((call) => call.startsWith('startCore')).length, 1)
    assert.deepEqual(world.notifications, ['服务不可用，已切换到非服务模式'])
    assert.equal(decisionLogs().length, 1)
    assert.match(decisionLogs()[0], /decision=fallback source=async .* probes=3 elapsed_ms=10000 /)
  })

  it('on macOS 15 with a running core: the password prompt comes first, and declining it leaves service mode exactly as it was', async () => {
    world.environment = macOs15
    world.coreServing = true
    world.authorizeImpl = async () => 'declined'
    const chain = buildChain(() => false)

    await chain.signal(new Error('core events websocket disconnected'))

    assert.deepEqual(world.calls, ['host.authorizeElevatedCore'])
    assert.deepEqual(world.patches, [])
    assert.deepEqual(world.notifications, [])
    assert.equal(decisionLogs().length, 1)
    assert.match(
      decisionLogs()[0],
      /decision=refuse reason=authorization-declined source=async trigger="core events websocket disconnected" probes=3 elapsed_ms=10000 /
    )
  })

  it('on macOS 15 with a running core: agreeing to the prompt lets the fallback go ahead, prompt first', async () => {
    world.environment = macOs15
    world.coreServing = true
    const chain = buildChain(() => false)

    await chain.signal(new Error('core events websocket disconnected'))

    assert.equal(world.calls[0], 'host.authorizeElevatedCore')
    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
    assert.equal(decisionLogs().length, 1)
    assert.match(decisionLogs()[0], /decision=fallback source=async /)
  })

  it('a prompt left unanswered through an hour-long outage is asked once per cooldown, not once per investigation', async () => {
    world.environment = macOs15
    world.coreServing = true
    world.authorizeImpl = async () => 'declined'
    const chain = buildChain(() => false)
    await chain.signal(new Error('core events websocket disconnected'))

    const startedAt = Date.now()
    while (Date.now() - startedAt < oneHourMs) {
      mock.timers.tick(15_000)
      await chain.signal(new Error('core events websocket disconnected'))
    }

    const prompts = world.calls.filter((call) => call === 'host.authorizeElevatedCore').length
    assert.ok(prompts <= maxRefusalLinesPerHour, `prompts: ${prompts}`)
    assert.ok(decisionLogs().length <= maxRefusalLinesPerHour, `lines: ${decisionLogs().length}`)
    assert.deepEqual(world.patches, [])
  })

  it('on macOS 26 without any installed service the fallback still happens', async () => {
    world.environment = macOs26NoService
    const chain = buildChain(() => false)

    await chain.signal(new Error('connect ENOENT /tmp/sparkle-service.sock'))

    assert.deepEqual(world.patches, [{ corePermissionMode: 'elevated' }])
  })

  it('while starting the core on macOS 26: the user gets a plain message and the recovery channel is open', async () => {
    world.environment = macOs26ServiceRunning
    const chain = buildChain(() => true)

    await assert.rejects(chain.startCorePath(), (error: unknown) => {
      assert.ok(error instanceof subject.ServiceFallbackRefusedError)
      assert.equal(String(error), error.message)
      assert.match(String(error), /^服务暂时无法连接，已保持服务模式/)
      return true
    })

    assert.deepEqual(world.calls, ['session.openRecoveryChannel'])
    assert.deepEqual(world.patches, [])
    assert.deepEqual(world.notifications, [])
  })
})
