import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BAD_RECENT_DAYS,
  DIAL_BURST_CAP_PER_WINDOW,
  emptyEvidenceLedger,
  EVICTION_BAD_WINDOW_MS,
  openEventWindow,
  parseEvidenceLedger,
  pruneEvidenceLedger,
  rankByEvidence,
  recordCursorLogEvent,
  scoreNodeEvidence,
  type EventWindow,
  type EvidenceLedger,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import { poolNodeNameOf } from './cursorStablePoolCore'

const GROUP = '🎯 Cursor 专用'
const NOON = Date.parse('2026-12-14T12:00:00Z')
const DAY = 24 * 60 * 60_000
const ANYTIME: EventWindow = { floorMs: 0, ceilingMs: Number.POSITIVE_INFINITY }

const route = (atMs: number, leaf: string, group = GROUP): CursorLogEvent => ({
  kind: 'route',
  atMs,
  group,
  leaf
})

const failure = (atMs: number, connection = 'c1', group = GROUP): CursorLogEvent => ({
  kind: 'failure',
  atMs,
  group,
  connection
})

const startup = (atMs: number): CursorLogEvent => ({ kind: 'startup', atMs })
const eviction = (atMs: number, node: string): CursorLogEvent => ({
  kind: 'pool-eviction',
  atMs,
  node
})

function ledgerOf(...events: CursorLogEvent[]): EvidenceLedger {
  const ledger = emptyEvidenceLedger()
  for (const event of events) {
    recordCursorLogEvent(ledger, event, ANYTIME)
  }
  return ledger
}

/** 给某节点在某天直接记账，用来构造大样本。 */
function withTally(
  ledger: EvidenceLedger,
  atMs: number,
  node: string,
  routed: number,
  failed: number
): EvidenceLedger {
  const day = new Date(atMs).toISOString().slice(0, 10)
  ;(ledger.days[day] ??= {})[node] = [routed, failed]
  return ledger
}

describe('recordCursorLogEvent', () => {
  it('counts every successful route against its node and day', () => {
    const ledger = ledgerOf(route(NOON, 'A'), route(NOON + 1000, 'A'), route(NOON + DAY, 'B'))

    assert.deepEqual(ledger.days['2026-12-14'], { A: [2, 0] })
    assert.deepEqual(ledger.days['2026-12-15'], { B: [1, 0] })
  })

  it('records pool copies under the subscription name of the node', () => {
    const ledger = ledgerOf(route(NOON, poolNodeNameOf('日本 02')))

    assert.deepEqual(Object.keys(ledger.days['2026-12-14']), ['日本 02'])
  })

  it('blames a failure on the node that last carried the group', () => {
    const ledger = ledgerOf(route(NOON, 'A'), route(NOON + 1000, 'B'), failure(NOON + 2000))

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0], B: [1, 1] })
  })

  it('does not blame a node for failures long after its last route', () => {
    const ledger = ledgerOf(route(NOON, 'A'), failure(NOON + 121_000))

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0] })
  })

  it('does not blame anyone when the group has no route yet or the log is out of order', () => {
    const early = ledgerOf(failure(NOON))
    assert.deepEqual(early.days, {})

    const reordered = ledgerOf(route(NOON, 'A'), failure(NOON - 1000))
    assert.deepEqual(reordered.days['2026-12-14'], { A: [1, 0] })
  })

  it('keeps groups apart', () => {
    const ledger = ledgerOf(
      route(NOON, 'A', GROUP),
      route(NOON, 'Z', '🤖 OpenAI'),
      failure(NOON + 1000, 'c1', '🤖 OpenAI')
    )

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0], Z: [1, 1] })
  })

  it('counts the retries of one connection once, and the same connection again after a while', () => {
    const ledger = ledgerOf(
      route(NOON, 'A'),
      failure(NOON + 1000),
      failure(NOON + 1100),
      failure(NOON + 1200),
      failure(NOON + 1000, 'other'),
      route(NOON + 40_000, 'A'),
      failure(NOON + 41_000)
    )

    assert.deepEqual(ledger.days['2026-12-14'], { A: [2, 3] })
  })

  it('forgets old failures so the memory stays bounded', () => {
    const ledger = emptyEvidenceLedger()
    recordCursorLogEvent(ledger, route(NOON, 'A'), ANYTIME)
    for (let i = 0; i < 400; i += 1) {
      recordCursorLogEvent(ledger, failure(NOON + i * 60_000, `c${i}`), ANYTIME)
      recordCursorLogEvent(ledger, route(NOON + i * 60_000 + 1, 'A'), ANYTIME)
    }

    assert.ok(Object.keys(ledger.recentFailures).length <= 130)
  })

  it('excludes Cursor failures within 60 seconds after a core startup, while keeping earlier and later failures', () => {
    const ledger = ledgerOf(
      route(NOON, 'A'),
      failure(NOON + 10_000, 'c1'),
      startup(NOON + 30_000),
      failure(NOON + 40_000, 'c2'),
      failure(NOON + 90_000, 'c3'),
      route(NOON + 100_000, 'A'),
      failure(NOON + 110_000, 'c4')
    )

    assert.deepEqual(ledger.days['2026-12-14'], { A: [2, 2] })
  })

  it('attributes Cursor client-disconnect events to the active Cursor exit, dedupes concurrent tabs within 30s, and respects startup grace', () => {
    const disconnect = (atMs: number): CursorLogEvent => ({ kind: 'client-disconnect', atMs })
    const ledger = ledgerOf(
      route(NOON, '🇹🇼 台湾 02', '🎯 Cursor 专用'),
      // 3 个标签页在同一秒因同一次 HY2 卡死同时 socket_reset → 只记 1 次失败
      disconnect(NOON + 5_000),
      disconnect(NOON + 6_000),
      disconnect(NOON + 10_000),
      // 30 秒后再次断连 → 记第 2 次
      disconnect(NOON + 40_000),
      // 启动后 60 秒宽限窗内的客户端断连豁免不记账
      { kind: 'startup', atMs: NOON + 80_000 },
      route(NOON + 81_000, '🇹🇼 台湾 02', '🎯 Cursor 专用'),
      disconnect(NOON + 90_000)
    )

    assert.deepEqual(ledger.days['2026-12-14'], { '🇹🇼 台湾 02': [2, 2] })
  })

  it('attributes client-disconnect to the most recently active Cursor exit across groups without blinding bypassed routes', () => {
    const disconnect = (atMs: number): CursorLogEvent => ({ kind: 'client-disconnect', atMs })
    const ledger = ledgerOf(
      route(NOON, '日本JP-HY2', '🎯 Cursor 专用'),
      route(NOON + 5_000, '🇹🇼 台湾 02', '🤖 OpenAI'),
      // 最新承载 Cursor 流量的是 🤖 OpenAI[台湾 02]，断连必须记到 台湾 02 而非偏袒专组
      disconnect(NOON + 6_000)
    )

    assert.deepEqual(ledger.days['2026-12-14'], {
      '日本JP-HY2': [1, 0],
      '🇹🇼 台湾 02': [1, 1]
    })
  })
})

describe('the event window', () => {
  const events = [
    route(NOON, 'A'),
    route(NOON + 1000, 'B'),
    failure(NOON + 2000),
    route(NOON + 3000, 'B')
  ]

  it('moves the watermark to the newest event it took in, including failures nobody is blamed for', () => {
    const ledger = ledgerOf(route(NOON, 'A'), failure(NOON + 500_000, 'c1', 'unknown group'))

    assert.equal(ledger.watermarkMs, NOON + 500_000)
  })

  it('takes in events strictly newer than the floor and no later than the ceiling', () => {
    const ledger = emptyEvidenceLedger()
    const window: EventWindow = { floorMs: NOON, ceilingMs: NOON + 2000 }
    for (const event of [
      route(NOON, 'old'),
      route(NOON + 1, 'A'),
      route(NOON + 2000, 'edge'),
      route(NOON + 2001, 'future')
    ]) {
      recordCursorLogEvent(ledger, event, window)
    }

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0], edge: [1, 0] })
    assert.equal(
      ledger.watermarkMs,
      NOON + 2000,
      'a distrusted timestamp must not move the watermark'
    )
  })

  it('makes re-reading a log harmless: events at or before the old watermark are already booked', () => {
    const ledger = ledgerOf(...events)
    const booked = JSON.parse(JSON.stringify(ledger))

    const rescan = openEventWindow(ledger, NOON + 60_000)
    for (const event of events) {
      recordCursorLogEvent(ledger, event, rescan)
    }
    assert.deepEqual(ledger, booked)

    recordCursorLogEvent(ledger, route(NOON + 4000, 'B'), rescan)
    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0], B: [3, 1] })
  })

  it('keeps one floor for the whole pass, so lines sharing a millisecond are all booked', () => {
    const ledger = ledgerOf(route(NOON, 'A'))
    const pass = openEventWindow(ledger, NOON + 60_000)

    recordCursorLogEvent(ledger, route(NOON + 5, 'B'), pass)
    recordCursorLogEvent(ledger, route(NOON + 5, 'B'), pass)
    recordCursorLogEvent(ledger, route(NOON + 5, 'B'), pass)

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0], B: [3, 0] })
  })

  it('caps concurrent multi-port dial failures to DIAL_BURST_CAP_PER_WINDOW per 30s window per node', () => {
    const events: CursorLogEvent[] = [route(NOON, 'JP02')]
    for (let i = 0; i < 20; i += 1) {
      events.push(failure(NOON + 1000 + i * 50, `198.18.0.1:${50000 + i}>api2.cursor.sh`))
    }
    // 跨过下一个 30s 窗口后可再记下一轮突发上限
    for (let i = 0; i < 10; i += 1) {
      events.push(failure(NOON + 35_000 + i * 50, `198.18.0.1:${51000 + i}>api2.cursor.sh`))
    }

    const ledger = ledgerOf(...events)
    assert.deepEqual(ledger.days['2026-12-14'], { JP02: [1, DIAL_BURST_CAP_PER_WINDOW * 2] })
  })

  it('dedupes pool-eviction events per node within 5 minutes and exempts startup grace', () => {
    const ledger = ledgerOf(
      startup(NOON),
      eviction(NOON + 10_000, 'RestartVictim'),
      eviction(NOON + 120_000, 'US02'),
      eviction(NOON + 121_000, 'US02'),
      eviction(NOON + 120_000 + 18 * 60_000, 'US02')
    )

    assert.equal(ledger.poolEvictions['RestartVictim'], undefined)
    assert.deepEqual(ledger.poolEvictions['US02'], [NOON + 120_000, NOON + 120_000 + 18 * 60_000])
  })
})

describe('openEventWindow', () => {
  it('starts at the watermark and allows only a little more than the clock', () => {
    const ledger = emptyEvidenceLedger()
    ledger.watermarkMs = NOON - 1000

    assert.deepEqual(openEventWindow(ledger, NOON), {
      floorMs: NOON - 1000,
      ceilingMs: NOON + 5 * 60_000
    })
    assert.equal(ledger.watermarkMs, NOON - 1000)
  })

  it('accepts everything the first time', () => {
    assert.equal(openEventWindow(emptyEvidenceLedger(), NOON).floorMs, 0)
  })

  it('trusts a watermark that is only slightly ahead of the clock', () => {
    const ledger = emptyEvidenceLedger()
    ledger.watermarkMs = NOON + 60_000

    assert.equal(openEventWindow(ledger, NOON).floorMs, NOON + 60_000)
  })

  it('throws away a watermark a wrong clock pushed into the future, or the ledger would freeze', () => {
    const ledger = emptyEvidenceLedger()
    ledger.watermarkMs = NOON + 30 * DAY

    const window = openEventWindow(ledger, NOON)

    assert.equal(window.floorMs, 0)
    assert.equal(ledger.watermarkMs, 0)
    recordCursorLogEvent(ledger, route(NOON - 1000, 'A'), window)
    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0] })
  })
})

describe('pruneEvidenceLedger', () => {
  it('drops days older than the retention window', () => {
    const ledger = emptyEvidenceLedger()
    withTally(ledger, NOON - 30 * DAY, 'A', 10, 0)
    withTally(ledger, NOON - 20 * DAY, 'A', 10, 0)
    withTally(ledger, NOON, 'A', 10, 0)

    pruneEvidenceLedger(ledger, NOON)

    assert.deepEqual(Object.keys(ledger.days).sort(), ['2026-11-24', '2026-12-14'])
  })
})

describe('scoreNodeEvidence', () => {
  const score = (ledger: EvidenceLedger, node: string): NodeEvidence | undefined =>
    scoreNodeEvidence(ledger, NOON).get(node)

  it('proves a node that carried plenty of traffic with very few failures', () => {
    const evidence = score(withTally(emptyEvidenceLedger(), NOON, 'A', 30_000, 6), 'A')

    assert.equal(evidence?.tier, 'proven')
    assert.ok((evidence?.failureRate ?? 1) < 0.001)
  })

  it('does not trust a clean record on a small sample', () => {
    assert.equal(score(withTally(emptyEvidenceLedger(), NOON, 'A', 300, 0), 'A')?.tier, 'unknown')
    assert.equal(score(withTally(emptyEvidenceLedger(), NOON, 'A', 1500, 0), 'A')?.tier, 'unknown')
    assert.equal(score(withTally(emptyEvidenceLedger(), NOON, 'A', 2500, 0), 'A')?.tier, 'proven')
  })

  it('calls a node bad once enough failures pile up at a high rate', () => {
    assert.equal(score(withTally(emptyEvidenceLedger(), NOON, 'A', 3000, 40), 'A')?.tier, 'bad')
    assert.equal(
      score(withTally(emptyEvidenceLedger(), NOON, 'A', 500, 20), 'A')?.tier,
      'bad',
      'a high rate is damning even on a modest sample'
    )
    assert.equal(
      score(withTally(emptyEvidenceLedger(), NOON, 'A', 25, 3), 'A')?.tier,
      'bad',
      'three failures in a few dozen connections cannot be shrugged off'
    )
  })

  it('does not call a node bad because of a couple of failures on a tiny sample', () => {
    assert.equal(score(withTally(emptyEvidenceLedger(), NOON, 'A', 40, 2), 'A')?.tier, 'unknown')
  })

  it('gives no verdict when the failure rate sits between the two lines', () => {
    assert.equal(
      score(withTally(emptyEvidenceLedger(), NOON, 'A', 20_000, 50), 'A')?.tier,
      'unknown'
    )
  })

  it('does not prove a node whose clean-looking record is still too thin', () => {
    assert.equal(score(withTally(emptyEvidenceLedger(), NOON, 'A', 2900, 3), 'A')?.tier, 'unknown')
  })

  it('weighs a week-old record at half', () => {
    const ledger = emptyEvidenceLedger()
    withTally(ledger, NOON - 7 * DAY, 'A', 10_000, 100)

    const evidence = score(ledger, 'A')

    assert.ok(Math.abs((evidence?.attempts ?? 0) - 5050) < 60, `attempts=${evidence?.attempts}`)
    assert.ok(Math.abs((evidence?.failureRate ?? 0) - 100 / 10_100) < 1e-9)
  })

  it('lets recent trouble outweigh an old clean streak', () => {
    const ledger = emptyEvidenceLedger()
    withTally(ledger, NOON - 14 * DAY, 'A', 20_000, 0)
    withTally(ledger, NOON, 'A', 4000, 60)

    assert.equal(score(ledger, 'A')?.tier, 'bad')
  })

  it('releases a bad ban after BAD_RECENT_DAYS without new failures while keeping proven memory intact', () => {
    const ledger = emptyEvidenceLedger()
    withTally(ledger, NOON, 'BadNode', 7077, 54)
    withTally(ledger, NOON, 'GoodNode', 5000, 1)

    // 3 天内维持 bad 禁赛
    assert.equal(
      scoreNodeEvidence(ledger, NOON + BAD_RECENT_DAYS * DAY).get('BadNode')?.tier,
      'bad'
    )
    // 超过 3 天无新失败 → 自动解除 bad 禁赛，退回 unknown（但仍排在未测节点之后）
    const day4 = scoreNodeEvidence(ledger, NOON + (BAD_RECENT_DAYS + 1) * DAY)
    assert.equal(day4.get('BadNode')?.tier, 'unknown')
    assert.equal(day4.get('GoodNode')?.tier, 'proven')
    assert.deepEqual(rankByEvidence(['BadNode', 'Untested', 'GoodNode'], day4), [
      'GoodNode',
      'Untested',
      'BadNode'
    ])
  })

  it('does not list nodes that were never seen', () => {
    assert.equal(score(emptyEvidenceLedger(), 'A'), undefined)
  })

  it('demotes nodes with 2+ evictions in rolling 24h (even across UTC midnight) to bad without punishing 72h-spaced veterans', () => {
    // 1) 20 分钟内连挂 2 次的探针抽风节点（US-02 模型）：即使拨号零报错也判 bad
    const flaky = withTally(emptyEvidenceLedger(), NOON, 'US02', 4500, 1)
    recordCursorLogEvent(flaky, eviction(NOON - 30 * 60_000, 'US02'), ANYTIME)
    recordCursorLogEvent(flaky, eviction(NOON - 10 * 60_000, 'US02'), ANYTIME)
    const flakyEv = scoreNodeEvidence(flaky, NOON).get('US02')
    assert.equal(flakyEv?.tier, 'bad')
    assert.equal(flakyEv?.evictions24h, 2)

    // 2) 跨 UTC 零点相隔 10 分钟（23:55Z 与 00:05Z）仍命中滚动 24h 窗口判 bad
    const crossMidnightNow = Date.parse('2026-12-15T01:00:00Z')
    const cross = withTally(emptyEvidenceLedger(), crossMidnightNow, 'Cross', 3000, 0)
    recordCursorLogEvent(cross, eviction(Date.parse('2026-12-14T23:55:00Z'), 'Cross'), ANYTIME)
    recordCursorLogEvent(cross, eviction(Date.parse('2026-12-15T00:05:00Z'), 'Cross'), ANYTIME)
    assert.equal(scoreNodeEvidence(cross, crossMidnightNow).get('Cross')?.tier, 'bad')

    // 3) 72 小时超稳老将：第 1 天与第 3 天各偶发 1 次强换（任意 24h 内仅 1 次）→ 暂不评 proven，但绝不误杀为 bad
    const veteran = withTally(emptyEvidenceLedger(), NOON, 'Veteran', 20_000, 2)
    recordCursorLogEvent(veteran, eviction(NOON - 2 * DAY, 'Veteran'), ANYTIME)
    recordCursorLogEvent(veteran, eviction(NOON - 60_000, 'Veteran'), ANYTIME)
    const veteranEv = scoreNodeEvidence(veteran, NOON).get('Veteran')
    assert.equal(veteranEv?.tier, 'unknown')
    assert.ok((veteranEv?.upperBound ?? 1) <= 0.005, 'remains eligible in solid bucket')

    // 4) 超过 24 小时无新强换自动解禁 bad，超过 72 小时恢复 proven
    assert.equal(
      scoreNodeEvidence(flaky, NOON + EVICTION_BAD_WINDOW_MS + 1000).get('US02')?.tier,
      'unknown'
    )
    assert.equal(
      scoreNodeEvidence(flaky, NOON + BAD_RECENT_DAYS * DAY + 1000).get('US02')?.tier,
      'proven'
    )
  })
})

describe('rankByEvidence', () => {
  const evidence = new Map<string, NodeEvidence>([
    ['proven-best', { tier: 'proven', failureRate: 0.0001, upperBound: 0.0004, attempts: 30_000 }],
    ['proven-good', { tier: 'proven', failureRate: 0.0005, upperBound: 0.0016, attempts: 9000 }],
    ['solid-large', { tier: 'unknown', failureRate: 0.0019, upperBound: 0.0025, attempts: 26_000 }],
    ['solid-clean', { tier: 'unknown', failureRate: 0, upperBound: 0.0042, attempts: 900 }],
    ['thin-clean', { tier: 'unknown', failureRate: 0, upperBound: 0.045, attempts: 80 }],
    ['tiny-clean', { tier: 'unknown', failureRate: 0, upperBound: 0.65, attempts: 2 }],
    ['noisy-low', { tier: 'unknown', failureRate: 0.006, upperBound: 0.011, attempts: 2500 }],
    ['noisy-high', { tier: 'unknown', failureRate: 0.08, upperBound: 0.25, attempts: 25 }],
    ['awful', { tier: 'bad', failureRate: 0.02, upperBound: 0.03, attempts: 9000 }]
  ])

  it('orders proven (≤0.2%) → solid (≤0.5%, by upperBound even with non-zero failures) → untested/thin-clean (input order) → noisy (>0.5%) and drops bad', () => {
    assert.deepEqual(
      rankByEvidence(
        [
          'new1',
          'awful',
          'noisy-high',
          'thin-clean',
          'proven-good',
          'tiny-clean',
          'noisy-low',
          'solid-large',
          'new2',
          'solid-clean',
          'proven-best'
        ],
        evidence
      ),
      [
        'proven-best',
        'proven-good',
        'solid-large',
        'solid-clean',
        'new1',
        'thin-clean',
        'tiny-clean',
        'new2',
        'noisy-low',
        'noisy-high'
      ]
    )
  })

  it('leaves the order alone when there is no evidence at all', () => {
    assert.deepEqual(rankByEvidence(['b', 'a', 'c'], new Map()), ['b', 'a', 'c'])
  })
})

describe('parseEvidenceLedger', () => {
  it('accepts what the ledger itself produces', () => {
    const ledger = ledgerOf(route(NOON, 'A'), failure(NOON + 1000))
    ledger.scanned['core-2026-12-8.log'] = { offset: 1234, head: '74696d65' }

    assert.deepEqual(parseEvidenceLedger(JSON.parse(JSON.stringify(ledger))), ledger)
  })

  it('rejects anything with the wrong shape instead of guessing', () => {
    const valid = JSON.parse(JSON.stringify(ledgerOf(route(NOON, 'A'))))
    for (const broken of [
      null,
      [],
      { ...valid, version: 1 },
      { ...valid, version: 2 },
      { ...valid, version: 3 },
      { ...valid, version: 4 },
      { ...valid, version: 5 },
      { ...valid, version: 6 },
      { ...valid, version: 8 },
      { ...valid, days: [] },
      { ...valid, days: { '2026-12-14': { A: [1] } } },
      { ...valid, days: { '2026-12-14': { A: [1, -1] } } },
      { ...valid, dialBurst: { A: [1] } },
      { ...valid, poolEvictions: { A: 'bad' } },
      { ...valid, lastRoute: { g: { leaf: 1, atMs: 0 } } },
      { ...valid, recentFailures: { c: 'x' } },
      { ...valid, lastStartupAtMs: -1 },
      { ...valid, lastStartupAtMs: 'x' },
      { ...valid, watermarkMs: -1 },
      { ...valid, watermarkMs: 'x' },
      { ...valid, watermarkMs: undefined },
      { ...valid, scanned: { f: 1234 } },
      { ...valid, scanned: { f: { offset: 'x', head: '' } } },
      { ...valid, scanned: { f: { offset: 1, head: 5 } } }
    ]) {
      assert.equal(parseEvidenceLedger(broken), undefined, JSON.stringify(broken))
    }
  })
})
