import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { emptyEvidenceLedger, scoreNodeEvidence } from './cursorNodeEvidenceCore'
import {
  buildCursorNodeLossSummaries,
  formatCursorLossBadgeTooltip,
  formatCursorLossKindLabel,
  formatCursorLossTimestamp,
  MAX_RECENT_LOSS_EVENTS,
  resolveCursorNodeLossStatus
} from './cursorPoolNodeLossCore'

const HOUR = 60 * 60_000
const NOW = Date.parse('2026-12-22T05:00:00.000Z')

describe('cursorPoolNodeLossCore', () => {
  it('merges 72h evictions and isolated disconnects newest-first, caps to 5 recent items, and excludes expired entries', () => {
    const ledger = emptyEvidenceLedger()
    ledger.days['2026-12-21'] = {
      '韩国KR-HY2': [30_000, 3, 2],
      '🇭🇰 新加坡 V2': [3_000, 0, 0],
      '🇯🇵 日本 02': [2_000, 1, 0],
      '台湾-优化': [18, 4, 1]
    }
    ledger.poolEvictions['韩国KR-HY2'] = [
      [NOW - 80 * HOUR, 1], // >72h: excluded
      [NOW - 65 * HOUR, 0],
      [NOW - 50 * HOUR, 1],
      [NOW - 2 * HOUR, 1]
    ]
    ledger.clientDisconnects['韩国KR-HY2'] = [
      NOW - 75 * HOUR, // >72h: excluded
      NOW - 30 * HOUR,
      NOW - 18 * HOUR,
      NOW - 10 * HOUR
    ]
    ledger.poolEvictions['台湾-优化'] = [[NOW - 3 * HOUR, 1]]
    // Only expired events and no days entry -> omitted from summaries
    ledger.clientDisconnects['已过期节点'] = [NOW - 90 * HOUR]
    // Unscored node with a recent disconnect -> still surfaced with unknown tier
    ledger.clientDisconnects['纯断连节点'] = [NOW - 1 * HOUR]

    const evidenceMap = scoreNodeEvidence(ledger, NOW)
    const summaries = buildCursorNodeLossSummaries(ledger, evidenceMap, NOW)

    assert.equal(summaries['已过期节点'], undefined)

    const kr = summaries['韩国KR-HY2']
    assert.ok(kr)
    assert.equal(kr.count72h, 6)
    assert.equal(kr.count24h, 3)
    assert.equal(kr.degraded, true)
    assert.equal(kr.solid, false)
    assert.equal(kr.recentLosses.length, MAX_RECENT_LOSS_EVENTS)
    assert.deepEqual(kr.recentLosses, [
      { atMs: NOW - 2 * HOUR, kind: 'short-eviction' },
      { atMs: NOW - 10 * HOUR, kind: 'disconnect' },
      { atMs: NOW - 18 * HOUR, kind: 'disconnect' },
      { atMs: NOW - 30 * HOUR, kind: 'disconnect' },
      { atMs: NOW - 50 * HOUR, kind: 'short-eviction' }
    ])

    const sg = summaries['🇭🇰 新加坡 V2']
    assert.equal(sg?.tier, 'proven')
    assert.equal(sg?.solid, true)
    assert.equal(sg?.degraded, false)
    assert.equal(sg?.count72h, 0)
    assert.deepEqual(sg?.recentLosses, [])

    const jp = summaries['🇯🇵 日本 02']
    assert.equal(jp?.tier, 'unknown')
    assert.equal(jp?.solid, true)
    assert.equal(jp?.count72h, 0)

    const tw = summaries['台湾-优化']
    assert.equal(tw?.tier, 'bad')
    assert.equal(tw?.degraded, true)
    assert.equal(tw?.count24h, 1)

    const discOnly = summaries['纯断连节点']
    assert.equal(discOnly?.tier, 'unknown')
    assert.equal(discOnly?.count72h, 1)
    assert.equal(discOnly?.recentLosses[0]?.kind, 'disconnect')
  })

  it('orders same-timestamp eviction before disconnect deterministically and formats status/badge tooltips cleanly', () => {
    const ledger = emptyEvidenceLedger()
    ledger.poolEvictions['节点A'] = [[NOW - HOUR, 0]]
    ledger.clientDisconnects['节点A'] = [NOW - HOUR]
    const summaries = buildCursorNodeLossSummaries(ledger, new Map(), NOW)
    assert.deepEqual(
      summaries['节点A'].recentLosses.map((e) => e.kind),
      ['eviction', 'disconnect']
    )

    assert.deepEqual(
      resolveCursorNodeLossStatus({
        tier: 'bad',
        solid: false,
        degraded: true,
        count24h: 2,
        count72h: 2,
        recentLosses: []
      }),
      { label: '已禁赛', color: 'danger' }
    )
    assert.deepEqual(
      resolveCursorNodeLossStatus({
        tier: 'unknown',
        solid: false,
        degraded: true,
        count24h: 2,
        count72h: 3,
        recentLosses: []
      }),
      { label: '待淘汰', color: 'danger' }
    )
    assert.deepEqual(
      resolveCursorNodeLossStatus({
        tier: 'proven',
        solid: true,
        degraded: false,
        count24h: 0,
        count72h: 0,
        recentLosses: []
      }),
      { label: '金牌', color: 'success' }
    )
    assert.deepEqual(
      resolveCursorNodeLossStatus({
        tier: 'unknown',
        solid: true,
        degraded: false,
        count24h: 0,
        count72h: 1,
        recentLosses: []
      }),
      { label: '准稳健', color: 'accent' }
    )
    assert.deepEqual(
      resolveCursorNodeLossStatus({
        tier: 'unknown',
        solid: false,
        degraded: false,
        count24h: 1,
        count72h: 1,
        recentLosses: []
      }),
      { label: '观察中', color: 'default' }
    )

    assert.equal(formatCursorLossKindLabel('short-eviction'), '短命强切')
    assert.equal(formatCursorLossKindLabel('eviction'), '实损强切')
    assert.equal(formatCursorLossKindLabel('disconnect'), '真实断流')
    assert.match(formatCursorLossTimestamp(NOW), /^\d{2}-\d{2} \d{2}:\d{2}$/)

    const tipWithOverflow = formatCursorLossBadgeTooltip({
      tier: 'unknown',
      solid: false,
      degraded: true,
      count24h: 3,
      count72h: 6,
      recentLosses: [
        { atMs: NOW - HOUR, kind: 'short-eviction' },
        { atMs: NOW - 2 * HOUR, kind: 'disconnect' }
      ]
    })
    assert.match(tipWithOverflow, /^近 72h 真实损失 6 次（24h 3 次 · 待淘汰）/)
    assert.match(tipWithOverflow, /短命强切/)
    assert.match(tipWithOverflow, /真实断流/)
    assert.match(tipWithOverflow, /…等共 6 次$/)

    const tipExact = formatCursorLossBadgeTooltip({
      tier: 'unknown',
      solid: true,
      degraded: false,
      count24h: 1,
      count72h: 1,
      recentLosses: [{ atMs: NOW - HOUR, kind: 'eviction' }]
    })
    assert.doesNotMatch(tipExact, /…等共/)
  })
})
