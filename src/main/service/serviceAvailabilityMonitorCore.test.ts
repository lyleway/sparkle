import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  createServiceAvailabilityMonitor,
  serviceAvailabilityTiming,
  type ServiceAvailabilityDeps,
  type ServiceUnavailableReport
} from './serviceAvailabilityMonitorCore'

type ProbeOutcome = boolean | 'throw'

interface Harness {
  monitor: ReturnType<typeof createServiceAvailabilityMonitor>
  reports: ServiceUnavailableReport[]
  logs: string[]
  delays: number[]
  probeCalls: () => number
  pauseForAppUpdate: () => void
}

/** 虚拟时钟：delay 只推进时间不真等，所有依赖都是立即完成的微任务，一次 settle 就能跑完一轮取证。 */
function createHarness(
  outcomes: ProbeOutcome[],
  options: {
    registerHandler?: boolean
    probeCostMs?: number
    failingLog?: boolean
    /** 第 N 次 delay 之后进入 App 更新暂停。 */
    pauseAfterDelays?: number
  } = {}
): Harness {
  const { registerHandler = true, probeCostMs = 0, failingLog = false, pauseAfterDelays } = options
  const queue = [...outcomes]
  const reports: ServiceUnavailableReport[] = []
  const logs: string[] = []
  const delays: number[] = []
  let clock = 0
  let probeCalls = 0
  let paused = false

  const deps: ServiceAvailabilityDeps = {
    probe: async () => {
      probeCalls++
      clock += probeCostMs
      const outcome = queue.shift() ?? true
      if (outcome === 'throw') throw new Error('probe exploded')
      return outcome
    },
    now: () => clock,
    delay: async (ms) => {
      delays.push(ms)
      clock += ms
      if (delays.length === pauseAfterDelays) paused = true
    },
    log: async (line) => {
      if (failingLog) throw new Error('log sink is gone')
      logs.push(line)
    },
    shouldSkip: () => paused
  }

  const monitor = createServiceAvailabilityMonitor(deps)
  if (registerHandler) {
    monitor.setHandler(async (report) => {
      reports.push(report)
    })
  }

  return {
    monitor,
    reports,
    logs,
    delays,
    probeCalls: () => probeCalls,
    pauseForAppUpdate: () => {
      paused = true
    }
  }
}

const settle = (): Promise<void> => setImmediate()

describe('service availability monitor', () => {
  it('waits for the trigger debounce before the first probe and stays silent when the service answers', async () => {
    const harness = createHarness([true])

    harness.monitor.schedule(new Error('503'))
    await settle()

    assert.deepEqual(harness.delays, [serviceAvailabilityTiming.triggerDebounceMs])
    assert.equal(harness.probeCalls(), 1)
    assert.deepEqual(harness.reports, [])
    assert.deepEqual(harness.logs, [])
  })

  it('does not report an outage for one failed probe that is followed by a success', async () => {
    const harness = createHarness([false, true])

    harness.monitor.schedule(new Error('core events websocket disconnected'))
    await settle()

    assert.deepEqual(harness.reports, [])
    assert.equal(harness.probeCalls(), 2)
    assert.equal(harness.logs.length, 1)
    assert.match(harness.logs[0], /reachable again after 1 failed probe/)
  })

  it('does not report an outage for failures that a success interrupts', async () => {
    const harness = createHarness([false, false, true])

    harness.monitor.schedule(new Error('503'))
    await settle()

    assert.deepEqual(harness.reports, [])
    assert.match(harness.logs.join(''), /reachable again after 2 failed probe/)
  })

  it('reports an outage once three probes in a row have failed over ten seconds', async () => {
    const harness = createHarness([false, false, false, false])
    const trigger = new Error('connect ECONNREFUSED')

    harness.monitor.schedule(trigger)
    await settle()

    assert.deepEqual(harness.delays, [
      serviceAvailabilityTiming.triggerDebounceMs,
      serviceAvailabilityTiming.probeIntervalMs,
      serviceAvailabilityTiming.probeIntervalMs
    ])
    assert.equal(harness.probeCalls(), 3)
    assert.equal(harness.reports.length, 1)
    assert.equal(harness.reports[0].trigger, trigger)
    assert.equal(harness.reports[0].probes, 3)
    assert.equal(harness.reports[0].elapsedMs, 2 * serviceAvailabilityTiming.probeIntervalMs)
  })

  it('measures the failure span between probe completions, so slow probes count as time passed', async () => {
    const harness = createHarness([false, false, false], { probeCostMs: 3_000 })

    harness.monitor.schedule(new Error('503'))
    await settle()

    assert.equal(harness.reports.length, 1)
    assert.equal(
      harness.reports[0].elapsedMs,
      2 * (serviceAvailabilityTiming.probeIntervalMs + 3_000)
    )
  })

  it('counts a probe that throws as a failed probe', async () => {
    const harness = createHarness(['throw', 'throw', 'throw'])

    harness.monitor.schedule(new Error('503'))
    await settle()

    assert.equal(harness.reports.length, 1)
    assert.equal(harness.reports[0].probes, 3)
  })

  it('runs one investigation at a time and ignores triggers that arrive while it is running', async () => {
    const harness = createHarness([false, false, false])

    for (let index = 0; index < 5; index++) {
      harness.monitor.schedule(new Error(`503 #${index}`))
    }
    await settle()

    assert.equal(harness.probeCalls(), 3)
    assert.equal(harness.reports.length, 1)
    assert.match(String(harness.reports[0].trigger), /503 #0/)
  })

  it('starts a fresh investigation with fresh evidence after the previous one has finished', async () => {
    const harness = createHarness([false, false, true, false, false, false])

    harness.monitor.schedule(new Error('first'))
    await settle()
    assert.equal(harness.reports.length, 0)

    harness.monitor.schedule(new Error('second'))
    await settle()

    assert.equal(harness.reports.length, 1)
    assert.match(String(harness.reports[0].trigger), /second/)
    assert.equal(harness.reports[0].probes, 3)
  })

  it('does nothing while the fallback is paused for an app update', async () => {
    const harness = createHarness([false, false, false])
    harness.pauseForAppUpdate()

    harness.monitor.schedule(new Error('503'))
    await settle()

    assert.deepEqual(harness.delays, [])
    assert.equal(harness.probeCalls(), 0)
    assert.deepEqual(harness.reports, [])
  })

  it('stops investigating without a report when an app update begins during the debounce', async () => {
    const harness = createHarness([false, false, false], { pauseAfterDelays: 1 })

    harness.monitor.schedule(new Error('503'))
    await settle()

    assert.equal(harness.probeCalls(), 0)
    assert.deepEqual(harness.reports, [])
  })

  it('stops investigating without a report when an app update begins between probes', async () => {
    const harness = createHarness([false, false, false], { pauseAfterDelays: 2 })

    harness.monitor.schedule(new Error('503'))
    await settle()

    assert.equal(harness.probeCalls(), 1)
    assert.deepEqual(harness.reports, [])
  })

  it('logs instead of failing when no handler has been registered', async () => {
    const harness = createHarness([false, false, false], { registerHandler: false })

    harness.monitor.schedule(new Error('503'))
    await settle()

    assert.equal(harness.reports.length, 0)
    assert.match(harness.logs.join(''), /handler is not registered/)
  })

  it('logs a failing handler and stays usable for the next investigation', async () => {
    const harness = createHarness([false, false, false, false, false, false])
    let calls = 0
    harness.monitor.setHandler(async () => {
      calls++
      if (calls === 1) throw new Error('handler blew up')
    })

    harness.monitor.schedule(new Error('first'))
    await settle()
    harness.monitor.schedule(new Error('second'))
    await settle()

    assert.equal(calls, 2)
    assert.match(harness.logs.join(''), /fallback failed, Error: handler blew up/)
  })

  it('never lets a broken log sink surface as an unhandled rejection', async () => {
    const harness = createHarness([false, true], { failingLog: true })
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)

    try {
      harness.monitor.schedule(new Error('503'))
      await settle()
      await settle()
    } finally {
      process.off('unhandledRejection', onRejection)
    }

    assert.deepEqual(rejections, [])
  })
})
