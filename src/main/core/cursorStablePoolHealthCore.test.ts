import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { poolNodeNameOf } from './cursorStablePoolCore'
import {
  createCursorPoolHealthTracker,
  CURSOR_HEALTH_DIAL_BURST_THRESHOLD,
  CURSOR_HEALTH_DIAL_BURST_WINDOW_MS,
  CURSOR_HEALTH_FAST_PROBE_FAILURES,
  CURSOR_HEALTH_MIN_DEGRADED_FAILURES,
  CURSOR_HEALTH_QUARANTINE_MS,
  CURSOR_HEALTH_SETTLE_MS,
  CURSOR_HEALTH_WINDOW_MS,
  formatContinuousDuration,
  formatCursorUptimeTooltip,
  sortPoolMembersByEvidence,
  withPoolDeadStrikes
} from './cursorStablePoolHealthCore'

const START = 1_700_000_000_000
const A = poolNodeNameOf('美国 02')
const B = poolNodeNameOf('日本 01')
const C = poolNodeNameOf('新加坡 01')

describe('createCursorPoolHealthTracker', () => {
  it('tracks continuous uptime for the active node and resets only when the node changes or resets', () => {
    const tracker = createCursorPoolHealthTracker()
    assert.deepEqual(tracker.snapshot(), {
      activeNode: '',
      originalName: '',
      sinceMs: 0,
      switchedAtMs: 0
    })

    tracker.observeActive(A, START)
    assert.deepEqual(tracker.snapshot(), {
      activeNode: A,
      originalName: '美国 02',
      sinceMs: START,
      switchedAtMs: 0
    })

    tracker.observeActive(A, START + 90_000)
    assert.equal(tracker.snapshot().sinceMs, START)
    assert.equal(tracker.snapshot().switchedAtMs, 0)

    tracker.observeActive(B, START + 120_000)
    assert.deepEqual(tracker.snapshot(), {
      activeNode: B,
      originalName: '日本 01',
      sinceMs: START + 120_000,
      switchedAtMs: START + 120_000
    })

    tracker.markSwitched(B, C, START + 240_000)
    assert.deepEqual(tracker.snapshot(), {
      activeNode: C,
      originalName: '新加坡 01',
      sinceMs: START + 240_000,
      switchedAtMs: START + 240_000
    })

    tracker.reset()
    assert.deepEqual(tracker.snapshot(), {
      activeNode: '',
      originalName: '',
      sinceMs: 0,
      switchedAtMs: 0
    })
  })

  it('ignores failures during the post-switch settle period to avoid blaming the new node for stale timeouts', () => {
    const tracker = createCursorPoolHealthTracker()
    tracker.observeActive(A, START)

    for (let i = 0; i < 10; i += 1) {
      assert.equal(tracker.recordDialFailure(START + CURSOR_HEALTH_SETTLE_MS - 1), undefined)
    }
  })

  it('demotes evidence-degraded seats below healthy occupied seats while still keeping them as non-deadlocking fallbacks', () => {
    const D = poolNodeNameOf('新加坡 I3')
    const tracker = createCursorPoolHealthTracker()
    const all = [A, B, C, D]
    const siblings = new Set([B, C])
    const degraded = new Set(['新加坡 I3'])

    assert.deepEqual(tracker.pickReplacements(all, A, START + 60_000, siblings, degraded), [
      B,
      C,
      D
    ])

    tracker.quarantine(D, START + 10_000)
    tracker.quarantine(B, START + 20_000)
    tracker.quarantine(C, START + 30_000)
    assert.deepEqual(tracker.pickReplacements(all, A, START + 60_000, new Set(), degraded), [
      B,
      C,
      D
    ])
  })

  it('dedupes concurrent dial failures per 15s burst window, emits one fast probe-now per burst, and degrades only at >=3 distinct bursts within 120s', () => {
    const tracker = createCursorPoolHealthTracker()
    tracker.observeActive(A, START)
    const settled = START + CURSOR_HEALTH_SETTLE_MS

    // Burst 1: 5 concurrent failures in 3s -> triggers probe-now ONCE at failure #2, NOT degraded!
    assert.equal(tracker.recordDialFailure(settled), undefined)
    assert.deepEqual(tracker.recordDialFailure(settled + 500), {
      kind: 'probe-now',
      degraded: false,
      node: A,
      reason: 'dial-burst',
      count: CURSOR_HEALTH_FAST_PROBE_FAILURES
    })
    assert.equal(tracker.recordDialFailure(settled + 1_000), undefined)
    assert.equal(tracker.recordDialFailure(settled + 2_000), undefined)
    assert.equal(tracker.recordDialFailure(settled + 3_000), undefined)

    // Burst 2 (74s later, reproducing 15:26 + 15:27 on 日本 02): 5 concurrent fails -> only 2nd burst, still probe-now, NOT degraded!
    const burst2 = settled + 74_000
    assert.equal(tracker.recordDialFailure(burst2), undefined)
    assert.deepEqual(tracker.recordDialFailure(burst2 + 400), {
      kind: 'probe-now',
      degraded: false,
      node: A,
      reason: 'dial-burst',
      count: CURSOR_HEALTH_FAST_PROBE_FAILURES
    })
    for (let i = 2; i < 5; i += 1) {
      assert.equal(tracker.recordDialFailure(burst2 + i * 500), undefined)
    }

    // Burst 3 within 120s (20s after burst2, 94s after burst1): 3rd distinct burst AND >=6 total raw failures -> degraded!
    const burst3 = burst2 + CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 5_000
    assert.deepEqual(tracker.recordDialFailure(burst3), {
      kind: 'degraded',
      degraded: true,
      node: A,
      reason: 'dial-failures',
      count: 11
    })
  })

  it('never degrades on 3 spaced single stray failures (1+1+1 < 6 total raw failures)', () => {
    const tracker = createCursorPoolHealthTracker()
    tracker.observeActive(A, START)
    const settled = START + CURSOR_HEALTH_SETTLE_MS

    assert.equal(tracker.recordDialFailure(settled), undefined)
    assert.equal(
      tracker.recordDialFailure(settled + CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000),
      undefined
    )
    // 3rd single stray failure in 120s: 3 bursts, but total raw = 3 < CURSOR_HEALTH_MIN_DEGRADED_FAILURES (6)
    assert.equal(
      tracker.recordDialFailure(settled + (CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000) * 2),
      undefined
    )
    assert.equal(CURSOR_HEALTH_DIAL_BURST_THRESHOLD, 3)
    assert.equal(CURSOR_HEALTH_MIN_DEGRADED_FAILURES, 6)
  })

  it('expires old burst windows outside 120s and recovers cleanly on backwards clock jump', () => {
    const tracker = createCursorPoolHealthTracker()
    tracker.observeActive(A, START)
    const settled = START + CURSOR_HEALTH_SETTLE_MS

    // 2 bursts expire after 120s
    assert.equal(tracker.recordDialFailure(settled), undefined)
    assert.equal(
      tracker.recordDialFailure(settled + CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000),
      undefined
    )

    const later = settled + CURSOR_HEALTH_WINDOW_MS + 30_000
    assert.equal(tracker.recordDialFailure(later), undefined)
    // Backwards clock jump resets burst history without crashing or falsely degrading
    assert.equal(tracker.recordDialFailure(later - 5_000), undefined)
  })

  it('prioritizes non-quarantined pool copies while keeping cooling nodes as earliest-expiry fallback', () => {
    const tracker = createCursorPoolHealthTracker()
    const all = [A, B, C, '非池节点']
    tracker.observeActive(A, START)
    tracker.markSwitched(A, B, START + 100_000)

    assert.equal(tracker.snapshot().activeNode, B)
    assert.equal(tracker.snapshot().sinceMs, START + 100_000)

    assert.deepEqual(tracker.pickReplacements(all, B, START + 200_000), [C, A])
    assert.deepEqual(
      tracker.pickReplacements(all, B, START + 100_000 + CURSOR_HEALTH_QUARANTINE_MS),
      [A, C]
    )
    assert.deepEqual(tracker.pickReplacements(all, B, START - 10_000), [A, C])
  })

  it('supports direct quarantine and orders all-cooling fallbacks by earliest expiry', () => {
    const tracker = createCursorPoolHealthTracker()
    const all = [A, B, C]
    tracker.quarantine(A, START + 10_000)
    assert.deepEqual(tracker.pickReplacements(all, B, START + 60_000), [C, A])

    tracker.markSwitched(B, C, START + 120_000)
    assert.deepEqual(tracker.pickReplacements(all, C, START + 180_000), [A, B])
  })

  it('prefers unoccupied hot standby over sibling-occupied nodes and exposes quarantine state', () => {
    const D = poolNodeNameOf('新加坡 02')
    const tracker = createCursorPoolHealthTracker()
    const all = [A, B, C, D]
    const siblings = new Set([B, C])

    assert.equal(tracker.isQuarantined(A, START), false)
    tracker.quarantine(A, START + 10_000)
    assert.equal(tracker.isQuarantined(A, START + 60_000), true)
    assert.equal(tracker.isQuarantined(A, START + 10_000 + CURSOR_HEALTH_QUARANTINE_MS), false)

    assert.deepEqual(tracker.pickReplacements(all, A, START + 60_000, siblings), [D, B, C])

    tracker.quarantine(D, START + 20_000)
    assert.deepEqual(tracker.pickReplacements(all, A, START + 60_000, siblings), [B, C, D])
  })

  it('orders non-degraded replacements by live evidence (proven/solid before higher-loss Bucket 3) while keeping bad last', () => {
    const SG = poolNodeNameOf('新加坡SG-HY2')
    const JP_V0 = poolNodeNameOf('🇯🇵 日本 V0 | 移动优化 | 2x')
    const KR_01 = poolNodeNameOf('🇰🇷 韩国 01')
    const KR_HY2 = poolNodeNameOf('韩国KR-HY2')
    const US_02 = poolNodeNameOf('🇺🇸 美国 02')
    const tracker = createCursorPoolHealthTracker()
    const evidence = new Map<string, NodeEvidence>([
      [
        '新加坡SG-HY2',
        {
          tier: 'unknown',
          failureRate: 0.00297,
          upperBound: 0.0051,
          attempts: 4318,
          evictions24h: 1,
          evictions72h: 2,
          clientDisconnects24h: 0,
          clientDisconnects72h: 0
        }
      ],
      [
        '🇰🇷 韩国 01',
        {
          tier: 'unknown',
          failureRate: 0.00462,
          upperBound: 0.00848,
          attempts: 2165.6,
          evictions24h: 1,
          evictions72h: 2,
          clientDisconnects24h: 0,
          clientDisconnects72h: 0
        }
      ],
      [
        '韩国KR-HY2',
        {
          tier: 'unknown',
          failureRate: 0.0008,
          upperBound: 0.00122,
          attempts: 26508.8,
          evictions24h: 0,
          evictions72h: 1,
          clientDisconnects24h: 0,
          clientDisconnects72h: 0
        }
      ],
      [
        '🇺🇸 美国 02',
        {
          tier: 'unknown',
          failureRate: 0.00082,
          upperBound: 0.00267,
          attempts: 2997.7,
          evictions24h: 0,
          evictions72h: 0,
          clientDisconnects24h: 0,
          clientDisconnects72h: 0
        }
      ],
      [
        '🇯🇵 日本 V0 | 移动优化 | 2x',
        {
          tier: 'proven',
          failureRate: 0.00039,
          upperBound: 0.00143,
          attempts: 5109.2,
          evictions24h: 0,
          evictions72h: 0,
          clientDisconnects24h: 0,
          clientDisconnects72h: 0
        }
      ]
    ])

    // Static all order puts 🇰🇷 韩国 01 ahead of 韩国KR-HY2; evidence order must prefer 韩国KR-HY2 & 🇺🇸 美国 02 first.
    const all = [SG, JP_V0, KR_01, KR_HY2, US_02]
    assert.deepEqual(sortPoolMembersByEvidence(all, evidence), [JP_V0, KR_HY2, US_02, SG, KR_01])
    assert.deepEqual(
      tracker.pickReplacements(
        all,
        SG,
        START + 60_000,
        new Set([JP_V0, US_02]),
        new Set(),
        evidence
      ),
      [KR_HY2, KR_01, JP_V0, US_02]
    )

    // Bad nodes stay strictly last in sortPoolMembersByEvidence (never dropped by runtime fallback).
    const withBad = new Map(evidence)
    withBad.set('🇰🇷 韩国 01', {
      ...evidence.get('🇰🇷 韩国 01')!,
      tier: 'bad',
      failureRate: 0.02,
      upperBound: 0.03
    })
    assert.equal(sortPoolMembersByEvidence([KR_01, SG, KR_HY2], withBad).at(-1), KR_01)
  })
})

describe('withPoolDeadStrikes', () => {
  it('attaches deadStrikes and threshold only to status entries whose originalName is a pool member', () => {
    const status: CursorPoolStatusMap = {
      '🎯 Cursor 主专用': {
        activeNode: poolNodeNameOf('台湾-优化'),
        originalName: '台湾-优化',
        sinceMs: 1
      },
      '🎯 Cursor Latest 专用': {
        activeNode: poolNodeNameOf('韩国KR-HY2'),
        originalName: '韩国KR-HY2',
        sinceMs: 2
      },
      '🎯 Cursor 3 专用': { activeNode: '', originalName: '', sinceMs: 0 }
    }
    const next = withPoolDeadStrikes(status, [{ name: '台湾-优化', deadStrikes: 2 }], 3)
    assert.deepEqual(next['🎯 Cursor 主专用'], {
      ...status['🎯 Cursor 主专用'],
      deadStrikes: 2,
      deadStrikesToEvict: 3
    })
    assert.deepEqual(next['🎯 Cursor Latest 专用'], status['🎯 Cursor Latest 专用'])
    assert.deepEqual(next['🎯 Cursor 3 专用'], status['🎯 Cursor 3 专用'])
    // 纯函数不得改写输入快照
    assert.equal(status['🎯 Cursor 主专用'].deadStrikes, undefined)
  })
})

describe('formatContinuousDuration', () => {
  it('formats durations cleanly across minute, hour, and day boundaries', () => {
    assert.equal(formatContinuousDuration(-100), '<1m')
    assert.equal(formatContinuousDuration(59_999), '<1m')
    assert.equal(formatContinuousDuration(60_000), '1m')
    assert.equal(formatContinuousDuration(12 * 60_000), '12m')
    assert.equal(formatContinuousDuration(60 * 60_000), '1h')
    assert.equal(formatContinuousDuration((3 * 60 + 20) * 60_000), '3h 20m')
    assert.equal(formatContinuousDuration(24 * 60 * 60_000), '1d')
    assert.equal(formatContinuousDuration((2 * 24 + 5) * 60 * 60_000), '2d 5h')
  })
})

describe('formatCursorUptimeTooltip', () => {
  it('renders start clock, stability tier, weighted stats, and 24h real disruptions honestly', () => {
    const baseMs = new Date(2026, 11, 22, 9, 33, 0).getTime()
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·🇯🇵 日本 V1',
        originalName: '🇯🇵 日本 V1',
        sinceMs: baseMs
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康）'
    )
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·🇯🇵 日本 V1',
        originalName: '🇯🇵 日本 V1',
        sinceMs: baseMs,
        tier: 'proven',
        attempts: 352,
        failures: 0,
        failureRate: 0,
        evictions24h: 0,
        clientDisconnects24h: 0
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康） · 稳健 · 近期 352 次 / 0 失败 (0.00%) · 24h 零实损'
    )
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·🇺🇸 美国 02',
        originalName: '🇺🇸 美国 02',
        sinceMs: baseMs,
        tier: 'bad',
        attempts: 48,
        failures: 12,
        failureRate: 0.25,
        evictions24h: 1,
        clientDisconnects24h: 2
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康） · 异常 · 近期 48 次 / 12 失败 (25.00%) · 24h 强换 1 / 断连 2'
    )
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·日本JP-HY2',
        originalName: '日本JP-HY2',
        sinceMs: baseMs,
        tier: 'unknown',
        attempts: 20,
        clientDisconnects24h: 1
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康） · 观察中 · 近期 20 次 / 0 失败 (0.00%) · 24h 强换 0 / 断连 1'
    )
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·日本JP-HY2',
        originalName: '日本JP-HY2',
        sinceMs: baseMs,
        evictions24h: 2
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康） · 24h 强换 2 / 断连 0'
    )
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·🇯🇵 日本 02',
        originalName: '🇯🇵 日本 02',
        sinceMs: baseMs,
        tier: 'bad',
        evictions24h: 0,
        clientDisconnects24h: 0,
        outages24h: 2
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康） · 异常 · 24h 宕机 2'
    )
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·🇺🇸 美国 02',
        originalName: '🇺🇸 美国 02',
        sinceMs: baseMs,
        tier: 'bad',
        evictions24h: 1,
        clientDisconnects24h: 0,
        outages24h: 1
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康） · 异常 · 24h 强换 1 / 断连 0 · 24h 宕机 1'
    )
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·台湾-优化',
        originalName: '台湾-优化',
        sinceMs: baseMs,
        deadStrikes: 2,
        deadStrikesToEvict: 3
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康） · 池内连续判死 2/3 轮（达 3 轮淘汰）'
    )
    assert.equal(
      formatCursorUptimeTooltip({
        activeNode: '稳定池·台湾-优化',
        originalName: '台湾-优化',
        sinceMs: baseMs,
        deadStrikes: 0,
        deadStrikesToEvict: 3
      }),
      '自 09:33 起连续在位（未切换节点，不代表测速健康） · 池内体检 0/3 轮判死'
    )
  })
})
