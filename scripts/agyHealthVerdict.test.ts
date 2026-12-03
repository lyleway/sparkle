// [INPUT] agyHealthCore（被测）· agyHealthWorld（共用夹具）
// [OUTPUT] （无导出，仅测试）验收脚本从日志到结论的三步：应用日志里换节点与告警的解析、每一段卡死的验收结论、报告与通过条件
// [POS] 验收脚本自己必须可信：它说「通过」就真的通过、说「没达标」就真的没达标。解析用 2026-12-03 的真实日志行钉住文案，
//       结论与报告钉住「预算内换掉才算通过」「请求太少不下结论」；预算本身的断言在 agyHealthCore.test.ts。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MIN_OBSERVED_REQUESTS,
  STALL_HANDLING_BUDGET_MS,
  assessEpisodes,
  formatHealthReport,
  parseSparkleAgyLog,
  type GuardWarning,
  type PinChange,
  type StallEpisode
} from './agyHealthCore'
import { ONSET, SECOND_MS, change, episode } from './agyHealthWorld'

describe('parseSparkleAgyLog', () => {
  const LOG = [
    '2026-12-03T07:23:05.735Z [SparkleAgyLiveness]: pin 🇯🇵 日本 02 unreachable, switched to 台湾-优化 (tested 4); real agy check next',
    '2026-12-03T07:23:28.279Z [SparkleAgyProbe]: pin check 台湾-优化 result=unusable rtt=7225ms tentative=yes production=unobserved streak=0',
    '2026-12-03T07:24:54.904Z [SparkleAgyProbe]: repaired pin 台湾-优化 -> 🇹🇼 台湾 01 probed=2 usable=1 pool=2',
    '2026-12-03T07:54:41.203Z [SparkleAgyProbe]: upgraded pin 🇹🇼 台湾 01 -> 🇯🇵 日本 02 probed=1 pool=2',
    '2026-12-03T08:01:00.000Z [SparkleAgyLiveness]: pin 🇯🇵 日本 02 stalling real requests, switched to 🇹🇼 台湾 01 (tested 2); real agy check next',
    '2026-12-03T08:10:00.000Z [SparkleAgyLiveness]: pin 🇹🇼 台湾 01 failing real traffic, switched to 🇯🇵 日本 02 (tested 1); real agy check next',
    '2026-12-03T08:20:00.000Z [SparkleAgyLiveness]: WARN pin 🇯🇵 日本 02 stalling real requests, none of 3 candidate(s) reachable; keep it',
    '2026-12-03T08:30:00.000Z [SparkleAgyLiveness]: WARN pin 🇯🇵 日本 02 stalling real requests, but 3 switches already happened within 30min; keep it',
    '2026-12-03T08:40:00.000Z [SparkleGeminiProbe]: audit finished probed=4 newly_evicted=1'
  ].join('\n')

  it('reads every way the agy exit changed, with the node names intact', () => {
    const { changes } = parseSparkleAgyLog(LOG)

    assert.deepEqual(
      changes.map(({ atMs, from, to, source, cause }) => ({
        at: new Date(atMs).toISOString(),
        from,
        to,
        source,
        cause
      })),
      [
        {
          at: '2026-12-03T07:23:05.735Z',
          from: '🇯🇵 日本 02',
          to: '台湾-优化',
          source: 'guard',
          cause: 'unreachable'
        },
        {
          at: '2026-12-03T07:24:54.904Z',
          from: '台湾-优化',
          to: '🇹🇼 台湾 01',
          source: 'repair',
          cause: undefined
        },
        {
          at: '2026-12-03T07:54:41.203Z',
          from: '🇹🇼 台湾 01',
          to: '🇯🇵 日本 02',
          source: 'upgrade',
          cause: undefined
        },
        {
          at: '2026-12-03T08:01:00.000Z',
          from: '🇯🇵 日本 02',
          to: '🇹🇼 台湾 01',
          source: 'guard',
          cause: 'stalling real requests'
        },
        {
          at: '2026-12-03T08:10:00.000Z',
          from: '🇹🇼 台湾 01',
          to: '🇯🇵 日本 02',
          source: 'guard',
          cause: 'failing real traffic'
        }
      ]
    )
  })

  it('reads the warnings that explain why the guard could not switch', () => {
    const { warnings } = parseSparkleAgyLog(LOG)

    assert.deepEqual(
      warnings.map(({ atMs, reason }) => ({ at: new Date(atMs).toISOString(), reason })),
      [
        {
          at: '2026-12-03T08:20:00.000Z',
          reason: 'pin 🇯🇵 日本 02 stalling real requests, none of 3 candidate(s) reachable; keep it'
        },
        {
          at: '2026-12-03T08:30:00.000Z',
          reason:
            'pin 🇯🇵 日本 02 stalling real requests, but 3 switches already happened within 30min; keep it'
        }
      ]
    )
  })

  it('finds nothing in a log that never mentions the agy exit', () => {
    assert.deepEqual(parseSparkleAgyLog('2026-12-03T08:40:00.000Z [Core]: started\n'), {
      changes: [],
      warnings: []
    })
  })
})

describe('assessEpisodes', () => {
  const DETECTED = ONSET + 30 * SECOND_MS
  const LONG = episode(DETECTED, DETECTED + 600 * SECOND_MS)
  const SHORT = episode(DETECTED, DETECTED + 40 * SECOND_MS)

  const only = (
    episodes: StallEpisode[],
    changes: PinChange[] = [],
    warnings: GuardWarning[] = []
  ): { verdict: string; delayMs?: number } => {
    const [assessment] = assessEpisodes(episodes, changes, warnings)
    return { verdict: assessment.verdict, delayMs: assessment.delayMs }
  }

  it('passes when the exit was replaced within the budget', () => {
    assert.deepEqual(only([LONG], [change(DETECTED + 70 * SECOND_MS)]), {
      verdict: 'handled',
      delayMs: 70 * SECOND_MS
    })
  })

  it('still passes right at the budget', () => {
    assert.equal(only([LONG], [change(DETECTED + STALL_HANDLING_BUDGET_MS)]).verdict, 'handled')
  })

  it('calls a replacement past the budget late, and says how late', () => {
    assert.deepEqual(only([LONG], [change(DETECTED + 400 * SECOND_MS)]), {
      verdict: 'late',
      delayMs: 400 * SECOND_MS
    })
  })

  it('credits the earliest replacement in the window', () => {
    const [assessment] = assessEpisodes(
      [LONG],
      [change(DETECTED + 300 * SECOND_MS, { to: 'C' }), change(DETECTED + 60 * SECOND_MS)],
      []
    )

    assert.equal(assessment.change?.to, 'B')
    assert.equal(assessment.verdict, 'handled')
  })

  it('does not credit a replacement from before the stall was visible', () => {
    assert.equal(only([LONG], [change(DETECTED - SECOND_MS)]).verdict, 'unhandled')
  })

  it('does not credit a replacement long after the failures had stopped', () => {
    const farLater = change(SHORT.lastFailureMs + STALL_HANDLING_BUDGET_MS + SECOND_MS)

    assert.equal(only([SHORT], [farLater]).verdict, 'self-healed')
  })

  it('says blocked when the guard saw it but could not switch', () => {
    const warning: GuardWarning = {
      atMs: DETECTED + 20 * SECOND_MS,
      reason: 'none of 3 candidate(s) reachable'
    }

    assert.equal(only([LONG], [], [warning]).verdict, 'blocked')
  })

  it('says unhandled when a stall that outlasted a duty tick drew no reaction', () => {
    assert.equal(only([LONG]).verdict, 'unhandled')
  })

  it('lets a stall that ended before a single duty tick could see it pass', () => {
    assert.equal(only([episode(DETECTED, DETECTED + 59 * SECOND_MS)]).verdict, 'self-healed')
    assert.equal(only([episode(DETECTED, DETECTED + 60 * SECOND_MS)]).verdict, 'unhandled')
  })
})

describe('formatHealthReport', () => {
  const stamp = (ms: number): string => `t+${(ms - ONSET) / SECOND_MS}s`
  const window = { sinceMs: ONSET, untilMs: ONSET + 3600 * SECOND_MS }
  const ENOUGH = MIN_OBSERVED_REQUESTS
  const handled = assessEpisodes(
    [episode(ONSET, ONSET + 300 * SECOND_MS)],
    [change(ONSET + 70 * SECOND_MS, { cause: 'stalling real requests' })],
    []
  )
  const unhandled = assessEpisodes([episode(ONSET, ONSET + 300 * SECOND_MS)], [], [])

  it('passes a window without any stall once it has really watched agy use the exit', () => {
    const { lines, verdict } = formatHealthReport([], window, stamp, ENOUGH)

    assert.equal(verdict, 'pass')
    assert.ok(lines.includes('窗口内没有出现卡死。'))
    assert.equal(lines.at(-1), '验收：通过')
  })

  it('cannot tell when it saw too few requests: agy idle, or a log format it no longer recognises', () => {
    const { lines, verdict } = formatHealthReport([], window, stamp, ENOUGH - 1)

    assert.equal(verdict, 'inconclusive')
    assert.equal(lines.at(-1), '验收：无法判定')
    assert.ok(!lines.includes('窗口内没有出现卡死。'))
  })

  it('passes when every stall was handled, and names the exit and what replaced it', () => {
    const { lines, verdict } = formatHealthReport(handled, window, stamp, ENOUGH)

    assert.equal(verdict, 'pass')
    assert.ok(
      lines.some(
        (line) =>
          line.includes('[handled]') &&
          line.includes('出口 A') &&
          line.includes('70 秒后 guard（stalling real requests） A → B')
      ),
      lines.join('\n')
    )
  })

  it('fails as soon as one stall was not handled, and points at the root cause rather than more rules', () => {
    const { lines, verdict } = formatHealthReport([...handled, ...unhandled], window, stamp, ENOUGH)

    assert.equal(verdict, 'fail')
    assert.ok(lines.some((line) => line.includes('[unhandled]')))
    assert.ok(lines.includes('共 2 段卡死，1 段通过，1 段未达标。'))
    assert.equal(lines.at(-1), '验收：未通过（查根因，别加规则）')
  })

  it('judges the stalls it found even when it saw few requests: the failures are themselves observations', () => {
    assert.equal(formatHealthReport(unhandled, window, stamp, 0).verdict, 'fail')
    assert.equal(formatHealthReport(handled, window, stamp, 0).verdict, 'pass')
  })

  it('explains the other ways a stall ends: late, blocked by the guard, gone before anyone could look', () => {
    const late = assessEpisodes(
      [episode(ONSET, ONSET + 900 * SECOND_MS)],
      [change(ONSET + 400 * SECOND_MS)],
      []
    )
    const blocked = assessEpisodes(
      [episode(ONSET, ONSET + 300 * SECOND_MS)],
      [],
      [{ atMs: ONSET + 20 * SECOND_MS, reason: 'none of 3 candidate(s) reachable; keep it' }]
    )
    const selfHealed = assessEpisodes([episode(ONSET, ONSET + 40 * SECOND_MS)], [], [])

    const reports = [late, blocked, selfHealed].map((found) =>
      formatHealthReport(found, window, stamp, ENOUGH)
    )

    assert.ok(reports[0].lines.some((line) => line.includes('[late]') && line.includes('400 秒后')))
    assert.ok(
      reports[1].lines.some(
        (line) =>
          line.includes('[blocked]') &&
          line.includes('守卫告警：none of 3 candidate(s) reachable; keep it')
      )
    )
    assert.ok(reports[2].lines.some((line) => line.includes('[self-healed]')))
    assert.deepEqual(
      reports.map(({ verdict }) => verdict),
      ['fail', 'fail', 'pass']
    )
  })

  it('states the budget it judged by and how many requests it based the answer on', () => {
    const { lines } = formatHealthReport([], window, stamp, ENOUGH)

    assert.match(
      lines[0],
      new RegExp(
        `预算 165 秒（agy 自己放弃重试是 234 秒），窗口内 agy 在出口上的请求记录 ${ENOUGH} 条`
      )
    )
  })
})
