// [INPUT] agyHealthCore（被测）· agyHealthWorld（共用夹具）· src/main/core/sparkleAgyStallReplayWorld（真实卡死时间线与日志记录形状）
// [OUTPUT] （无导出，仅测试）agy 出口卡死验收的取证规则断言：处置预算、真实时间线回放出的卡死段、日志里的失败与请求计数
// [POS] 验收脚本自己必须可信：说「没有卡死」就真的没有卡死。这里用 2026-12-03 的真实时间线钉住卡死段的判定，
//       预算则钉成「小于 agy 自己放弃重试的时间」，预算被谁改松了这里会立刻红；从日志到结论的三步在 agyHealthVerdict.test.ts。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import {
  AGY_RETRY_BUDGET_MS,
  STALL_HANDLING_BUDGET_MS,
  collectStalls,
  countExitRequests,
  findStallEpisodes
} from './agyHealthCore'
import { ONSET, SECOND_MS, change, requestStart } from './agyHealthWorld'

const requireSource = createRequire(import.meta.url)
const {
  HEALTHY_DAY_SECONDS,
  ISOLATED_BLIP_13_44,
  TLS_STALL_15_06,
  TLS_STALL_15_21,
  generationAttemptRecord,
  replayTimes
} = requireSource(
  '../src/main/core/sparkleAgyStallReplayWorld'
) as typeof import('../src/main/core/sparkleAgyStallReplayWorld')

describe('STALL_HANDLING_BUDGET_MS', () => {
  it('is the takeover grace, one duty tick, a full candidate walk, the verification budget and slack: 225 s', () => {
    assert.equal(STALL_HANDLING_BUDGET_MS, 225_000)
  })

  it('stays under the time agy itself retries a generation request before telling the user', () => {
    assert.ok(STALL_HANDLING_BUDGET_MS < AGY_RETRY_BUDGET_MS)
  })
})

describe('findStallEpisodes', () => {
  it('finds nothing in a healthy day where the same failures only trickle in', () => {
    const midnight = new Date(2026, 11, 2).getTime()
    const times = HEALTHY_DAY_SECONDS.map((second) => midnight + second * SECOND_MS)

    assert.deepEqual(findStallEpisodes(times, []), [])
  })

  it('treats an isolated blip as noise', () => {
    assert.deepEqual(findStallEpisodes(replayTimes(ISOLATED_BLIP_13_44, ONSET), []), [])
  })

  it('turns a sustained stall into one episode, detected the moment the rule can see it', () => {
    const [found, ...rest] = findStallEpisodes(replayTimes(TLS_STALL_15_06, ONSET), [])

    assert.deepEqual(rest, [])
    assert.equal(found.detectedMs, ONSET + 30 * SECOND_MS)
    assert.equal(found.lastFailureMs, ONSET + 442 * SECOND_MS)
    assert.equal(found.pin, undefined)
  })

  it('sees a short but dense stall (only background polling failing) as one episode', () => {
    const [found, ...rest] = findStallEpisodes(replayTimes(TLS_STALL_15_21, ONSET), [])

    assert.deepEqual(rest, [])
    assert.equal(found.detectedMs, ONSET + 69 * SECOND_MS)
    assert.equal(found.lastFailureMs, ONSET + 69 * SECOND_MS)
  })

  it('splits two stalls that are further apart than the freshness limit', () => {
    const hourLater = ONSET + 3600 * SECOND_MS
    const times = [
      ...replayTimes(TLS_STALL_15_06, ONSET),
      ...replayTimes(TLS_STALL_15_06, hourLater)
    ]

    assert.deepEqual(
      findStallEpisodes(times, []).map((item) => item.detectedMs),
      [ONSET + 30 * SECOND_MS, hourLater + 30 * SECOND_MS]
    )
  })

  it('counts failures sharing one second once', () => {
    const burst = [0, 100, 200, 300, 400, 500].map((offset) => ONSET + offset)

    assert.deepEqual(findStallEpisodes(burst, []), [])
  })

  it('holds the new exit to the failures that come after its grace period, not the old exit’s stragglers', () => {
    const everyTenSeconds = Array.from({ length: 31 }, (_, index) => ONSET + index * 10 * SECOND_MS)
    const swapped = change(ONSET + 100 * SECOND_MS, { from: 'A', to: 'B' })

    const found = findStallEpisodes(everyTenSeconds, [swapped])

    assert.deepEqual(
      found.map(({ pin, detectedMs, lastFailureMs }) => ({ pin, detectedMs, lastFailureMs })),
      [
        {
          pin: undefined,
          detectedMs: ONSET + 30 * SECOND_MS,
          lastFailureMs: ONSET + 90 * SECOND_MS
        },
        { pin: 'B', detectedMs: ONSET + 190 * SECOND_MS, lastFailureMs: ONSET + 300 * SECOND_MS }
      ]
    )
  })
})

describe('findStallEpisodes across several logs', () => {
  it('treats the exit changes as one timeline, whatever order the log files were read in', () => {
    const everyTenSeconds = Array.from({ length: 61 }, (_, index) => ONSET + index * 10 * SECOND_MS)
    const toB = change(ONSET + 100 * SECOND_MS, { from: 'A', to: 'B' })
    const toC = change(ONSET + 400 * SECOND_MS, { from: 'B', to: 'C' })

    const inOrder = findStallEpisodes(everyTenSeconds, [toB, toC])

    assert.deepEqual(
      inOrder.map(({ pin }) => pin),
      [undefined, 'B', 'C']
    )
    assert.deepEqual(findStallEpisodes(everyTenSeconds, [toC, toB]), inOrder)
  })
})

describe('collectStalls', () => {
  it('keeps the failures inside the window, across every log', () => {
    const sinceMs = ONSET
    const untilMs = ONSET + 600 * SECOND_MS
    const before = generationAttemptRecord(sinceMs - 60 * SECOND_MS)
    const inside = generationAttemptRecord(sinceMs + 30 * SECOND_MS)
    const alsoInside = generationAttemptRecord(sinceMs + 90 * SECOND_MS)

    assert.deepEqual(collectStalls([`${before}\n${inside}`, alsoInside], { sinceMs, untilMs }), [
      sinceMs + 30 * SECOND_MS,
      sinceMs + 90 * SECOND_MS
    ])
  })

  it('ignores lines that are not failures on the exit', () => {
    const quiet = 'I1203 15:06:21.000000 1 run.go:1] Run: attempt 1 succeeded'

    assert.deepEqual(
      collectStalls([quiet], { sinceMs: ONSET, untilMs: ONSET + 600 * SECOND_MS }),
      []
    )
  })
})

describe('countExitRequests', () => {
  const window = { sinceMs: ONSET, untilMs: ONSET + 600 * SECOND_MS }

  it('counts the requests agy started on the exit inside the window, across every log', () => {
    const logs = [
      [requestStart(ONSET - 30 * SECOND_MS), requestStart(ONSET + 10 * SECOND_MS)].join('\n'),
      requestStart(ONSET + 500 * SECOND_MS, 'aicode.googleapis.com')
    ]

    assert.equal(countExitRequests(logs, window), 2)
  })

  it('does not count what never went over the exit, or lines that are not request records', () => {
    const logs = [
      requestStart(ONSET + 10 * SECOND_MS, 'oauth2.googleapis.com'),
      generationAttemptRecord(ONSET + 20 * SECOND_MS),
      'garbage without a log header http_helpers.go:816] URL: https://daily-cloudcode-pa.googleapis.com/'
    ]

    assert.equal(countExitRequests(logs, window), 0)
  })
})
