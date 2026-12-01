// [INPUT] dedicatedLivenessCore（存活层共用规则）· tcpDialFailureCore::TCP_DIAL_FAILURE_MEMORY/createTcpDialFailureWatch
// [OUTPUT] 共用规则的断言：参数校准、降级判据（阈值 / 窗口 / 上岗时间锚点）、换出口限频、旧出口隔离、日志限速
// [POS] 存活层共用规则的纯函数层：不碰定时器、不碰网络。agy 与 gemini 存活层的行为见各自的测试。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEGRADED_FAILURE_THRESHOLD,
  DEGRADED_SETTLE_MS,
  DEGRADED_WINDOW_MS,
  LIVENESS_CONCURRENCY,
  LIVENESS_COOLDOWN_MS,
  LIVENESS_LOG_INTERVAL_MS,
  LIVENESS_PROBE_TIMEOUT_MS,
  LIVENESS_QUARANTINE_MS,
  LIVENESS_SWITCH_LIMIT,
  LIVENESS_SWITCH_WINDOW_MS,
  createLogGate,
  createQuarantine,
  createSwitchLimiter,
  isExitDegraded
} from './dedicatedLivenessCore'
import { TCP_DIAL_FAILURE_MEMORY, createTcpDialFailureWatch } from './tcpDialFailureCore'

const NOW = 1_700_000_000_000
const MINUTE_MS = 60_000

describe('存活层的参数', () => {
  it('钉死校准值：改动要连同文档与回放校准一起改', () => {
    // 其余用例都按符号引用这些常量，改值时它们仍会通过：数值本身必须由这里钉住。
    assert.deepEqual(
      {
        cooldownMs: LIVENESS_COOLDOWN_MS,
        probeTimeoutMs: LIVENESS_PROBE_TIMEOUT_MS,
        concurrency: LIVENESS_CONCURRENCY,
        quarantineMs: LIVENESS_QUARANTINE_MS,
        switchLimit: LIVENESS_SWITCH_LIMIT,
        switchWindowMs: LIVENESS_SWITCH_WINDOW_MS,
        logIntervalMs: LIVENESS_LOG_INTERVAL_MS,
        degradedFailures: DEGRADED_FAILURE_THRESHOLD,
        degradedWindowMs: DEGRADED_WINDOW_MS,
        degradedSettleMs: DEGRADED_SETTLE_MS
      },
      {
        cooldownMs: 30_000,
        probeTimeoutMs: 5_000,
        concurrency: 4,
        quarantineMs: 10 * MINUTE_MS,
        switchLimit: 3,
        switchWindowMs: 30 * MINUTE_MS,
        logIntervalMs: 10 * MINUTE_MS,
        degradedFailures: 8,
        degradedWindowMs: 120_000,
        degradedSettleMs: 15_000
      }
    )
  })

  it('降级阈值不超过告警记忆的容量：否则永远数不到', () => {
    assert.ok(DEGRADED_FAILURE_THRESHOLD <= TCP_DIAL_FAILURE_MEMORY)
  })
})

describe('isExitDegraded', () => {
  const GROUP = 'gemini专用'
  const failedDial = (): { payload: string } => ({
    payload: `[TCP] dial ${GROUP} (match DomainSuffix/gemini.google.com) 127.0.0.1:1(curl) --> gemini.google.com:443 error: i/o timeout`
  })
  /** 在 `atMs` 往观察器里喂 `count` 条本组拨号失败。 */
  function watchWith(failures: ReadonlyArray<readonly [atMs: number, count: number]>) {
    const watch = createTcpDialFailureWatch(GROUP, LIVENESS_COOLDOWN_MS)
    for (const [atMs, count] of failures) {
      for (let index = 0; index < count; index++) {
        watch.observe(failedDial(), atMs)
      }
    }
    return watch
  }

  it('窗口内失败数够阈值才算降级，差一条不算', () => {
    const since = NOW - 10 * MINUTE_MS
    assert.equal(isExitDegraded(watchWith([[NOW, DEGRADED_FAILURE_THRESHOLD]]), NOW, since), true)
    assert.equal(
      isExitDegraded(watchWith([[NOW, DEGRADED_FAILURE_THRESHOLD - 1]]), NOW, since),
      false
    )
  })

  it('窗口边缘：刚好落在窗口边界上的失败还算，差 1 毫秒就不算', () => {
    const since = NOW - 10 * MINUTE_MS
    const edge = watchWith([[NOW - DEGRADED_WINDOW_MS, DEGRADED_FAILURE_THRESHOLD]])
    const beyond = watchWith([[NOW - DEGRADED_WINDOW_MS - 1, DEGRADED_FAILURE_THRESHOLD]])

    assert.equal(isExitDegraded(edge, NOW, since), true)
    assert.equal(isExitDegraded(beyond, NOW, since), false)
  })

  it('只数当前出口上岗以来的失败：之前的失败属于被换下的出口', () => {
    const watch = watchWith([[NOW - 60_000, DEGRADED_FAILURE_THRESHOLD]])

    assert.equal(isExitDegraded(watch, NOW, NOW - 120_000), true, '失败发生在上岗之后')
    assert.equal(isExitDegraded(watch, NOW, NOW - 30_000), false, '失败发生在上岗之前')
  })

  it('站稳之前的失败不算：那是上一个出口上发起的连接超时才记下的', () => {
    const since = NOW - 60_000
    const settledAt = since + DEGRADED_SETTLE_MS

    assert.equal(
      isExitDegraded(watchWith([[settledAt - 1, DEGRADED_FAILURE_THRESHOLD]]), NOW, since),
      false
    )
    assert.equal(
      isExitDegraded(watchWith([[settledAt, DEGRADED_FAILURE_THRESHOLD]]), NOW, since),
      true
    )
  })

  it('刚上岗不满站稳时间：没有可数的失败，立刻判定也不会降级', () => {
    const watch = watchWith([[NOW, DEGRADED_FAILURE_THRESHOLD]])

    assert.equal(isExitDegraded(watch, NOW, NOW), false)
    assert.equal(isExitDegraded(watch, NOW, NOW - DEGRADED_SETTLE_MS + 1), false)
  })

  it('一场失败一半发生在上岗之前：只数上岗之后的那一半', () => {
    const watch = watchWith([
      [NOW - 90_000, DEGRADED_FAILURE_THRESHOLD - 1],
      [NOW - 10_000, 1]
    ])

    assert.equal(isExitDegraded(watch, NOW, NOW - 120_000), true)
    assert.equal(isExitDegraded(watch, NOW, NOW - 60_000), false)
  })

  it('时钟回拨（上岗时间在「未来」）：按没有证据处理，不会因此换出口', () => {
    const watch = watchWith([[NOW, DEGRADED_FAILURE_THRESHOLD]])

    assert.equal(isExitDegraded(watch, NOW, NOW + MINUTE_MS), false)
  })
})

describe('createSwitchLimiter', () => {
  const MINUTE_WINDOW = 30 * MINUTE_MS

  it('窗口内没换满上限就能换，换满就不能', () => {
    const limiter = createSwitchLimiter(3, MINUTE_WINDOW)

    for (let index = 0; index < 3; index++) {
      assert.equal(limiter.canSwitch(NOW + index), true)
      limiter.record(NOW + index)
    }

    assert.equal(limiter.canSwitch(NOW + 3), false)
  })

  it('窗口边缘：刚好满一个窗口的记录已经过期，差 1 毫秒还算在内', () => {
    const limiter = createSwitchLimiter(1, MINUTE_WINDOW)
    limiter.record(NOW)

    assert.equal(limiter.canSwitch(NOW + MINUTE_WINDOW - 1), false)
    assert.equal(limiter.canSwitch(NOW + MINUTE_WINDOW), true)
  })

  it('过期的记录不再占名额，名额按最早的记录逐个释放', () => {
    const limiter = createSwitchLimiter(2, MINUTE_WINDOW)
    limiter.record(NOW)
    limiter.record(NOW + 10 * MINUTE_MS)

    assert.equal(limiter.canSwitch(NOW + 20 * MINUTE_MS), false)
    assert.equal(limiter.canSwitch(NOW + MINUTE_WINDOW), true)
    limiter.record(NOW + MINUTE_WINDOW)
    assert.equal(limiter.canSwitch(NOW + MINUTE_WINDOW + 1), false)
    assert.equal(limiter.canSwitch(NOW + 40 * MINUTE_MS), true)
  })

  it('时钟回拨：「未来」的记录按已过期处理，限频不会长达回拨的幅度', () => {
    const limiter = createSwitchLimiter(1, MINUTE_WINDOW)
    limiter.record(NOW)

    assert.equal(limiter.canSwitch(NOW - 5 * MINUTE_MS), true)
  })
})

describe('createQuarantine', () => {
  const HOLD_MS = 10 * MINUTE_MS

  it('隔离期内按节点名拦住，其它节点不受影响', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)

    assert.equal(quarantine.has('台湾-1', NOW), true)
    assert.equal(quarantine.has('台湾-2', NOW), false)
  })

  it('边缘：差 1 毫秒还在隔离，满期即放行', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)

    assert.equal(quarantine.has('台湾-1', NOW + HOLD_MS - 1), true)
    assert.equal(quarantine.has('台湾-1', NOW + HOLD_MS), false)
  })

  it('再次加入会重新计时', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)
    quarantine.add('台湾-1', NOW + 8 * MINUTE_MS)

    assert.equal(quarantine.has('台湾-1', NOW + 15 * MINUTE_MS), true)
  })

  it('加入时顺手清掉已满期的旧条目，内存不随换出口次数增长', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)
    quarantine.add('台湾-2', NOW + HOLD_MS)

    assert.equal(quarantine.has('台湾-1', NOW + HOLD_MS - 1), false, '满期的条目已被清掉')
    assert.equal(quarantine.has('台湾-2', NOW + HOLD_MS), true)
  })

  it('时钟回拨：「未来」的条目按已满期处理', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)

    assert.equal(quarantine.has('台湾-1', NOW - MINUTE_MS), false)
  })
})

describe('createLogGate', () => {
  const INTERVAL_MS = 10 * MINUTE_MS

  it('同一个结论在间隔内只放行第一次，不同结论各自计时', () => {
    const gate = createLogGate(INTERVAL_MS)

    assert.equal(gate.allow('rate-limited', NOW), true)
    assert.equal(gate.allow('rate-limited', NOW + 1), false)
    assert.equal(gate.allow('no-candidate', NOW + 1), true)
  })

  it('边缘：差 1 毫秒还在间隔内，满间隔就再放行一次并重新计时', () => {
    const gate = createLogGate(INTERVAL_MS)
    gate.allow('rate-limited', NOW)

    assert.equal(gate.allow('rate-limited', NOW + INTERVAL_MS - 1), false)
    assert.equal(gate.allow('rate-limited', NOW + INTERVAL_MS), true)
    assert.equal(gate.allow('rate-limited', NOW + INTERVAL_MS + 1), false)
  })

  it('被拦下的不顺延：持续的故障每个间隔仍有一条记录', () => {
    const gate = createLogGate(INTERVAL_MS)
    gate.allow('rate-limited', NOW)
    gate.allow('rate-limited', NOW + INTERVAL_MS - 1)

    assert.equal(gate.allow('rate-limited', NOW + INTERVAL_MS), true)
  })

  it('时钟回拨：「未来」的记录按已过期处理', () => {
    const gate = createLogGate(INTERVAL_MS)
    gate.allow('rate-limited', NOW)

    assert.equal(gate.allow('rate-limited', NOW - MINUTE_MS), true)
  })
})
