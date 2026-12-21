import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DISCONNECT_COOLDOWN_MS,
  DISCONNECT_CROSS_GROUP_WINDOW_MS,
  DISCONNECT_DEDUP_RETENTION_MS,
  DISCONNECT_FUTURE_TOLERANCE_MS,
  DISCONNECT_MAX_AGE_MS,
  DISCONNECT_MAX_RETRY_ATTEMPTS,
  DISCONNECT_RETRY_BACKOFF_MS,
  DISCONNECT_WAVE_WINDOW_MS,
  createCursorClientDisconnectGuard
} from './cursorClientDisconnectGuardCore'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'

const T0 = 1_700_000_000_000

describe('cursorClientDisconnectGuardCore', () => {
  it('fires after 15s wait once >=2 distinct requestIds fail on the same node, preserving firstQualifyAtMs and updating count', () => {
    const guard = createCursorClientDisconnectGuard()
    guard.ingest(
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0, requestId: 'req-1', source: 'agent-host' },
      T0
    )
    assert.deepEqual(guard.flush(T0 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 1000), [])

    guard.ingest(
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0 + 2_000, requestId: 'req-2', source: 'agent-host' },
      T0 + 2_000
    )
    assert.deepEqual(guard.flush(T0 + 2_000 + DISCONNECT_CROSS_GROUP_WINDOW_MS - 1), [])

    // 后续追加第 3 条流断连应抬高 count / latestAtMs，但不能把 firstQualifyAtMs 往后推迟
    guard.ingest(
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0 + 5_000, requestId: 'req-3', source: 'agent-host' },
      T0 + 5_000
    )
    assert.deepEqual(
      guard.flush(T0 + 2_000 + DISCONNECT_CROSS_GROUP_WINDOW_MS),
      [
        {
          group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
          node: '稳定池·韩国KR-HY2',
          count: 3,
          atMs: T0 + 5_000
        }
      ]
    )
  })

  it('deduplicates identical requestId across daemon and molten (preventing single-stream false switch)', () => {
    const guard = createCursorClientDisconnectGuard()
    guard.ingest(
      { group: CURSOR_3_DEDICATED_GROUP_NAME, node: '稳定池·日本JP-HY2', atMs: T0, requestId: '648eb40c-0000', source: 'daemon' },
      T0
    )
    guard.ingest(
      { group: CURSOR_3_DEDICATED_GROUP_NAME, node: '稳定池·日本JP-HY2', atMs: T0 + 500, requestId: '648eb40c-0000', source: 'molten' },
      T0 + 500
    )
    assert.deepEqual(guard.flush(T0 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 1000), [])

    // 超过 5 分钟去重窗后同一 ID 允许再次记录
    const later = T0 + DISCONNECT_DEDUP_RETENTION_MS + 1_000
    guard.ingest(
      { group: CURSOR_3_DEDICATED_GROUP_NAME, node: '稳定池·日本JP-HY2', atMs: later, requestId: '648eb40c-0000', source: 'daemon' },
      later
    )
    guard.ingest(
      { group: CURSOR_3_DEDICATED_GROUP_NAME, node: '稳定池·日本JP-HY2', atMs: later + 500, requestId: 'second-req-id', source: 'molten' },
      later + 500
    )
    assert.equal(guard.flush(later + DISCONNECT_CROSS_GROUP_WINDOW_MS + 1_000).length, 1)
  })

  it('deduplicates missing requestId by group/source/second fallback while counting distinct seconds or sources', () => {
    const guard = createCursorClientDisconnectGuard()
    guard.ingest(
      { group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + 100, source: 'agent-host' },
      T0 + 100
    )
    guard.ingest(
      { group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + 800, source: 'agent-host' },
      T0 + 800
    )
    assert.deepEqual(guard.flush(T0 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 1_000), [])

    guard.ingest(
      { group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + 1_100, source: 'agent-host' },
      T0 + 1_100
    )
    assert.equal(guard.flush(T0 + 1_100 + DISCONNECT_CROSS_GROUP_WINDOW_MS).length, 1)
  })

  it('ignores empty node, stale (>90s) replay events, and far-future (>30s) events', () => {
    const guard = createCursorClientDisconnectGuard()
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '', atMs: T0, requestId: 'empty-1' }, T0)
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '', atMs: T0 + 100, requestId: 'empty-2' }, T0 + 100)
    guard.ingest(
      { group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 - DISCONNECT_MAX_AGE_MS - 1, requestId: 'stale-1' },
      T0
    )
    guard.ingest(
      { group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 - DISCONNECT_MAX_AGE_MS, requestId: 'fresh-1' },
      T0
    )
    guard.ingest(
      { group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + DISCONNECT_FUTURE_TOLERANCE_MS + 1, requestId: 'future-1' },
      T0
    )
    assert.deepEqual(guard.flush(T0 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 5_000), [])
  })

  it('suppresses staggered cross-group waves within ±15s (before, after, and late out-of-order peers) while allowing >=16s apart', () => {
    // 1. 他组晚到 12 秒（复现 12-19 11:26 错峰齐断）→ 整波免切
    const g1 = createCursorClientDisconnectGuard()
    g1.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0, requestId: 'a1' }, T0)
    g1.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0 + 1_000, requestId: 'a2' }, T0 + 1_000)
    g1.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·美国 02', atMs: T0 + 13_000, requestId: 'b1' }, T0 + 13_000)
    assert.deepEqual(g1.flush(T0 + 20_000), [])

    // 2. 他组先到 12 秒 → 后到单组波次也被拦截
    const g2 = createCursorClientDisconnectGuard()
    g2.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·美国 02', atMs: T0, requestId: 'b2' }, T0)
    g2.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0 + 12_000, requestId: 'a3' }, T0 + 12_000)
    g2.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0 + 13_000, requestId: 'a4' }, T0 + 13_000)
    assert.deepEqual(g2.flush(T0 + 35_000), [])

    // 3. 乱序晚入账的他组事件落在 firstAtMs 前 10s（但距 firstQualifyAtMs >15s）仍能撤销波次
    const g3 = createCursorClientDisconnectGuard()
    g3.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0 + 10_000, requestId: 'c1' }, T0 + 10_000)
    g3.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0 + 30_000, requestId: 'c2' }, T0 + 30_000)
    g3.ingest({ group: CURSOR_3_DEDICATED_GROUP_NAME, node: '稳定池·日本JP-HY2', atMs: T0, requestId: 'd1' }, T0 + 35_000)
    assert.deepEqual(g3.flush(T0 + 50_000), [])

    // 4. 相隔 16 秒且超过窗界（>15s）不互拦
    const g4 = createCursorClientDisconnectGuard()
    g4.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0, requestId: 'e1' }, T0)
    g4.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node: '稳定池·韩国KR-HY2', atMs: T0 + 1_000, requestId: 'e2' }, T0 + 1_000)
    g4.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·美国 02', atMs: T0 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 2_000, requestId: 'f1' }, T0 + 17_000)
    assert.equal(g4.flush(T0 + 20_000).length, 1)
  })

  it('sorts out-of-order same-node burst events, enforces 60s cooldown, handles node switches, clearGroup, reset, and clock rollback', () => {
    const guard = createCursorClientDisconnectGuard()

    // 1. 乱序同节点断流 + 切成功才锁 60s 冷却
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + 4_000, requestId: 'o2' }, T0 + 4_000)
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0, requestId: 'o1' }, T0 + 4_500)
    const firedAt = T0 + 4_500 + DISCONNECT_CROSS_GROUP_WINDOW_MS
    const first = guard.flush(firedAt)
    assert.deepEqual(first, [
      { group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', count: 2, atMs: T0 + 4_000 }
    ])
    guard.completeWave(first[0], true, firedAt)

    // 冷却期内再攒 2 条被抑制
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: firedAt + 5_000, requestId: 'cd1' }, firedAt + 5_000)
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: firedAt + 6_000, requestId: 'cd2' }, firedAt + 6_000)
    assert.deepEqual(guard.flush(firedAt + DISCONNECT_COOLDOWN_MS - 1), [])

    // 冷却期后重新触发
    const afterCooldown = firedAt + DISCONNECT_COOLDOWN_MS + 1_000
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: afterCooldown, requestId: 'ac1' }, afterCooldown)
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: afterCooldown + 500, requestId: 'ac2' }, afterCooldown + 500)
    assert.equal(guard.flush(afterCooldown + 500 + DISCONNECT_CROSS_GROUP_WINDOW_MS).length, 1)

    // 2. clearGroup 只清目标组，不影响兄弟组；reset 彻底清空
    const g2 = createCursorClientDisconnectGuard()
    g2.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0, requestId: 'x1' }, T0)
    g2.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + 500, requestId: 'x2' }, T0 + 500)
    g2.clearGroup(CURSOR_DEDICATED_GROUP_NAME)
    assert.deepEqual(g2.flush(T0 + 20_000), [])

    // 3. 节点切换且旧节点在 ±15s 内有记录 → 同组异节点视作跨节点波动不混算
    const g3 = createCursorClientDisconnectGuard()
    g3.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·旧节点', atMs: T0, requestId: 'n1' }, T0)
    g3.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·新节点', atMs: T0 + DISCONNECT_WAVE_WINDOW_MS + 1_000, requestId: 'n2' }, T0 + 31_000)
    assert.deepEqual(g3.flush(T0 + 60_000), [])

    // 4. 时钟回拨自动清理超前待决波次
    const g4 = createCursorClientDisconnectGuard()
    g4.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0, requestId: 'rb1' }, T0)
    g4.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + 1_000, requestId: 'rb2' }, T0 + 1_000)
    assert.deepEqual(g4.flush(T0 - DISCONNECT_FUTURE_TOLERANCE_MS - 1_000), [])
    assert.deepEqual(g4.flush(T0 + 25_000), [])

    g4.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0, requestId: 'rs1' }, T0)
    g4.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + 500, requestId: 'rs2' }, T0 + 500)
    g4.reset()
    assert.deepEqual(g4.flush(T0 + 25_000), [])
  })

  it('backs off 10s (up to 3 attempts) when switch returns false, ignores stale completeWave, and reports exact nextFlushDelayMs', () => {
    const guard = createCursorClientDisconnectGuard()
    assert.equal(guard.nextFlushDelayMs(T0), undefined)

    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0, requestId: 'r1' }, T0)
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: T0 + 1_000, requestId: 'r2' }, T0 + 1_000)
    assert.equal(guard.nextFlushDelayMs(T0 + 6_000), DISCONNECT_CROSS_GROUP_WINDOW_MS - 5_000)

    const readyAt = T0 + 1_000 + DISCONNECT_CROSS_GROUP_WINDOW_MS
    let now = readyAt
    for (let attempt = 1; attempt <= DISCONNECT_MAX_RETRY_ATTEMPTS; attempt += 1) {
      const verdicts = guard.flush(now)
      assert.equal(verdicts.length, 1, `attempt ${attempt}`)
      // 在途期间不重复发射也不排唤醒
      assert.deepEqual(guard.flush(now + 100), [])
      assert.equal(guard.nextFlushDelayMs(now + 100), undefined)
      guard.completeWave(verdicts[0], false, now)
      if (attempt < DISCONNECT_MAX_RETRY_ATTEMPTS) {
        assert.equal(guard.nextFlushDelayMs(now + 1_000), DISCONNECT_RETRY_BACKOFF_MS - 1_000)
        assert.deepEqual(guard.flush(now + DISCONNECT_RETRY_BACKOFF_MS - 1), [])
        now += DISCONNECT_RETRY_BACKOFF_MS
      }
    }
    // 达重试上限后静默清理，避免全池断网反复空转
    assert.equal(guard.nextFlushDelayMs(now + DISCONNECT_RETRY_BACKOFF_MS), undefined)
    assert.deepEqual(guard.flush(now + DISCONNECT_RETRY_BACKOFF_MS), [])

    // clearGroup 后的过期 completeWave 不能误写冷却
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: now + 20_000, requestId: 's1' }, now + 20_000)
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: now + 20_500, requestId: 's2' }, now + 20_500)
    const stale = guard.flush(now + 20_500 + DISCONNECT_CROSS_GROUP_WINDOW_MS)
    assert.equal(stale.length, 1)
    guard.clearGroup(CURSOR_DEDICATED_GROUP_NAME)
    guard.completeWave(stale[0], true, now + 40_000)
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: now + 41_000, requestId: 's3' }, now + 41_000)
    guard.ingest({ group: CURSOR_DEDICATED_GROUP_NAME, node: '稳定池·日本 02', atMs: now + 41_500, requestId: 's4' }, now + 41_500)
    assert.equal(guard.flush(now + 41_500 + DISCONNECT_CROSS_GROUP_WINDOW_MS).length, 1)
  })
})
