// [INPUT] sparkleAgyStallCore（被测）· sparkleAgyStallReplayWorld（真实卡死时间线与日志记录形状）· sparkleAgyEvidenceFixtures::glogStamp · sparkleAgyEvidenceCore 的宽限与窗口常量
// [OUTPUT] 出口卡死证据的纯规则断言：哪些日志记录算「请求在出口上传输失败」、什么样的时间线才判定卡死、健康的一天不能被吓到、最坏的处置延迟小于 agy 的重试预算
// [POS] 卡死的判据来自真实请求自己的失败，而不是对出口的抽样：规则的每个数字都用 2026-12-03 两个真实会话的日志校准过，
// 这里用同样的时间线回放，把「什么时候判定」「什么时候绝不判定」钉成可重复的断言。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LIVENESS_CONCURRENCY, LIVENESS_PROBE_TIMEOUT_MS } from './dedicatedLivenessCore'
import { AGY_EVIDENCE_GRACE_MS, AGY_EVIDENCE_WINDOW_MS } from './sparkleAgyEvidenceCore'
import { glogStamp } from './sparkleAgyEvidenceFixtures'
import { AGY_LIVENESS_CANDIDATE_LIMIT } from './sparkleAgyLivenessCore'
import { AGY_DUTY_TICK_MS } from './sparkleAgyProbeCore'
import {
  AGY_STALL_FRESH_MS,
  AGY_STALL_MIN_EVENTS,
  AGY_STALL_MIN_SPAN_MS,
  AGY_STALL_WINDOW_MS,
  discountHealthyByStalls,
  extractAgyStalls,
  hasAgyExitTransportFailure,
  judgeAgyStall
} from './sparkleAgyStallCore'
import {
  HEALTHY_DAY_SECONDS,
  ISOLATED_BLIP_13_44,
  TLS_STALL_15_06,
  TLS_STALL_15_21,
  TLS_STALL_16_03,
  aicodeDeadlineRecord,
  backgroundPollRecord,
  connectionResetRecord,
  dialTimeoutRecord,
  dnsFailureRecord,
  generationAttemptRecord,
  oauthWrappedRecord,
  playLogRecord,
  replayTimes,
  type StallReplay
} from './sparkleAgyStallReplayWorld'

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS

/** glog 的时间戳用本地时间且没有年份，夹具按同样的方式构造。 */
const at = (month: number, day: number, hour: number, minute: number, second = 0): number =>
  new Date(2026, month - 1, day, hour, minute, second).getTime()
const NOW = at(12, 3, 17, 0)

describe('extractAgyStalls', () => {
  it('counts a failed generation request at its own timestamp', () => {
    const when = at(12, 3, 16, 3, 8)

    assert.deepEqual(extractAgyStalls(generationAttemptRecord(when), NOW), [when])
  })

  it('counts every layer that logged the same failure, leaving the de-duplication to the judge', () => {
    const when = at(12, 3, 16, 3, 7)

    assert.deepEqual(extractAgyStalls(backgroundPollRecord(when), NOW), [when, when, when])
  })

  it('counts dial timeouts and connections cut by the peer', () => {
    const dialed = at(12, 3, 16, 4, 0)
    const reset = at(12, 3, 16, 4, 1)
    const text = [dialTimeoutRecord(dialed), connectionResetRecord(reset)].join('\n')

    assert.deepEqual(extractAgyStalls(text, NOW), [dialed, reset])
  })

  it('counts EOF however the sentence goes on after it', () => {
    const when = at(12, 3, 16, 5, 0)
    const url = '"https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments"'
    const text = [
      `E${glogStamp(when)}      71 errorreport.go:307] Failed to poll ListExperiments: Post ${url}: EOF`,
      `I${glogStamp(when + SECOND_MS)}   97757 run.go:308] Run: attempt 2 failed (request failed: Post ${url}: EOF), retrying in 4s`,
      `W${glogStamp(when + 2 * SECOND_MS)}     320 cache.go:201] refresh failed: Post ${url}: unexpected EOF`
    ].join('\n')

    assert.deepEqual(extractAgyStalls(text, NOW), [when, when + SECOND_MS, when + 2 * SECOND_MS])
  })

  it('counts the aicode endpoint as well as cloudcode-pa', () => {
    const when = at(12, 3, 16, 6, 0)
    const text = `W${glogStamp(when)}     320 aicode_fallback.go:117] fetch_config failed: Get "https://aicode.googleapis.com/v1alpha:fetchConfig": net/http: TLS handshake timeout`

    assert.deepEqual(extractAgyStalls(text, NOW), [when])
  })

  it('ignores failures that did not happen on the exit', () => {
    const when = at(12, 3, 16, 7, 0)
    const text = [
      // 令牌端点超时被包在 cloudcode-pa 请求的错误里：失败发生在 oauth2，它走 `🔍 Google`。
      oauthWrappedRecord(when),
      // 日志上报也走 `🔍 Google`。
      playLogRecord(when),
      // aicode 的配置拉取超时是健康出口上的常态（CCPA 兜底）。
      aicodeDeadlineRecord(when),
      // DNS 的问题，换出口救不了。
      dnsFailureRecord(when)
    ].join('\n')

    assert.deepEqual(extractAgyStalls(text, NOW), [])
  })

  it('ignores a fragment without a header, such as the first line cut off by the tail read', () => {
    const when = at(12, 3, 16, 8, 0)
    const text = `ce": net/http: TLS handshake timeout\n${generationAttemptRecord(when)}`

    assert.deepEqual(extractAgyStalls(text, NOW), [when])
  })

  it('does not take a word that merely starts with EOF for an end of file', () => {
    const when = at(12, 3, 16, 9, 0)
    const text = `W${glogStamp(when)}     320 cache.go:201] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOFError`

    assert.deepEqual(extractAgyStalls(text, NOW), [])
  })

  it('reads records written around New Year as belonging to last year', () => {
    const now = new Date(2027, 0, 1, 0, 10, 0).getTime()
    const december = new Date(2026, 11, 31, 23, 58, 0).getTime()
    const january = new Date(2027, 0, 1, 0, 5, 0).getTime()
    const text = [generationAttemptRecord(december), generationAttemptRecord(january)].join('\n')

    assert.deepEqual(extractAgyStalls(text, now), [december, january])
  })

  it('skips headers whose date is impossible', () => {
    const text =
      'E1340 21:08:28.123456 1 errorreport.go:307] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments": EOF'

    assert.deepEqual(extractAgyStalls(text, NOW), [])
  })

  it('returns nothing for empty text', () => {
    assert.deepEqual(extractAgyStalls('', NOW), [])
  })
})

describe('hasAgyExitTransportFailure', () => {
  const longAgo = at(11, 20, 3, 0)
  const bare =
    'Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": net/http: TLS handshake timeout'

  it('sees the exit failing in the records extractAgyStalls counts, whenever they were written', () => {
    assert.equal(hasAgyExitTransportFailure(generationAttemptRecord(longAgo)), true)
    assert.equal(hasAgyExitTransportFailure(connectionResetRecord(longAgo)), true)
  })

  it('does not see failures that were not the exit failing', () => {
    assert.equal(hasAgyExitTransportFailure(playLogRecord(longAgo)), false)
    assert.equal(hasAgyExitTransportFailure(oauthWrappedRecord(longAgo)), false)
    assert.equal(hasAgyExitTransportFailure(''), false)
  })

  it('sees a failure on a line that lost its header: here the text is what matters, not the time', () => {
    assert.equal(hasAgyExitTransportFailure(bare), true)
    assert.deepEqual(extractAgyStalls(bare, NOW), [])
  })
})

/** 把真实时间线逐秒回放：第 `second` 秒时，日志里只有这一刻之前的记录。 */
function judgeReplayAt(replay: StallReplay, second: number, pinAgeMs = 20 * MINUTE_MS) {
  const onset = NOW
  const nowMs = onset + second * SECOND_MS
  return judgeAgyStall({
    stalls: replayTimes(replay, onset).filter((time) => time <= nowMs),
    nowMs,
    pinSinceMs: onset - pinAgeMs
  })
}

/** 第一个判定为卡死的秒；回放结束前一直没判定就是 null。 */
function firstStalledSecond(replay: StallReplay): number | null {
  const last = replay.offsetsSec[replay.offsetsSec.length - 1]
  for (let second = 0; second <= last; second++) {
    if (judgeReplayAt(replay, second).stalled) {
      return second
    }
  }
  return null
}

describe('judgeAgyStall: replays of real stalls', () => {
  it('judges the 16:03 stall the moment the fourth failure lands 33 seconds in', () => {
    assert.equal(judgeReplayAt(TLS_STALL_16_03, 32).stalled, false, 'three failures so far')
    assert.equal(judgeReplayAt(TLS_STALL_16_03, 33).stalled, true)
    assert.equal(firstStalledSecond(TLS_STALL_16_03), 33)
  })

  it('judges the 15:06 stall once the failures have lasted 30 seconds', () => {
    assert.equal(judgeReplayAt(TLS_STALL_15_06, 29).stalled, false, 'four failures, but only 24 s')
    assert.equal(judgeReplayAt(TLS_STALL_15_06, 30).stalled, true)
  })

  it('judges the sparse 15:21 stall, where only background polls fail, on its fourth failure', () => {
    assert.equal(judgeReplayAt(TLS_STALL_15_21, 65).stalled, false)
    assert.equal(judgeReplayAt(TLS_STALL_15_21, 69).stalled, true)
  })

  it('keeps judging the stall for as long as failures keep coming, and lets go once they stop', () => {
    const last = TLS_STALL_16_03.offsetsSec[TLS_STALL_16_03.offsetsSec.length - 1]

    assert.equal(judgeReplayAt(TLS_STALL_16_03, last).stalled, true)
    assert.equal(
      judgeReplayAt(TLS_STALL_16_03, last + AGY_STALL_FRESH_MS / SECOND_MS).stalled,
      true
    )
    assert.equal(
      judgeReplayAt(TLS_STALL_16_03, last + AGY_STALL_FRESH_MS / SECOND_MS + 1).stalled,
      false,
      'the failures stopped a while ago: the stall is over'
    )
  })

  it('never judges an isolated blip, however long afterwards it is looked at', () => {
    for (let second = 0; second <= 15 * 60; second += 5) {
      assert.equal(judgeReplayAt(ISOLATED_BLIP_13_44, second).stalled, false, `second ${second}`)
    }
    assert.equal(judgeReplayAt(ISOLATED_BLIP_13_44, 10).events, 1)
  })

  it('never judges a whole healthy day with its six scattered failures, minute by minute', () => {
    const dayStart = at(12, 2, 0, 0)
    const times = HEALTHY_DAY_SECONDS.map((second) => dayStart + second * SECOND_MS)

    for (let minute = 0; minute < 24 * 60; minute++) {
      const nowMs = dayStart + minute * MINUTE_MS
      const verdict = judgeAgyStall({
        stalls: times.filter((time) => time <= nowMs),
        nowMs,
        pinSinceMs: dayStart - 60 * MINUTE_MS
      })
      assert.equal(verdict.stalled, false, `minute ${minute}`)
    }
  })

  it('never judges the two failures five seconds apart that were logged at 17:03:55 and 17:04:00', () => {
    const first = at(12, 2, 17, 3, 55)
    const second = at(12, 2, 17, 4, 0)

    for (let offset = 0; offset <= 5 * 60; offset++) {
      const nowMs = second + offset * SECOND_MS
      const verdict = judgeAgyStall({
        stalls: [first, first, first, first, second],
        nowMs,
        pinSinceMs: first - 60 * MINUTE_MS
      })
      assert.equal(verdict.stalled, false, `+${offset}s`)
    }
  })
})

describe('judgeAgyStall: the rule', () => {
  const PIN_SINCE = NOW - 60 * MINUTE_MS
  const judge = (
    stalls: readonly number[],
    options: { nowMs?: number; pinSinceMs?: number } = {}
  ) =>
    judgeAgyStall({
      stalls,
      nowMs: options.nowMs ?? NOW,
      pinSinceMs: options.pinSinceMs ?? PIN_SINCE
    })
  /** `count` 个不同的秒，最早的在 `spanMs` 之前，最晚的就是现在。 */
  const spread = (count: number, spanMs: number): number[] =>
    Array.from(
      { length: count },
      (_, index) =>
        NOW - spanMs + Math.round((index * spanMs) / (count - 1) / SECOND_MS) * SECOND_MS
    )

  it('needs the failures to come in distinct seconds: one failure logged by many layers is one event', () => {
    const burst = Array.from({ length: 10 }, () => NOW - 40 * SECOND_MS)

    assert.deepEqual(judge([...burst, NOW - 10 * SECOND_MS]), { stalled: false, events: 2 })
    assert.equal(AGY_STALL_MIN_EVENTS, 4)
  })

  it('needs at least the minimum span, so a flurry that is over in a few seconds is no stall', () => {
    assert.equal(
      judge(spread(AGY_STALL_MIN_EVENTS, AGY_STALL_MIN_SPAN_MS - SECOND_MS)).stalled,
      false
    )
    assert.equal(judge(spread(AGY_STALL_MIN_EVENTS, AGY_STALL_MIN_SPAN_MS)).stalled, true)
    assert.equal(AGY_STALL_MIN_SPAN_MS, 30_000)
  })

  it('needs the minimum number of events', () => {
    assert.equal(judge(spread(AGY_STALL_MIN_EVENTS - 1, 60 * SECOND_MS)).stalled, false)
    assert.equal(judge(spread(AGY_STALL_MIN_EVENTS, 60 * SECOND_MS)).stalled, true)
  })

  it('only combines failures that fall inside the window', () => {
    const old = spread(3, 30 * SECOND_MS).map((time) => time - AGY_STALL_WINDOW_MS - 10 * SECOND_MS)
    const result = judge([...old, NOW - SECOND_MS])

    assert.equal(result.stalled, false, 'three failures long ago and one now are not a stall')
    assert.equal(result.events, 4, 'but all four still count against a healthy verdict')
    assert.equal(AGY_STALL_WINDOW_MS, 3 * MINUTE_MS)
  })

  it('is over once the last failure is older than the freshness limit', () => {
    const times = spread(5, 60 * SECOND_MS)
    const lastAge = (age: number): boolean => judge(times, { nowMs: NOW + age }).stalled

    assert.equal(lastAge(AGY_STALL_FRESH_MS), true)
    assert.equal(lastAge(AGY_STALL_FRESH_MS + 1), false)
    assert.equal(AGY_STALL_FRESH_MS, 90_000)
  })

  it('ignores failures written during the grace period after the pin took over', () => {
    const pinSinceMs = NOW - 90 * SECOND_MS
    const settled = pinSinceMs + AGY_EVIDENCE_GRACE_MS
    const later = [settled + 10 * SECOND_MS, settled + 20 * SECOND_MS, settled + 30 * SECOND_MS]

    assert.equal(judge([settled - 1, ...later], { pinSinceMs }).stalled, false)
    assert.equal(judge([settled, ...later], { pinSinceMs }).stalled, true)
  })

  it('tolerates a little clock skew but not records from the future', () => {
    assert.equal(judge([NOW + 30 * SECOND_MS]).events, 1)
    assert.equal(judge([NOW + 61 * SECOND_MS]).events, 0)
  })

  it('counts events over the whole evidence window for the healthy veto, not only the stall window', () => {
    const times = Array.from({ length: 6 }, (_, index) => NOW - (9 - index) * MINUTE_MS)

    assert.deepEqual(judge(times), { stalled: false, events: 6 })
    assert.equal(judge([NOW - AGY_EVIDENCE_WINDOW_MS - SECOND_MS]).events, 0)
  })

  it('judges nothing from no failures', () => {
    assert.deepEqual(judge([]), { stalled: false, events: 0 })
  })
})

describe('discountHealthyByStalls', () => {
  const healthy = { verdict: 'healthy', records: 0 } as const

  it('withdraws a healthy verdict once enough failures happened on the exit', () => {
    assert.deepEqual(discountHealthyByStalls(healthy, AGY_STALL_MIN_EVENTS), {
      verdict: 'unobserved',
      records: 0
    })
    assert.deepEqual(discountHealthyByStalls(healthy, 100), { verdict: 'unobserved', records: 0 })
  })

  it('keeps it one failure short of the threshold, and with none', () => {
    assert.deepEqual(discountHealthyByStalls(healthy, AGY_STALL_MIN_EVENTS - 1), healthy)
    assert.deepEqual(discountHealthyByStalls(healthy, 0), healthy)
  })

  it('never softens a rejection or an unobserved verdict', () => {
    const rejected = { verdict: 'rejected', records: 4 } as const
    const unobserved = { verdict: 'unobserved', records: 2 } as const

    assert.deepEqual(discountHealthyByStalls(rejected, 100), rejected)
    assert.deepEqual(discountHealthyByStalls(unobserved, 100), unobserved)
  })

  it('does not mutate the verdict it was given', () => {
    const input = { verdict: 'healthy', records: 0 } as const

    discountHealthyByStalls(input, 100)

    assert.equal(input.verdict, 'healthy')
  })
})

describe('the budget a stall has before the user sees an error', () => {
  /** agy 对一个生成请求重试 9 次、共 234 秒后才报「网络问题」（实测：16:03:08 → 16:07:02，agy 1.5.23）。 */
  const AGY_RETRY_BUDGET_MS = 234 * SECOND_MS
  /** 候选分批拨测，最坏前面每一批都整批超时才轮到最后一批。 */
  const WORST_PROBING_MS =
    Math.ceil(AGY_LIVENESS_CANDIDATE_LIMIT / LIVENESS_CONCURRENCY) * LIVENESS_PROBE_TIMEOUT_MS
  /** 写 provider、切组选择、断旧连接都是对本机控制器的调用。 */
  const SWITCHING_MARGIN_MS = 5 * SECOND_MS

  it('is detected, handled and switched well before the retry budget runs out, whatever the tick phase', () => {
    for (const replay of [TLS_STALL_16_03, TLS_STALL_15_06]) {
      const detectedAtMs = (firstStalledSecond(replay) ?? Infinity) * SECOND_MS
      // 常驻进程每分钟一拍：最坏的相位是刚判定出来的那一刻恰好错过上一拍，要再等一整拍。
      const worstHandledAtMs =
        detectedAtMs + AGY_DUTY_TICK_MS + WORST_PROBING_MS + SWITCHING_MARGIN_MS

      assert.ok(worstHandledAtMs < 2 * MINUTE_MS, `${replay.name}: ${worstHandledAtMs} ms`)
      assert.ok(worstHandledAtMs < AGY_RETRY_BUDGET_MS, `${replay.name}: ${worstHandledAtMs} ms`)
    }
  })
})
