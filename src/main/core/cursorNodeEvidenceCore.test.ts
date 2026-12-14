import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  emptyEvidenceLedger,
  parseEvidenceLedger,
  pruneEvidenceLedger,
  rankByEvidence,
  recordCursorLogEvent,
  scoreNodeEvidence,
  type EvidenceLedger,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
import type { CursorLogEvent } from './cursorNodeEvidenceParse'
import { poolNodeNameOf } from './cursorStablePoolCore'

const GROUP = '🎯 Cursor 专用'
const NOON = Date.parse('2026-12-14T12:00:00Z')
const DAY = 24 * 60 * 60_000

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

function ledgerOf(...events: CursorLogEvent[]): EvidenceLedger {
  const ledger = emptyEvidenceLedger()
  for (const event of events) {
    recordCursorLogEvent(ledger, event)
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
    recordCursorLogEvent(ledger, route(NOON, 'A'))
    for (let i = 0; i < 400; i += 1) {
      recordCursorLogEvent(ledger, failure(NOON + i * 60_000, `c${i}`))
      recordCursorLogEvent(ledger, route(NOON + i * 60_000 + 1, 'A'))
    }

    assert.ok(Object.keys(ledger.recentFailures).length <= 130)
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

  it('does not list nodes that were never seen', () => {
    assert.equal(score(emptyEvidenceLedger(), 'A'), undefined)
  })
})

describe('rankByEvidence', () => {
  const evidence = new Map<string, NodeEvidence>([
    ['good', { tier: 'proven', failureRate: 0.0002, attempts: 30_000 }],
    ['good2', { tier: 'proven', failureRate: 0.001, attempts: 9000 }],
    ['meh', { tier: 'unknown', failureRate: 0.003, attempts: 9000 }],
    ['awful', { tier: 'bad', failureRate: 0.02, attempts: 9000 }]
  ])

  it('moves proven nodes to the front, drops bad ones and keeps the rest in order', () => {
    assert.deepEqual(rankByEvidence(['new1', 'awful', 'meh', 'good2', 'new2', 'good'], evidence), [
      'good2',
      'good',
      'new1',
      'meh',
      'new2'
    ])
  })

  it('leaves the order alone when there is no evidence at all', () => {
    assert.deepEqual(rankByEvidence(['b', 'a', 'c'], new Map()), ['b', 'a', 'c'])
  })
})

describe('parseEvidenceLedger', () => {
  it('accepts what the ledger itself produces', () => {
    const ledger = ledgerOf(route(NOON, 'A'), failure(NOON + 1000))
    ledger.scanned['core-2026-12-8.log'] = 1234

    assert.deepEqual(parseEvidenceLedger(JSON.parse(JSON.stringify(ledger))), ledger)
  })

  it('rejects anything with the wrong shape instead of guessing', () => {
    const valid = JSON.parse(JSON.stringify(ledgerOf(route(NOON, 'A'))))
    for (const broken of [
      null,
      [],
      { ...valid, version: 2 },
      { ...valid, days: [] },
      { ...valid, days: { '2026-12-14': { A: [1] } } },
      { ...valid, days: { '2026-12-14': { A: [1, -1] } } },
      { ...valid, lastRoute: { g: { leaf: 1, atMs: 0 } } },
      { ...valid, recentFailures: { c: 'x' } },
      { ...valid, scanned: { f: 'x' } }
    ]) {
      assert.equal(parseEvidenceLedger(broken), undefined, JSON.stringify(broken))
    }
  })
})
