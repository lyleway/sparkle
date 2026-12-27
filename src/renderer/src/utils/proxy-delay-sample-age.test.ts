import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  formatClockHms,
  formatCursorProbeTimeoutCaption,
  formatFlakyDelayCaption,
  formatFlakyDelayTooltip,
  formatProxyDelaySampleAge,
  formatProxyDelayTooltip,
  resolveProxyTooltipStatus
} from './proxy-delay-sample-age'

describe('proxyDelaySampleAge', () => {
  it('formats relative age buckets without stale second counters', () => {
    const now = Date.parse('2026-07-01T10:05:30.000Z')
    assert.equal(formatProxyDelaySampleAge('2026-07-01T10:05:00.000Z', now, 'zh'), '<1分前')
    assert.equal(formatProxyDelaySampleAge('2026-07-01T10:05:00.000Z', now, 'en'), '<1m ago')
    assert.equal(formatProxyDelaySampleAge('2026-07-01T09:50:00.000Z', now, 'zh'), '15分前')
    assert.equal(formatProxyDelaySampleAge('2026-07-01T08:05:30.000Z', now, 'en'), '2h ago')
  })

  it('formats exact HH:mm:ss local clock time and returns undefined for invalid input', () => {
    assert.match(formatClockHms('2026-07-01T10:05:09.000Z') ?? '', /^\d{2}:\d{2}:09$/)
    assert.equal(formatClockHms(undefined), undefined)
    assert.equal(formatClockHms('not-a-date'), undefined)
  })

  it('builds delay tooltip with exact clock time and sample age', () => {
    const now = Date.parse('2026-07-01T10:05:30.000Z')
    const tip = formatProxyDelayTooltip(1137, '2026-07-01T09:50:00.000Z', now, 'zh')
    assert.match(tip ?? '', /测试于 \d{2}:\d{2}:00（15分前） · 1137ms/)
  })

  it('marks timeout without timestamp gracefully', () => {
    assert.equal(formatProxyDelayTooltip(0, undefined, Date.now(), 'zh'), '延迟测试超时')
  })

  it('has no tooltip for untested nodes', () => {
    assert.equal(formatProxyDelayTooltip(-1, undefined, Date.now(), 'zh'), undefined)
  })

  it('explains a flaky node with both exact failure time and last success sample', () => {
    const now = Date.parse('2026-07-01T10:05:30.000Z')
    const tip = formatFlakyDelayTooltip(
      280,
      '2026-07-01T09:50:00.000Z',
      '2026-07-01T10:05:10.000Z',
      now
    )
    assert.match(tip, /最新测速超时（\d{2}:\d{2}:10 · <1分前）/)
    assert.match(tip, /上次成功 \d{2}:\d{2}:00 · 15分前（280ms）/)
  })

  it('captions an unstable node with when the latest timeout occurred', () => {
    const now = Date.parse('2026-07-01T10:05:30.000Z')
    assert.equal(formatFlakyDelayCaption('2026-07-01T10:05:10.000Z', now), '<1分前超时')
    assert.equal(formatFlakyDelayCaption('2026-07-01T09:50:00.000Z', now), '15分前超时')
    assert.equal(formatFlakyDelayCaption(undefined, now), undefined)
  })

  it('labels Cursor probe timeouts explicitly instead of generic business disconnect wording', () => {
    assert.equal(formatCursorProbeTimeoutCaption('4分前'), '4分前探针超时')
    assert.equal(formatCursorProbeTimeoutCaption(undefined), '探针超时')
  })

  it('derives tooltip status strictly from the latest verdict without contradiction', () => {
    assert.deepEqual(
      resolveProxyTooltipStatus(
        { kind: 'ok', delay: 120, sampledAt: '2026-07-01T10:00:00Z' },
        false
      ),
      { text: '在线', color: 'success' }
    )
    assert.deepEqual(
      resolveProxyTooltipStatus(
        {
          kind: 'flaky',
          delay: 120,
          sampledAt: '2026-07-01T09:59:00Z',
          failedAt: '2026-07-01T10:00:00Z'
        },
        true
      ),
      { text: '不稳定（最新超时）', color: 'warning' }
    )
    assert.deepEqual(
      resolveProxyTooltipStatus({ kind: 'failed', sampledAt: '2026-07-01T10:00:00Z' }, true),
      { text: '离线（超时）', color: 'danger' }
    )
    assert.deepEqual(resolveProxyTooltipStatus({ kind: 'untested' }, true), {
      text: '未测试',
      color: 'default'
    })
    assert.deepEqual(resolveProxyTooltipStatus({ kind: 'untested' }, undefined), {
      text: '未测试',
      color: 'default'
    })
    assert.deepEqual(resolveProxyTooltipStatus({ kind: 'untested' }, false), {
      text: '离线',
      color: 'danger'
    })
  })
})
