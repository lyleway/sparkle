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
      NOW - 80 * HOUR, // >72h: excluded
      NOW - 65 * HOUR,
      NOW - 50 * HOUR,
      NOW - 2 * HOUR
    ]
    ledger.clientDisconnects['韩国KR-HY2'] = [
      NOW - 75 * HOUR, // >72h: excluded
      NOW - 30 * HOUR,
      NOW - 18 * HOUR,
      NOW - 10 * HOUR
    ]
    ledger.poolEvictions['台湾-优化'] = [NOW - 3 * HOUR]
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
      { atMs: NOW - 2 * HOUR, kind: 'eviction' },
      { atMs: NOW - 10 * HOUR, kind: 'disconnect' },
      { atMs: NOW - 18 * HOUR, kind: 'disconnect' },
      { atMs: NOW - 30 * HOUR, kind: 'disconnect' },
      { atMs: NOW - 50 * HOUR, kind: 'eviction' }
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
    ledger.poolEvictions['节点A'] = [NOW - HOUR]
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

    assert.equal(formatCursorLossKindLabel('eviction'), '真实故障强切')
    assert.equal(formatCursorLossKindLabel('disconnect'), '真实断流')
    assert.match(formatCursorLossTimestamp(NOW), /^\d{2}-\d{2} \d{2}:\d{2}$/)

    const tipWithOverflow = formatCursorLossBadgeTooltip({
      tier: 'bad',
      solid: false,
      degraded: true,
      count24h: 3,
      count72h: 6,
      recentLosses: [
        { atMs: NOW - HOUR, kind: 'eviction' },
        { atMs: NOW - 2 * HOUR, kind: 'disconnect' }
      ]
    })
    assert.match(tipWithOverflow, /^近 72h 真实损失 6 次（24h 3 次 · 已禁赛）/)
    assert.match(tipWithOverflow, /真实故障强切/)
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

  it('tracks outage episodes separately from business losses, formats outage labels/tooltips, and orders eviction -> disconnect -> outage deterministically', () => {
    const ledger = emptyEvidenceLedger()
    ledger.outageEpisodes['🇯🇵 日本 02'] = [NOW - 80 * HOUR, NOW - 10 * HOUR, NOW - 2 * HOUR]
    ledger.poolEvictions['混合节点'] = [NOW - HOUR]
    ledger.clientDisconnects['混合节点'] = [NOW - HOUR]
    ledger.outageEpisodes['混合节点'] = [NOW - HOUR]

    const evidence = scoreNodeEvidence(ledger, NOW)
    const summaries = buildCursorNodeLossSummaries(ledger, evidence, NOW)

    const jp02 = summaries['🇯🇵 日本 02']
    assert.ok(jp02)
    assert.equal(jp02.tier, 'bad')
    assert.equal(jp02.degraded, true)
    assert.equal(jp02.count24h, 0)
    assert.equal(jp02.count72h, 0)
    assert.equal(jp02.outageCount24h, 2)
    assert.equal(jp02.outageCount72h, 2)
    assert.deepEqual(jp02.recentLosses, [
      { atMs: NOW - 2 * HOUR, kind: 'outage' },
      { atMs: NOW - 10 * HOUR, kind: 'outage' }
    ])

    const mixed = summaries['混合节点']
    assert.ok(mixed)
    assert.equal(mixed.count72h, 2)
    assert.equal(mixed.outageCount72h, 1)
    assert.deepEqual(
      mixed.recentLosses.map((e) => e.kind),
      ['eviction', 'disconnect', 'outage']
    )

    assert.equal(formatCursorLossKindLabel('outage'), '节点宕机')
    const outageOnlyTip = formatCursorLossBadgeTooltip(jp02)
    assert.match(outageOnlyTip, /^近 72h 节点宕机 2 次（24h 2 次 · 已禁赛）/)
    assert.match(outageOnlyTip, /节点宕机/)

    const mixedTip = formatCursorLossBadgeTooltip(mixed)
    assert.match(mixedTip, /^近 72h 真实损失 2 次（24h 2 次 · 节点宕机 1 次 · /)
  })
})
