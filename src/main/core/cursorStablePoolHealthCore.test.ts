import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { poolNodeNameOf } from './cursorStablePoolCore'
import {
  createCursorPoolHealthTracker,
  CURSOR_HEALTH_CLIENT_DEDUPE_MS,
  CURSOR_HEALTH_CLIENT_DISCONNECT_THRESHOLD,
  CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD,
  CURSOR_HEALTH_QUARANTINE_MS,
  CURSOR_HEALTH_SETTLE_MS,
  CURSOR_HEALTH_WINDOW_MS,
  formatContinuousDuration
} from './cursorStablePoolHealthCore'

const START = 1_700_000_000_000
const A = poolNodeNameOf('美国 02')
const B = poolNodeNameOf('日本 01')
const C = poolNodeNameOf('新加坡 01')

describe('createCursorPoolHealthTracker', () => {
  it('tracks continuous uptime for the active node and resets only when the node changes or resets', () => {
    const tracker = createCursorPoolHealthTracker()
    assert.deepEqual(tracker.snapshot(), { activeNode: '', originalName: '', sinceMs: 0 })

    tracker.observeActive(A, START)
    assert.deepEqual(tracker.snapshot(), { activeNode: A, originalName: '美国 02', sinceMs: START })

    // 同一节点持续在位时不重置起始时刻
    tracker.observeActive(A, START + 90_000)
    assert.equal(tracker.snapshot().sinceMs, START)

    // 切换到新节点后重新开始计时
    tracker.observeActive(B, START + 120_000)
    assert.deepEqual(tracker.snapshot(), {
      activeNode: B,
      originalName: '日本 01',
      sinceMs: START + 120_000
    })

    tracker.reset()
    assert.deepEqual(tracker.snapshot(), { activeNode: '', originalName: '', sinceMs: 0 })
  })

  it('ignores failures during the post-switch settle period to avoid blaming the new node for stale timeouts', () => {
    const tracker = createCursorPoolHealthTracker()
    tracker.observeActive(A, START)

    for (let i = 0; i < CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD + 2; i += 1) {
      assert.equal(tracker.recordDialFailure(START + CURSOR_HEALTH_SETTLE_MS - 1), undefined)
    }
    assert.equal(tracker.recordClientDisconnect(START + 10_000), undefined)
    assert.equal(tracker.recordClientDisconnect(START + 50_000), undefined)
  })

  it('triggers degraded verdict after repeated deduped client disconnects within the window', () => {
    const tracker = createCursorPoolHealthTracker()
    tracker.observeActive(A, START)
    const settled = START + CURSOR_HEALTH_SETTLE_MS

    // 30 秒内多个标签页同刻断连只计 1 次，不误切
    assert.equal(tracker.recordClientDisconnect(settled), undefined)
    assert.equal(tracker.recordClientDisconnect(settled + 5_000), undefined)
    assert.equal(
      tracker.recordClientDisconnect(settled + CURSOR_HEALTH_CLIENT_DEDUPE_MS - 1),
      undefined
    )

    // 跨过 30 秒去重窗且仍在 2 分钟内发生第 2 次独立断连 → 触发降级
    const verdict = tracker.recordClientDisconnect(settled + CURSOR_HEALTH_CLIENT_DEDUPE_MS)
    assert.deepEqual(verdict, {
      degraded: true,
      node: A,
      reason: 'client-disconnects',
      count: CURSOR_HEALTH_CLIENT_DISCONNECT_THRESHOLD
    })
  })

  it('expires old failures outside the sliding window and triggers on burst dial failures', () => {
    const tracker = createCursorPoolHealthTracker()
    tracker.observeActive(A, START)
    const settled = START + CURSOR_HEALTH_SETTLE_MS

    // 窗口前缘先记 4 次，过完 2 分钟后应自然滑出窗口
    for (let i = 0; i < 4; i += 1) {
      assert.equal(tracker.recordDialFailure(settled + i * 1000), undefined)
    }
    const later = settled + CURSOR_HEALTH_WINDOW_MS + 10_000
    for (let i = 0; i < CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD - 1; i += 1) {
      assert.equal(tracker.recordDialFailure(later + i * 1000), undefined)
    }
    const verdict = tracker.recordDialFailure(later + 10_000)
    assert.deepEqual(verdict, {
      degraded: true,
      node: A,
      reason: 'dial-failures',
      count: CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD
    })
  })

  it('prioritizes non-quarantined pool copies while keeping cooling nodes as earliest-expiry fallback', () => {
    const tracker = createCursorPoolHealthTracker()
    const all = [A, B, C, '非池节点']
    tracker.observeActive(A, START)
    tracker.markSwitched(A, B, START + 100_000)

    assert.equal(tracker.snapshot().activeNode, B)
    assert.equal(tracker.snapshot().sinceMs, START + 100_000)

    // 未隔离的 C 排第一；仍在隔离期的 A 排在后面兜底，且非稳定池副本绝不参与轮换
    assert.deepEqual(tracker.pickReplacements(all, B, START + 200_000), [C, A])
    // 15 分钟隔离到期后 A 恢复到正常池序首位
    assert.deepEqual(
      tracker.pickReplacements(all, B, START + 100_000 + CURSOR_HEALTH_QUARANTINE_MS),
      [A, C]
    )
    // 系统时钟大幅回拨时，未来的隔离时间戳自动失效，不永久锁死节点
    assert.deepEqual(tracker.pickReplacements(all, B, START - 10_000), [A, C])
  })

  it('supports direct quarantine (from pin controller) and orders all-cooling fallbacks by earliest expiry', () => {
    const tracker = createCursorPoolHealthTracker()
    const all = [A, B, C]
    // 19:49 探针确认 A 死亡隔离，20:04 B 劣化切换时直接跳过 A 选中满血的 C
    tracker.quarantine(A, START + 10_000)
    assert.deepEqual(tracker.pickReplacements(all, B, START + 60_000), [C, A])

    // 若随后 B 也劣化被隔离、C 紧接着劣化，A 比 B 更早出事（更早到期），优先尝试 A 兜底永不死锁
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

    // 兄弟占着 B/C、D 空闲且未隔离：即使 B/C 排在 all 前面，也应优先选空闲热备 D，再回退 B/C
    assert.deepEqual(tracker.pickReplacements(all, A, START + 60_000, siblings), [D, B, C])

    // 若 D 也在隔离中而 B 未隔离但被占，仍优先健康的 B/C，最后才用隔离的 D
    tracker.quarantine(D, START + 20_000)
    assert.deepEqual(tracker.pickReplacements(all, A, START + 60_000, siblings), [B, C, D])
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
