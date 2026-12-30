import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BAD_LOSS_THRESHOLD_24H,
  BAD_LOSS_THRESHOLD_72H,
  BAD_OUTAGE_THRESHOLD_24H,
  BAD_OUTAGE_THRESHOLD_72H,
  BAD_RECENT_DAYS,
  CONNECTION_BIRTH_SWITCH_MARGIN_MS,
  CORRELATED_DISCONNECT_WINDOW_MS,
  DIAL_BURST_CAP_PER_WINDOW,
  DISCONNECT_DIAG_EXONERATE_WINDOW_MS,
  emptyEvidenceLedger,
  EVICTION_CORROBORATION_WINDOW_MS,
  EVICTION_FAILURE_WEIGHT,
  EVICTION_RETENTION_MS,
  GOOD_MAX_FAILURE_RATE,
  hasActiveBurstBan,
  isHealthyReplacementEvidence,
  isOutageDegradedEvidence,
  isSolidEvidence,
  LOCAL_NETWORK_GRACE_MS,
  LOSS_WINDOW_24H_MS,
  MIN_EVICTION_EVENTS_FOR_BAD,
  openEventWindow,
  parseEvidenceLedger,
  POST_SWITCH_SETTLE_GRACE_MS,
  PROVEN_EVICTION_COOLDOWN_DAYS,
  pruneEvidenceLedger,
  rankByEvidence,
  recordCursorLogEvent,
  recordOutageEpisode,
  SAME_NODE_REPIN_FALSE_EVICTION_MS,
  scoreNodeEvidence,
  SINGLE_FAILURE_BUCKET2_MAX_RATE,
  SOLID_MAX_LOSSES_72H,
  type EventWindow,
  type EvidenceLedger,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
import { parseCursorAppLogLine, type CursorLogEvent } from './cursorNodeEvidenceParse'
import {
  getGroupLastSwitchAtMs,
  isImmediatePreviousRouteLeaf,
  MAX_ROUTE_HISTORY_PER_GROUP,
  pruneRouteHistory,
  recordRouteHistoryTransition,
  resolveRouteAtBirth
} from './cursorNodeEvidenceRoute'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { poolNodeNameOf } from './cursorStablePoolCore'

const GROUP: string = CURSOR_DEDICATED_GROUP_NAME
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
const pin = (atMs: number, node: string): CursorLogEvent => ({
  kind: 'pool-pin',
  atMs,
  node
})
const eviction = (atMs: number, node: string, nextNode?: string): CursorLogEvent => ({
  kind: 'pool-eviction',
  atMs,
  node,
  ...(nextNode ? { nextNode } : {})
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
  failed: number,
  evictions = 0
): EvidenceLedger {
  const day = new Date(atMs).toISOString().slice(0, 10)
  ;(ledger.days[day] ??= {})[node] = [routed, failed, evictions]
  return ledger
}

describe('recordCursorLogEvent', () => {
  it('counts every successful route against its node and day', () => {
    const ledger = ledgerOf(route(NOON, 'A'), route(NOON + 1000, 'A'), route(NOON + DAY, 'B'))

    assert.deepEqual(ledger.days['2026-12-14'], { A: [2, 0, 0] })
    assert.deepEqual(ledger.days['2026-12-15'], { B: [1, 0, 0] })
  })

  it('records pool copies under the subscription name of the node', () => {
    const ledger = ledgerOf(route(NOON, poolNodeNameOf('日本 02')))

    assert.deepEqual(Object.keys(ledger.days['2026-12-14']), ['日本 02'])
  })

  it('blames a failure on the node that last carried the group', () => {
    const ledger = ledgerOf(route(NOON, 'A'), route(NOON + 1000, 'B'), failure(NOON + 2000))

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0, 0], B: [1, 1, 0] })
  })

  it('does not blame a node for failures long after its last route', () => {
    const ledger = ledgerOf(route(NOON, 'A'), failure(NOON + 121_000))

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0, 0] })
  })

  it('does not blame anyone when the group has no route yet or the log is out of order', () => {
    const early = ledgerOf(failure(NOON))
    assert.deepEqual(early.days, {})

    const reordered = ledgerOf(route(NOON, 'A'), failure(NOON - 1000))
    assert.deepEqual(reordered.days['2026-12-14'], { A: [1, 0, 0] })
  })

  it('keeps groups apart', () => {
    const ledger = ledgerOf(
      route(NOON, 'A', GROUP),
      route(NOON, 'Z', '🤖 OpenAI'),
      failure(NOON + 1000, 'c1', '🤖 OpenAI')
    )

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0, 0], Z: [1, 1, 0] })
  })

  it('collapses concurrent retries and sibling connections within one 30s window into a single incident, then counts again in a later window', () => {
    const ledger = ledgerOf(
      route(NOON, 'A'),
      failure(NOON + 1000),
      failure(NOON + 1100),
      failure(NOON + 1200),
      failure(NOON + 1000, 'other'),
      route(NOON + 40_000, 'A'),
      failure(NOON + 41_000)
    )

    assert.deepEqual(ledger.days['2026-12-14'], { A: [2, 2, 0] })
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

    assert.deepEqual(ledger.days['2026-12-14'], { A: [2, 2, 0] })
  })

  it('attributes Cursor client-disconnect events to the active Cursor exit, dedupes concurrent tabs within 30s, and respects startup grace', () => {
    const disconnect = (atMs: number): CursorLogEvent => ({ kind: 'client-disconnect', atMs })
    const ledger = ledgerOf(
      route(NOON, '🇹🇼 台湾 02', GROUP),
      // 3 个标签页在同一秒因同一次 HY2 卡死同时 socket_reset → 只记 1 次失败
      disconnect(NOON + 5_000),
      disconnect(NOON + 6_000),
      disconnect(NOON + 10_000),
      // 30 秒后再次断连 → 记第 2 次
      disconnect(NOON + 40_000),
      // 启动后 60 秒宽限窗内的客户端断连豁免不记账
      { kind: 'startup', atMs: NOON + 80_000 },
      route(NOON + 81_000, '🇹🇼 台湾 02', GROUP),
      disconnect(NOON + 90_000)
    )

    assert.deepEqual(ledger.days['2026-12-14'], { '🇹🇼 台湾 02': [2, 2, 0] })
  })

  it('prefers active Cursor dedicated group over background 🤖 OpenAI cursor.com polls, and isolates per-client groups', () => {
    const disconnect = (atMs: number, group?: string): CursorLogEvent => ({
      kind: 'client-disconnect',
      atMs,
      ...(group ? { group } : {})
    })
    const activeDedicated = ledgerOf(
      route(NOON, '日本JP-HY2', GROUP),
      route(NOON + 1_000, '新加坡SG-HY2', CURSOR_LATEST_DEDICATED_GROUP_NAME),
      route(NOON + 2_000, 'JMS-s3', CURSOR_3_DEDICATED_GROUP_NAME),
      // 外围进程/浏览器经 🤖 OpenAI 访问 cursor.com 时间略晚，但专组仍在 120s 活跃窗内 → 必须归属专组
      route(NOON + 5_000, '🇹🇼 台湾 02', '🤖 OpenAI'),
      disconnect(NOON + 6_000, GROUP),
      disconnect(NOON + 6_500, CURSOR_3_DEDICATED_GROUP_NAME)
    )
    assert.deepEqual(activeDedicated.days['2026-12-14'], {
      '日本JP-HY2': [1, 1, 0],
      '新加坡SG-HY2': [1, 0, 0],
      'JMS-s3': [1, 1, 0],
      '🇹🇼 台湾 02': [1, 0, 0]
    })

    // 关闭专组（专组超 120s 无路由）时，未带组名的断连回退至活跃的 🤖 OpenAI
    const fallbackOnly = ledgerOf(
      route(NOON, '日本JP-HY2', GROUP),
      route(NOON + 180_000, '🇹🇼 台湾 02', '🤖 OpenAI'),
      disconnect(NOON + 181_000)
    )
    assert.deepEqual(fallbackOnly.days['2026-12-14'], {
      '日本JP-HY2': [1, 0, 0],
      '🇹🇼 台湾 02': [1, 1, 0]
    })

    // 带显式组名的长流断连（本组超 120s 无新 TCP 建连，但有在位钉住节点）必须归属本组节点，绝不跨组冤枉兄弟组
    const longStreamIsolated = ledgerOf(
      route(NOON, poolNodeNameOf('JMS-s3'), CURSOR_3_DEDICATED_GROUP_NAME),
      route(NOON + 15 * 60_000, poolNodeNameOf('🇯🇵 日本 02'), GROUP),
      disconnect(NOON + 15 * 60_000 + 5_000, CURSOR_3_DEDICATED_GROUP_NAME)
    )
    assert.deepEqual(longStreamIsolated.days['2026-12-14'], {
      'JMS-s3': [1, 1, 0],
      '🇯🇵 日本 02': [1, 0, 0]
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

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0, 0], edge: [1, 0, 0] })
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
    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0, 0], B: [3, 1, 0] })
  })

  it('keeps one floor for the whole pass, so lines sharing a millisecond are all booked', () => {
    const ledger = ledgerOf(route(NOON, 'A'))
    const pass = openEventWindow(ledger, NOON + 60_000)

    recordCursorLogEvent(ledger, route(NOON + 5, 'B'), pass)
    recordCursorLogEvent(ledger, route(NOON + 5, 'B'), pass)
    recordCursorLogEvent(ledger, route(NOON + 5, 'B'), pass)

    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0, 0], B: [3, 0, 0] })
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
    assert.deepEqual(ledger.days['2026-12-14'], { JP02: [1, DIAL_BURST_CAP_PER_WINDOW * 2, 0] })
  })

  it('dedupes pool-eviction events within 5 minutes, tracks real pin uptime, separates corroborated vs probe-only evictions, and exempts startup grace', () => {
    const ledger = ledgerOf(
      startup(NOON),
      pin(NOON + 5_000, 'US02'),
      eviction(NOON + 10_000, 'RestartVictim'),
      // 距离 pin(NOON+5s) 仅 2 分钟（< 45 分钟）且为 degraded 真实故障 → 实损短命死亡 (shortLived=1)
      { kind: 'pool-eviction', atMs: NOON + 125_000, node: 'US02', degraded: true },
      // 1 秒后的 (left US02) 去重不重复记强换，同时把下一任 JP01 设为 activePoolPin
      eviction(NOON + 126_000, 'US02', 'JP01'),
      // JP01 存活 60 分钟（>= 45 分钟）且无真实业务故障 → 纯探针无损强换：零扣分、不入 poolEvictions
      eviction(NOON + 126_000 + 60 * 60_000, 'JP01', 'US02'),
      // 无前序 pin（被 startup 清空）时的真实 degraded 强换不误判短命 (shortLived=0)
      startup(NOON + 3 * 60 * 60_000),
      {
        kind: 'pool-eviction',
        atMs: NOON + 3 * 60 * 60_000 + 120_000,
        node: 'US02',
        degraded: true
      }
    )

    assert.equal(ledger.poolEvictions['RestartVictim'], undefined)
    assert.deepEqual(ledger.poolEvictions['US02'], [
      NOON + 125_000,
      NOON + 3 * 60 * 60_000 + 120_000
    ])
    assert.equal(ledger.poolEvictions['JP01'], undefined)
    assert.deepEqual(ledger.days['2026-12-14'], { US02: [0, 0, 2] })
  })

  it('bootstraps activePoolPin from first pool route after restart without overwriting an already-pinned node during failover', () => {
    const t0 = NOON
    const ledger = ledgerOf(
      startup(t0),
      // cache.db 恢复了 稳定池·JP02（无 pinned 日志），首条稳定池路由立即建立起算点
      route(t0 + 2_000, poolNodeNameOf('JP02')),
      // 10 分钟后死亡，但此前 5 秒 fallback 已把过渡路由切给 TW02 —— 过渡路由不得覆盖 JP02 起算点
      route(t0 + 10 * 60_000 - 5_000, poolNodeNameOf('TW02')),
      eviction(t0 + 10 * 60_000, 'JP02'),
      eviction(t0 + 10 * 60_000 + 1_000, 'JP02', 'TW02')
    )

    // 纯探针无真实故障佐证不落 poolEvictions、不扣分，仅保留 60s 后验观察窗
    assert.equal(ledger.poolEvictions['JP02'], undefined)
    assert.deepEqual(ledger.pendingProbeEvictions[GROUP], {
      node: 'JP02',
      atMs: t0 + 10 * 60_000
    })
    assert.deepEqual(ledger.days['2026-12-14'], { JP02: [1, 0, 0], TW02: [1, 0, 0] })
    assert.deepEqual(ledger.activePoolPins['🎯 Cursor 主专用'], {
      node: 'TW02',
      atMs: t0 + 10 * 60_000 + 1_000
    })
    // 若 60 秒内收到真实断连，立刻升格为真实故障强切
    recordCursorLogEvent(
      ledger,
      { kind: 'client-disconnect', atMs: t0 + 10 * 60_000 + 5_000, group: GROUP },
      ANYTIME
    )
    assert.deepEqual(ledger.poolEvictions['JP02'], [t0 + 10 * 60_000])
    assert.deepEqual(ledger.days['2026-12-14']['JP02'], [1, 0, 1])
  })

  it('exempts dial failures, client disconnects, and evictions during LOCAL_NETWORK_GRACE_MS (30s) after IPv4 local-network-down', () => {
    const t0 = NOON
    const ledger = ledgerOf(
      pin(t0 - 10 * 60_000, 'JP02'),
      route(t0 - 1_000, poolNodeNameOf('JP02')),
      { kind: 'local-network-down', atMs: t0 },
      // 4s 后网卡半恢复期滞后 i/o timeout 与 12s 后 DarkWake confirmed dead 均必须免责，但仍更新 activePoolPins 到下一任
      failure(t0 + 4_000, '198.18.0.1:50001>api2.cursor.sh'),
      { kind: 'client-disconnect', atMs: t0 + 8_000, group: GROUP },
      {
        kind: 'pool-eviction',
        atMs: t0 + 12_000,
        group: GROUP,
        node: 'JP02',
        nextNode: 'KR01',
        confirmedDead: true
      },
      // 过 30s 宽限后，真正的拨号失败恢复正常记账
      route(t0 + LOCAL_NETWORK_GRACE_MS + 1_000, poolNodeNameOf('KR01')),
      failure(t0 + LOCAL_NETWORK_GRACE_MS + 2_000, '198.18.0.1:50002>api2.cursor.sh')
    )

    assert.deepEqual(ledger.days['2026-12-14'], {
      JP02: [1, 0, 0],
      KR01: [1, 1, 0]
    })
    assert.equal(ledger.poolEvictions['JP02'], undefined)
    assert.equal(ledger.clientDisconnects['JP02'], undefined)
    assert.deepEqual(ledger.activePoolPins[GROUP], { node: 'KR01', atMs: t0 + 12_000 })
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
    assert.deepEqual(ledger.days['2026-12-14'], { A: [1, 0, 0] })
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

  it('unifies real-loss bad verdict at 24h >= 2 or 72h >= 3 regardless of uptime, spares single incidents and 60h-spaced veterans, and keeps probe-only switches clean', () => {
    assert.equal(BAD_LOSS_THRESHOLD_24H, 2)
    assert.equal(BAD_LOSS_THRESHOLD_72H, 3)

    // 1) 滚动 24h 内 2 次真实故障强切（哪怕老本 25k 路由、不区分在位时长）→ 一律判 bad
    const twoIn24h = withTally(emptyEvidenceLedger(), NOON, 'JP01', 25_000, 0)
    recordCursorLogEvent(twoIn24h, pin(NOON - 10 * 60 * 60_000, 'JP01'), ANYTIME)
    recordCursorLogEvent(
      twoIn24h,
      {
        kind: 'pool-eviction',
        atMs: NOON - 6 * 60 * 60_000,
        node: 'JP01',
        nextNode: 'Backup',
        degraded: true
      },
      ANYTIME
    )
    recordCursorLogEvent(twoIn24h, pin(NOON - 3 * 60 * 60_000, 'JP01'), ANYTIME)
    recordCursorLogEvent(
      twoIn24h,
      {
        kind: 'pool-eviction',
        atMs: NOON - 15 * 60_000,
        node: 'JP01',
        nextNode: 'Backup',
        degraded: true
      },
      ANYTIME
    )
    const twoIn24hEv = scoreNodeEvidence(twoIn24h, NOON).get('JP01')
    assert.equal(twoIn24hEv?.tier, 'bad')
    assert.equal(twoIn24hEv?.evictions24h, 2)

    // 2) 跨 UTC 零点 24h 内 2 次真实故障强切同样判 bad
    const crossMidnightNow = Date.parse('2026-12-15T01:00:00Z')
    const cross = withTally(emptyEvidenceLedger(), crossMidnightNow, 'Cross', 3000, 0)
    recordCursorLogEvent(
      cross,
      {
        kind: 'pool-eviction',
        atMs: Date.parse('2026-12-14T23:55:00Z'),
        node: 'Cross',
        degraded: true
      },
      ANYTIME
    )
    recordCursorLogEvent(
      cross,
      {
        kind: 'pool-eviction',
        atMs: Date.parse('2026-12-15T00:10:00Z'),
        node: 'Cross',
        degraded: true
      },
      ANYTIME
    )
    assert.equal(scoreNodeEvidence(cross, crossMidnightNow).get('Cross')?.tier, 'bad')

    // 3) 高里程长跑劳模（25k 路由）：72h 内仅 2 次且间隔 60 小时（24h 仅 1 次）→ 不误杀为 bad，但退出准稳健档（SOLID_MAX_LOSSES_72H = 1）
    const spacedVeteran = withTally(emptyEvidenceLedger(), NOON, 'JP-HY2', 25_000, 2)
    spacedVeteran.poolEvictions['JP-HY2'] = [NOON - 62 * 60 * 60_000, NOON - 2 * 60 * 60_000]
    const veteranEv = scoreNodeEvidence(spacedVeteran, NOON).get('JP-HY2')
    assert.equal(veteranEv?.tier, 'unknown')
    assert.equal(veteranEv?.evictions24h, 1)
    assert.equal(veteranEv?.evictions72h, 2)
    assert.ok((veteranEv?.upperBound ?? 1) <= 0.005, `upperBound=${veteranEv?.upperBound}`)
    assert.equal(isSolidEvidence(veteranEv), false)

    // 3b) 高里程老节点 72h 累计 3 次真实损失（哪怕每次相隔 25 小时、24h 仅 1 次、ub 极低）→ 一律判 bad，无短连接分母豁免
    const chronic72h = withTally(emptyEvidenceLedger(), NOON, 'JP-CHRONIC', 25_000, 0, 3)
    chronic72h.poolEvictions['JP-CHRONIC'] = [
      NOON - 55 * 60 * 60_000,
      NOON - 28 * 60 * 60_000,
      NOON - 2 * 60 * 60_000
    ]
    const chronicEv = scoreNodeEvidence(chronic72h, NOON).get('JP-CHRONIC')
    assert.equal(chronicEv?.tier, 'bad')
    assert.equal(chronicEv?.evictions24h, 1)
    assert.equal(chronicEv?.evictions72h, 3)
    assert.equal(
      scoreNodeEvidence(chronic72h, NOON + BAD_RECENT_DAYS * DAY + 1000).get('JP-CHRONIC')?.tier,
      'unknown',
      '72h circuit breaker expires after 72h without new losses'
    )

    // 3c) 高流量老劳模（日本 02 模型）：72h 内 5 次无真实损失的纯探针强换不污染 evictions72h、不踢出 proven/solid
    const probeJitterVeteran = withTally(emptyEvidenceLedger(), NOON, 'JP-02-CLEAN', 30_000, 3)
    for (let i = 0; i < 5; i += 1) {
      const start = NOON - (60 - i * 10) * 60 * 60_000
      recordCursorLogEvent(probeJitterVeteran, pin(start, 'JP-02-CLEAN'), ANYTIME)
      recordCursorLogEvent(
        probeJitterVeteran,
        {
          kind: 'pool-eviction',
          atMs: start + 15 * 60_000,
          node: 'JP-02-CLEAN',
          confirmedDead: true
        },
        ANYTIME
      )
    }
    const probeVetEv = scoreNodeEvidence(probeJitterVeteran, NOON).get('JP-02-CLEAN')
    assert.equal(probeVetEv?.tier, 'proven')
    assert.equal(probeVetEv?.evictions72h, 0)
    assert.equal(probeVetEv?.evictions24h, 0)
    assert.ok((probeVetEv?.upperBound ?? 1) <= 0.002)

    // 4) 薄样本仅发生 1 次真实强切（含同次事故 1 次拨号失败）：不因单次偶发事故被一击禁赛为 bad，保留 unknown
    const novice = withTally(emptyEvidenceLedger(), NOON, 'JP-I1', 371, 1)
    recordCursorLogEvent(novice, pin(NOON - 20 * 60_000, 'JP-I1'), ANYTIME)
    recordCursorLogEvent(
      novice,
      { kind: 'pool-eviction', atMs: NOON - 10 * 60_000, node: 'JP-I1', degraded: true },
      ANYTIME
    )
    const noviceEv = scoreNodeEvidence(novice, NOON).get('JP-I1')
    assert.equal(noviceEv?.tier, 'unknown')
    assert.equal(noviceEv?.evictions24h, 1)

    // 4a) 高流量低上界老节点 72h 仅 1 次真实强切（ub <= 0.5%）：单次偶发仍留准稳健档（不误杀，但撤出金牌 7 天）
    const singleLossVet = withTally(emptyEvidenceLedger(), NOON, 'JP-SINGLE', 10_000, 1)
    recordCursorLogEvent(
      singleLossVet,
      { kind: 'pool-eviction', atMs: NOON - 10 * 60_000, node: 'JP-SINGLE', degraded: true },
      ANYTIME
    )
    const singleLossEv = scoreNodeEvidence(singleLossVet, NOON).get('JP-SINGLE')
    assert.equal(singleLossEv?.tier, 'unknown')
    assert.equal(singleLossEv?.evictions72h, 1)
    assert.equal(isSolidEvidence(singleLossEv), true)
    assert.equal(isHealthyReplacementEvidence(singleLossEv), true)

    // 5) 超过 24 小时后 2 次损失的节点解除 24h bad；72 小时后归零 evictions72h 回准稳健档（Bucket 1），但 7 天冷却期内暂不授予 proven 防池外闲置 3 天插队；满 7 天无新强换恢复 proven
    assert.equal(
      scoreNodeEvidence(twoIn24h, NOON + LOSS_WINDOW_24H_MS + 1000).get('JP01')?.tier,
      'unknown'
    )
    const after72h = scoreNodeEvidence(twoIn24h, NOON + BAD_RECENT_DAYS * DAY + 1000).get('JP01')
    assert.equal(after72h?.tier, 'unknown')
    assert.equal(after72h?.evictions72h, 0)
    assert.equal(isSolidEvidence(after72h), true)
    assert.equal(
      scoreNodeEvidence(twoIn24h, NOON + PROVEN_EVICTION_COOLDOWN_DAYS * DAY + 1000).get('JP01')
        ?.tier,
      'proven'
    )
    // 复现防插队：高流量老节点强换后在池外干躺 72h，即使 ub 更低（0.13% < 0.17%）也不得抢在零强换 proven 节点前面
    const vsClean = withTally(emptyEvidenceLedger(), NOON, 'CleanGold', 5000, 1, 0)
    withTally(vsClean, NOON, 'IdleEvicted', 44_000, 0, 4)
    const scoresAt72h = scoreNodeEvidence(vsClean, NOON + BAD_RECENT_DAYS * DAY + 1000)
    assert.equal(scoresAt72h.get('CleanGold')?.tier, 'proven')
    assert.equal(scoresAt72h.get('IdleEvicted')?.tier, 'unknown')
    assert.ok(
      (scoresAt72h.get('IdleEvicted')?.upperBound ?? 1) <
        (scoresAt72h.get('CleanGold')?.upperBound ?? 0)
    )
    assert.deepEqual(rankByEvidence(['IdleEvicted', 'CleanGold'], scoresAt72h), [
      'CleanGold',
      'IdleEvicted'
    ])
    const probeOnlyShort = withTally(emptyEvidenceLedger(), NOON, 'JP-PROBE-SHORT', 25_000, 0)
    recordCursorLogEvent(probeOnlyShort, pin(NOON - 50 * 60_000, 'JP-PROBE-SHORT'), ANYTIME)
    recordCursorLogEvent(
      probeOnlyShort,
      eviction(NOON - 35 * 60_000, 'JP-PROBE-SHORT', 'Backup'),
      ANYTIME
    )
    recordCursorLogEvent(probeOnlyShort, pin(NOON - 25 * 60_000, 'JP-PROBE-SHORT'), ANYTIME)
    recordCursorLogEvent(
      probeOnlyShort,
      eviction(NOON - 15 * 60_000, 'JP-PROBE-SHORT', 'Backup'),
      ANYTIME
    )
    const probeOnlyEv = scoreNodeEvidence(probeOnlyShort, NOON).get('JP-PROBE-SHORT')
    assert.equal(probeOnlyEv?.tier, 'proven')
    assert.equal(probeOnlyEv?.evictions24h, 0)
  })

  it('keeps exact-threshold bad verdicts intact past UTC 12:01 half-life decay until BAD_RECENT_DAYS expires', () => {
    const ledger = emptyEvidenceLedger()
    withTally(ledger, NOON, 'TwoEvict', 300, 0, 2)
    withTally(ledger, NOON, 'ThreeDial', 25, 3, 0)

    for (const offsetMs of [60_000, DAY, BAD_RECENT_DAYS * DAY]) {
      const scored = scoreNodeEvidence(ledger, NOON + offsetMs)
      assert.equal(scored.get('TwoEvict')?.tier, 'bad', `TwoEvict at +${offsetMs}ms`)
      assert.equal(scored.get('TwoEvict')?.failureEvents, 2)
      assert.equal(scored.get('ThreeDial')?.tier, 'bad', `ThreeDial at +${offsetMs}ms`)
      assert.equal(scored.get('ThreeDial')?.failureEvents, 3)
    }

    const day4 = scoreNodeEvidence(ledger, NOON + (BAD_RECENT_DAYS + 1) * DAY)
    assert.equal(day4.get('TwoEvict')?.tier, 'unknown')
    assert.equal(day4.get('ThreeDial')?.tier, 'unknown')
  })
})

describe('rankByEvidence', () => {
  const evidence = new Map<string, NodeEvidence>([
    ['proven-best', { tier: 'proven', failureRate: 0.0001, upperBound: 0.0004, attempts: 30_000 }],
    ['proven-good', { tier: 'proven', failureRate: 0.0005, upperBound: 0.0016, attempts: 9000 }],
    [
      'solid-large',
      {
        tier: 'unknown',
        failureRate: 0.0019,
        upperBound: 0.0025,
        attempts: 26_000,
        evictions72h: 1
      }
    ],
    [
      'solid-clean',
      { tier: 'unknown', failureRate: 0, upperBound: 0.0042, attempts: 900, evictions72h: 0 }
    ],
    [
      'veteran-two-losses-72h',
      {
        tier: 'unknown',
        failureRate: 0.0027,
        upperBound: 0.0035,
        attempts: 20_000,
        evictions72h: 2
      }
    ],
    ['thin-clean', { tier: 'unknown', failureRate: 0, upperBound: 0.045, attempts: 80 }],
    [
      'thin-one-blip',
      {
        tier: 'unknown',
        failureRate: 1 / 301,
        upperBound: 0.0186,
        attempts: 301,
        failureEvents: 1,
        evictions72h: 0
      }
    ],
    [
      'thin-one-evict-low-rate',
      {
        tier: 'unknown',
        failureRate: 11 / 2735,
        upperBound: 0.0072,
        attempts: 2735,
        failureEvents: 2,
        evictions72h: 1
      }
    ],
    [
      'noisy-one-evict-many-dials',
      {
        tier: 'unknown',
        failureRate: 15 / 2015,
        upperBound: 0.0122,
        attempts: 2015,
        failureEvents: 6,
        evictions72h: 1
      }
    ],
    [
      'thin-one-evict-high-rate',
      {
        tier: 'unknown',
        failureRate: 10 / 381,
        upperBound: 0.0476,
        attempts: 381,
        failureEvents: 1,
        evictions72h: 1
      }
    ],
    ['tiny-clean', { tier: 'unknown', failureRate: 0, upperBound: 0.65, attempts: 2 }],
    ['noisy-low', { tier: 'unknown', failureRate: 0.006, upperBound: 0.011, attempts: 2500 }],
    ['noisy-high', { tier: 'unknown', failureRate: 0.08, upperBound: 0.25, attempts: 25 }],
    ['awful', { tier: 'bad', failureRate: 0.02, upperBound: 0.03, attempts: 9000 }]
  ])

  it('orders proven → solid → untested/thin-clean/single-blip/single-evict (input order) → noisy/2-loss-72h and drops bad', () => {
    assert.deepEqual(
      rankByEvidence(
        [
          'new1',
          'awful',
          'noisy-high',
          'thin-clean',
          'thin-one-blip',
          'thin-one-evict-low-rate',
          'noisy-one-evict-many-dials',
          'thin-one-evict-high-rate',
          'proven-good',
          'tiny-clean',
          'noisy-low',
          'solid-large',
          'veteran-two-losses-72h',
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
        'thin-one-blip',
        'thin-one-evict-low-rate',
        'tiny-clean',
        'new2',
        'veteran-two-losses-72h',
        'noisy-low',
        'noisy-one-evict-many-dials',
        'thin-one-evict-high-rate',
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
    assert.equal(CORRELATED_DISCONNECT_WINDOW_MS, 60_000)
    assert.equal(DISCONNECT_DIAG_EXONERATE_WINDOW_MS, 90_000)
    assert.equal(EVICTION_CORROBORATION_WINDOW_MS, 60_000)
    assert.equal(EVICTION_RETENTION_MS, 3 * DAY)
    assert.equal(GOOD_MAX_FAILURE_RATE, 0.005)
    assert.equal(SOLID_MAX_LOSSES_72H, 1)
    assert.equal(isOutageDegradedEvidence(undefined), false)
    assert.equal(EVICTION_FAILURE_WEIGHT, 10)
    assert.equal(MIN_EVICTION_EVENTS_FOR_BAD, 2)
    assert.equal(POST_SWITCH_SETTLE_GRACE_MS, 60_000)
    assert.equal(SAME_NODE_REPIN_FALSE_EVICTION_MS, 30_000)
    assert.equal(SINGLE_FAILURE_BUCKET2_MAX_RATE, 0.02)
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
      { ...valid, version: 7 },
      { ...valid, version: 8 },
      { ...valid, version: 9 },
      { ...valid, version: 10 },
      { ...valid, version: 11 },
      { ...valid, version: 12 },
      { ...valid, version: 13 },
      { ...valid, version: 14 },
      { ...valid, version: 15 },
      { ...valid, version: 17 },
      { ...valid, version: 18 },
      { ...valid, version: 19 },
      { ...valid, version: 20 },
      { ...valid, version: 22 },
      { ...valid, headTimeouts: 'bad' },
      { ...valid, headTimeouts: { A: 'bad' } },
      { ...valid, headTimeouts: { A: [-1] } },
      { ...valid, outageEpisodes: 'bad' },
      { ...valid, outageEpisodes: { A: 'bad' } },
      { ...valid, outageEpisodes: { A: [-1] } },
      { ...valid, routeHistory: 'bad' },
      { ...valid, routeHistory: { g: 'bad' } },
      { ...valid, routeHistory: { g: [[-1, 'A']] } },
      { ...valid, routeHistory: { g: [[1000, '']] } },
      { ...valid, routeHistory: { g: [[1000, 'A', 'extra']] } },
      { ...valid, days: [] },
      { ...valid, days: { '2026-12-14': { A: [1, 0] } } },
      { ...valid, days: { '2026-12-14': { A: [1, -1, 0] } } },
      { ...valid, dialBurst: { A: [1] } },
      { ...valid, activePoolPins: { g: { node: 1, atMs: 0 } } },
      { ...valid, pendingConfirmedDeads: { g: { node: 1, atMs: 0 } } },
      { ...valid, pendingConfirmedDeads: { g: { node: 'A', atMs: 1000, previousPinAtMs: -1 } } },
      { ...valid, pendingProbeEvictions: { g: { node: 1, atMs: 0 } } },
      { ...valid, pendingProbeEvictions: { g: { node: 'A', atMs: -1 } } },
      {
        ...valid,
        pendingProbeEvictions: { g: { node: 'A', atMs: 1000, escalated: 'yes' } }
      },
      { ...valid, lastNodeFailureAtMs: { A: -1 } },
      { ...valid, poolEvictions: { A: 'bad' } },
      { ...valid, poolEvictions: { A: [-1] } },
      { ...valid, poolEvictions: { A: [[1000, 1]] } },
      { ...valid, clientDisconnects: { A: 'bad' } },
      { ...valid, clientDisconnects: { A: [-1] } },
      { ...valid, recentClientDisconnects: 'bad' },
      { ...valid, recentClientDisconnects: [{ node: 1, atMs: 1000 }] },
      { ...valid, lastRoute: { g: { leaf: 1, atMs: 0 } } },
      { ...valid, lastRoute: { g: { leaf: 'A', atMs: 1000, switchedAtMs: -1 } } },
      { ...valid, recentFailures: { c: 'x' } },
      { ...valid, lastStartupAtMs: -1 },
      { ...valid, lastStartupAtMs: 'x' },
      { ...valid, lastLocalNetworkDownAtMs: -1 },
      { ...valid, lastLocalNetworkDownAtMs: 'x' },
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

  it('rolls back confirmed-dead eviction on same-node re-pin within 30s (including across scans) and keeps veteran uptime', () => {
    const ledger = emptyEvidenceLedger()
    const veteranSince = NOON - 2 * 60 * 60_000
    recordCursorLogEvent(ledger, pin(veteranSince, '🇯🇵 日本 02'), ANYTIME)
    recordCursorLogEvent(
      ledger,
      { kind: 'pool-eviction', atMs: NOON, node: '🇯🇵 日本 02', confirmedDead: true },
      ANYTIME
    )
    // 无佐证纯探针强换零预扣分，绝不写入 days 或 poolEvictions，仅挂 pendingProbeEvictions
    assert.equal(ledger.days['2026-12-14'], undefined)
    assert.equal(ledger.poolEvictions['🇯🇵 日本 02'], undefined)
    assert.ok(ledger.pendingProbeEvictions[GROUP])

    // Persist across scans and re-pin the same node 15s later (configd / Wi-Fi local outage)
    const reloaded = parseEvidenceLedger(JSON.parse(JSON.stringify(ledger)))
    assert.ok(reloaded)
    recordCursorLogEvent(reloaded, pin(NOON + 15_000, '🇯🇵 日本 02'), ANYTIME)

    assert.equal(reloaded.days['2026-12-14'], undefined)
    assert.equal(reloaded.poolEvictions['🇯🇵 日本 02'], undefined)
    assert.deepEqual(reloaded.activePoolPins['🎯 Cursor 主专用'], {
      node: '🇯🇵 日本 02',
      atMs: veteranSince
    })
    assert.deepEqual(reloaded.pendingConfirmedDeads, {})
    assert.deepEqual(reloaded.pendingProbeEvictions, {})

    // 有真实故障佐证的 confirmed-dead 在 30s 内同节点回钉时，对称撤销 poolEvictions 与 tally[2]（保留原有 tally[1] 不误减）
    const corroboratedRollback = emptyEvidenceLedger()
    recordCursorLogEvent(corroboratedRollback, pin(NOON - 5 * 60_000, 'ShortNode'), ANYTIME)
    recordCursorLogEvent(
      corroboratedRollback,
      route(NOON - 20_000, poolNodeNameOf('ShortNode')),
      ANYTIME
    )
    recordCursorLogEvent(corroboratedRollback, failure(NOON - 10_000, 'c-fail'), ANYTIME)
    recordCursorLogEvent(
      corroboratedRollback,
      { kind: 'pool-eviction', atMs: NOON, node: 'ShortNode', confirmedDead: true },
      ANYTIME
    )
    assert.deepEqual(corroboratedRollback.poolEvictions['ShortNode'], [NOON])
    assert.deepEqual(corroboratedRollback.days['2026-12-14'].ShortNode, [1, 1, 1])
    recordCursorLogEvent(corroboratedRollback, pin(NOON + 10_000, 'ShortNode'), ANYTIME)
    assert.equal(corroboratedRollback.poolEvictions['ShortNode'], undefined)
    assert.deepEqual(corroboratedRollback.days['2026-12-14'].ShortNode, [1, 1, 0])
  })

  it('keeps corroborated confirmed-dead eviction when re-pinned after 30s or after failing over to another node', () => {
    const late = emptyEvidenceLedger()
    recordCursorLogEvent(late, route(NOON - 15_000, poolNodeNameOf('A')), ANYTIME)
    recordCursorLogEvent(late, failure(NOON - 10_000, 'c1'), ANYTIME)
    recordCursorLogEvent(
      late,
      { kind: 'pool-eviction', atMs: NOON, node: 'A', confirmedDead: true },
      ANYTIME
    )
    recordCursorLogEvent(late, pin(NOON + 31_000, 'A'), ANYTIME)
    assert.equal(late.days['2026-12-14'].A[2], 1)
    assert.equal(late.poolEvictions.A?.length, 1)

    const failedOver = emptyEvidenceLedger()
    recordCursorLogEvent(failedOver, route(NOON - 15_000, poolNodeNameOf('A')), ANYTIME)
    recordCursorLogEvent(failedOver, failure(NOON - 10_000, 'c1'), ANYTIME)
    recordCursorLogEvent(
      failedOver,
      { kind: 'pool-eviction', atMs: NOON, node: 'A', confirmedDead: true },
      ANYTIME
    )
    recordCursorLogEvent(failedOver, route(NOON + 5_000, '稳定池·B'), ANYTIME)
    recordCursorLogEvent(failedOver, pin(NOON + 15_000, 'A'), ANYTIME)
    assert.equal(failedOver.days['2026-12-14'].A[2], 1)
    assert.equal(failedOver.poolEvictions.A?.length, 1)

    const degraded = emptyEvidenceLedger()
    recordCursorLogEvent(
      degraded,
      { kind: 'pool-eviction', atMs: NOON, node: 'A', nextNode: 'B', degraded: true },
      ANYTIME
    )
    recordCursorLogEvent(degraded, pin(NOON + 10_000, 'A'), ANYTIME)
    assert.equal(degraded.days['2026-12-14'].A[2], 1)
    assert.equal(degraded.poolEvictions.A?.length, 1)
  })

  it('silently drops client-disconnects during the 60s post-switch settle window per group without cross-group interference', () => {
    const disconnect = (atMs: number): CursorLogEvent => ({ kind: 'client-disconnect', atMs })
    const ledger = emptyEvidenceLedger()
    recordCursorLogEvent(ledger, route(NOON, poolNodeNameOf('🇯🇵 日本 02')), ANYTIME)
    // fallback 切到 新加坡SG-HY2（即便早于 pool-eviction 8 秒）立即进入专组 60s 站稳期
    recordCursorLogEvent(ledger, route(NOON + 10_000, poolNodeNameOf('新加坡SG-HY2')), ANYTIME)
    // 同时另一个分组 🤖 OpenAI 也发生切换，不得干扰专组站稳期
    recordCursorLogEvent(ledger, route(NOON + 11_000, 'NodeX', '🤖 OpenAI'), ANYTIME)
    recordCursorLogEvent(ledger, route(NOON + 12_000, 'NodeY', '🤖 OpenAI'), ANYTIME)
    recordCursorLogEvent(ledger, eviction(NOON + 18_000, '🇯🇵 日本 02', '新加坡SG-HY2'), ANYTIME)
    // 跨扫描持久化后仍保留 60s 站稳期：21s 到达的滞后断连静默丢弃（既不冤枉新节点也不盲猜旧节点）
    const reloaded = parseEvidenceLedger(JSON.parse(JSON.stringify(ledger)))
    assert.ok(reloaded)
    recordCursorLogEvent(reloaded, disconnect(NOON + 21_000), ANYTIME)
    // 超过 60s 后再出现断连才算到新节点头上
    recordCursorLogEvent(reloaded, route(NOON + 75_000, poolNodeNameOf('新加坡SG-HY2')), ANYTIME)
    recordCursorLogEvent(reloaded, disconnect(NOON + 76_000), ANYTIME)

    assert.deepEqual(reloaded.days['2026-12-14'], {
      '🇯🇵 日本 02': [1, 0, 1],
      '新加坡SG-HY2': [2, 1, 0],
      NodeX: [1, 0, 0],
      NodeY: [1, 0, 0]
    })

    pruneEvidenceLedger(reloaded, NOON + 80_000)
    assert.equal(reloaded.lastRoute[GROUP]?.switchedAtMs, undefined)
    assert.equal(reloaded.lastRoute['🤖 OpenAI']?.switchedAtMs, undefined)
  })

  it('syncs lastRoute on pool-pin rebalance and enforces 60s settle grace on cold-switch evictions and activePoolPins fallback', () => {
    const disconnect = (atMs: number, group: string): CursorLogEvent => ({
      kind: 'client-disconnect',
      atMs,
      group
    })

    // 1. rebalanced A -> B 立即同步 lastRoute 并启用 60s 站稳期：+18s 静默丢弃（且顺带把刚换出的长寿纯探针强换升级为 10x，绝不冤枉新节点 B），+69s 才算新节点 B
    const rebalancedLedger = ledgerOf(
      {
        kind: 'pool-eviction',
        atMs: NOON,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        node: '日本JP-HY2',
        nextNode: '新加坡SG-HY2'
      },
      {
        kind: 'pool-pin',
        atMs: NOON + 50,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        node: '🇸🇬 新加坡 I3',
        switched: true
      },
      disconnect(NOON + 18_000, CURSOR_LATEST_DEDICATED_GROUP_NAME),
      disconnect(NOON + 69_000, CURSOR_LATEST_DEDICATED_GROUP_NAME)
    )
    assert.deepEqual(rebalancedLedger.days['2026-12-14'], {
      '日本JP-HY2': [0, 0, 1],
      '🇸🇬 新加坡 I3': [0, 1, 0]
    })

    // 2. 尚无 lastRoute 前值时的 pool-eviction（pinned B (left A)）仍启用 60s 站稳期，+18s 断连归旧节点佐证升级而绝不冤枉新节点 B
    const coldSwitchLedger = ledgerOf(
      {
        kind: 'pool-eviction',
        atMs: NOON,
        group: CURSOR_3_DEDICATED_GROUP_NAME,
        node: 'OldNode',
        nextNode: '新加坡SG-HY2'
      },
      disconnect(NOON + 18_000, CURSOR_3_DEDICATED_GROUP_NAME),
      disconnect(NOON + 65_000, CURSOR_3_DEDICATED_GROUP_NAME)
    )
    assert.deepEqual(coldSwitchLedger.days['2026-12-14'], {
      OldNode: [0, 0, 1],
      '新加坡SG-HY2': [0, 1, 0]
    })

    // 3. 仅有 activePoolPins（无 lastRoute）时同样受 60s 站稳期保护，超 60s 后正常归属长流断连
    const pinOnlyLedger = emptyEvidenceLedger()
    pinOnlyLedger.activePoolPins[CURSOR_3_DEDICATED_GROUP_NAME] = {
      node: '新加坡SG-HY2',
      atMs: NOON
    }
    recordCursorLogEvent(
      pinOnlyLedger,
      disconnect(NOON + 18_000, CURSOR_3_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    recordCursorLogEvent(
      pinOnlyLedger,
      disconnect(NOON + 65_000, CURSOR_3_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    assert.deepEqual(pinOnlyLedger.days['2026-12-14'], {
      '新加坡SG-HY2': [0, 1, 0]
    })
  })

  it('incurs zero penalty on uncorroborated probe evictions, escalates to 10x on ±60s real failures (preserving prior real failures), and keeps healthy nodes clean', () => {
    const disconnect = (atMs: number, group: string): CursorLogEvent => ({
      kind: 'client-disconnect',
      atMs,
      group
    })

    // 场景 A：I3 连续在位 79 分钟、1707 次成功路由、0 真实断连，仅发生 1 次纯探针强换 → 零扣分、零强换，稳留 Bucket 1（上界 ≤ 0.5%）
    const i3Ledger = emptyEvidenceLedger()
    withTally(i3Ledger, NOON, '🇸🇬 新加坡 I3', 1707, 0, 0)
    recordCursorLogEvent(
      i3Ledger,
      {
        kind: 'pool-pin',
        atMs: NOON - 79 * 60_000,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        node: '🇸🇬 新加坡 I3'
      },
      ANYTIME
    )
    recordCursorLogEvent(
      i3Ledger,
      {
        kind: 'pool-eviction',
        atMs: NOON,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        node: '🇸🇬 新加坡 I3',
        confirmedDead: true
      },
      ANYTIME
    )
    recordCursorLogEvent(
      i3Ledger,
      {
        kind: 'pool-eviction',
        atMs: NOON + 1_000,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        node: '🇸🇬 新加坡 I3',
        nextNode: '韩国KR-HY2'
      },
      ANYTIME
    )
    assert.deepEqual(i3Ledger.days['2026-12-14']['🇸🇬 新加坡 I3'], [1707, 0, 0])
    assert.equal(i3Ledger.poolEvictions['🇸🇬 新加坡 I3'], undefined)
    const i3Evidence = scoreNodeEvidence(i3Ledger, NOON + 70_000)
    assert.equal(i3Evidence.get('🇸🇬 新加坡 I3')?.evictions72h, 0)
    assert.equal(i3Evidence.get('🇸🇬 新加坡 I3')?.failureRate, 0)
    assert.ok((i3Evidence.get('🇸🇬 新加坡 I3')?.upperBound ?? 1) <= 0.005)
    assert.deepEqual(rankByEvidence(['未测节点A', '🇸🇬 新加坡 I3', '未测节点B'], i3Evidence), [
      '🇸🇬 新加坡 I3',
      '未测节点A',
      '未测节点B'
    ])

    // 场景 A2：哪怕 24h 内发生 2 次无真实故障佐证的短命（<45m）纯探针强换（如夜间 DarkWake），仍零扣分、零短命计数、绝不误判 bad
    const probeOnlyShort = emptyEvidenceLedger()
    withTally(probeOnlyShort, NOON, 'JP-HY2', 5000, 0, 0)
    recordCursorLogEvent(probeOnlyShort, pin(NOON - 60 * 60_000, 'JP-HY2'), ANYTIME)
    recordCursorLogEvent(
      probeOnlyShort,
      { kind: 'pool-eviction', atMs: NOON - 50 * 60_000, node: 'JP-HY2', confirmedDead: true },
      ANYTIME
    )
    recordCursorLogEvent(probeOnlyShort, pin(NOON - 20 * 60_000, 'JP-HY2'), ANYTIME)
    recordCursorLogEvent(
      probeOnlyShort,
      { kind: 'pool-eviction', atMs: NOON - 10 * 60_000, node: 'JP-HY2', confirmedDead: true },
      ANYTIME
    )
    const probeShortScore = scoreNodeEvidence(probeOnlyShort, NOON).get('JP-HY2')
    assert.equal(probeShortScore?.tier, 'proven')
    assert.equal(probeShortScore?.evictions24h, 0)
    assert.equal(probeShortScore?.failureRate, 0)

    // 场景 B：强换后 +4s 与 +5s 爆发多条真实 client-disconnect（跨扫描持久化后到达）→ 仅升级 1 次为 10x 并正式写入 poolEvictions，且不误减同日早先的真实失败
    const massacre = emptyEvidenceLedger()
    withTally(massacre, NOON, '🇯🇵 日本 02', 0, 1, 0)
    recordCursorLogEvent(
      massacre,
      {
        kind: 'pool-pin',
        atMs: NOON - 90 * 60_000,
        group: GROUP,
        node: '🇯🇵 日本 02'
      },
      ANYTIME
    )
    recordCursorLogEvent(
      massacre,
      {
        kind: 'pool-eviction',
        atMs: NOON,
        group: GROUP,
        node: '🇯🇵 日本 02',
        confirmedDead: true
      },
      ANYTIME
    )
    recordCursorLogEvent(
      massacre,
      {
        kind: 'pool-eviction',
        atMs: NOON + 1_000,
        group: GROUP,
        node: '🇯🇵 日本 02',
        nextNode: '新加坡SG-HY2'
      },
      ANYTIME
    )
    assert.deepEqual(massacre.days['2026-12-14']['🇯🇵 日本 02'], [0, 1, 0])
    assert.equal(massacre.poolEvictions['🇯🇵 日本 02'], undefined)

    const persistedMassacre = parseEvidenceLedger(JSON.parse(JSON.stringify(massacre)))
    assert.ok(persistedMassacre)
    recordCursorLogEvent(persistedMassacre, disconnect(NOON + 4_000, GROUP), ANYTIME)
    recordCursorLogEvent(persistedMassacre, disconnect(NOON + 5_000, GROUP), ANYTIME)
    assert.deepEqual(persistedMassacre.days['2026-12-14'], {
      '🇯🇵 日本 02': [0, 1, 1]
    })
    assert.deepEqual(persistedMassacre.poolEvictions['🇯🇵 日本 02'], [NOON])

    // 场景 C：confirmed dead 后 +4s/+5s 并发断连到达且 pinned B 延迟到 +9s 才落盘 → 仅升级 1 次（[1, 0, 1]）且 poolEvictions 仅 1 条
    const delayedPinMassacre = ledgerOf(
      {
        kind: 'pool-pin',
        atMs: NOON - 90 * 60_000,
        group: GROUP,
        node: '🇯🇵 日本 02'
      },
      route(NOON - 5_000, poolNodeNameOf('🇯🇵 日本 02'), GROUP),
      {
        kind: 'pool-eviction',
        atMs: NOON,
        group: GROUP,
        node: '🇯🇵 日本 02',
        confirmedDead: true
      },
      disconnect(NOON + 4_000, GROUP),
      disconnect(NOON + 5_000, GROUP),
      {
        kind: 'pool-eviction',
        atMs: NOON + 9_000,
        group: GROUP,
        node: '🇯🇵 日本 02',
        nextNode: '韩国KR-HY2'
      }
    )
    assert.deepEqual(delayedPinMassacre.days['2026-12-14']['🇯🇵 日本 02'], [1, 0, 1])
    assert.deepEqual(delayedPinMassacre.poolEvictions['🇯🇵 日本 02'], [NOON])

    // 场景 D：强换前 30s 已有真实拨号失败 → 强换当刻直接计 10x 并写入 poolEvictions
    const preFailed = ledgerOf(
      {
        kind: 'pool-pin',
        atMs: NOON - 90 * 60_000,
        group: GROUP,
        node: 'OldFail'
      },
      route(NOON - 40_000, poolNodeNameOf('OldFail'), GROUP),
      failure(NOON - 30_000, 'c1', GROUP),
      {
        kind: 'pool-eviction',
        atMs: NOON,
        group: GROUP,
        node: 'OldFail',
        confirmedDead: true
      }
    )
    assert.deepEqual(preFailed.days['2026-12-14'].OldFail, [1, 1, 1])
    assert.deepEqual(preFailed.poolEvictions.OldFail, [NOON])
  })

  it('tracks isolated client-disconnects with ±60s cross-node wave immunity, 5m joint eviction dedupe, and bad/solid/proven scoring', () => {
    const disconnect = (atMs: number, group: string): CursorLogEvent => ({
      kind: 'client-disconnect',
      atMs,
      group
    })
    const ledger = emptyEvidenceLedger()
    const disconnectCount = (node: string): number => ledger.clientDisconnects[node]?.length ?? 0
    withTally(ledger, NOON, '日本 02', 10_000, 0, 0)
    withTally(ledger, NOON, '新加坡 I3', 1_842, 2, 0)
    withTally(ledger, NOON, '台湾 02', 3_000, 0, 0)
    withTally(ledger, NOON, '新加坡SG-HY2', 4_000, 0, 0)

    // 1) ±60s 跨节点群体波动免责：新加坡SG-HY2 与 日本 02 相隔 1s 同断 → 两者双向免责，孤立断连均记 0
    recordCursorLogEvent(
      ledger,
      route(NOON, poolNodeNameOf('新加坡SG-HY2'), CURSOR_3_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    recordCursorLogEvent(ledger, route(NOON, poolNodeNameOf('日本 02'), GROUP), ANYTIME)
    recordCursorLogEvent(ledger, disconnect(NOON + 10_000, CURSOR_3_DEDICATED_GROUP_NAME), ANYTIME)
    assert.equal(disconnectCount('新加坡SG-HY2'), 1)
    recordCursorLogEvent(ledger, disconnect(NOON + 11_000, GROUP), ANYTIME)
    assert.equal(disconnectCount('新加坡SG-HY2'), 0)
    assert.equal(disconnectCount('日本 02'), 0)

    // 2) 与真实佐证 pool-eviction 5 分钟联合去重（绝不双重处罚）；窗外纯探针无损强换则保留真实断连且不虚增实损强换
    const tJoint = NOON + 10 * 60_000
    recordCursorLogEvent(ledger, route(tJoint - 5_000, poolNodeNameOf('日本 02'), GROUP), ANYTIME)
    recordCursorLogEvent(ledger, disconnect(tJoint, GROUP), ANYTIME)
    assert.equal(disconnectCount('日本 02'), 1)
    recordCursorLogEvent(
      ledger,
      {
        kind: 'pool-eviction',
        atMs: tJoint + 30_000,
        group: GROUP,
        node: '日本 02',
        confirmedDead: true
      },
      ANYTIME
    )
    assert.equal(disconnectCount('日本 02'), 0)
    assert.equal(ledger.poolEvictions['日本 02']?.length, 1)

    // 3) 同节点 5 分钟内多条并发断连只计 1 次；跨 5 分钟的 2 次孤立断连对新加坡 I3 记 2 次（不判 bad，但配合 ub>0.5% 可安全淘汰）
    const tI3 = NOON + 30 * 60_000
    recordCursorLogEvent(
      ledger,
      route(tI3 - 70_000, poolNodeNameOf('新加坡 I3'), CURSOR_3_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    recordCursorLogEvent(
      ledger,
      route(tI3 - 5_000, poolNodeNameOf('新加坡 I3'), CURSOR_3_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    recordCursorLogEvent(ledger, disconnect(tI3, CURSOR_3_DEDICATED_GROUP_NAME), ANYTIME)
    recordCursorLogEvent(ledger, disconnect(tI3 + 40_000, CURSOR_3_DEDICATED_GROUP_NAME), ANYTIME)
    recordCursorLogEvent(
      ledger,
      route(tI3 + 10 * 60_000, poolNodeNameOf('新加坡 I3'), CURSOR_3_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    recordCursorLogEvent(
      ledger,
      disconnect(tI3 + 10 * 60_000 + 5_000, CURSOR_3_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    assert.equal(disconnectCount('新加坡 I3'), 2)

    // 4) 单节点 24h 内 3 次独立孤立断连（台湾 02）→ 直接触发 bad 熔断并退出准稳健档
    const tTw = NOON + 60 * 60_000
    for (const offsetMin of [0, 15, 30]) {
      const at = tTw + offsetMin * 60_000
      recordCursorLogEvent(
        ledger,
        route(at - 5_000, poolNodeNameOf('台湾 02'), CURSOR_LATEST_DEDICATED_GROUP_NAME),
        ANYTIME
      )
      recordCursorLogEvent(ledger, disconnect(at, CURSOR_LATEST_DEDICATED_GROUP_NAME), ANYTIME)
    }
    assert.equal(disconnectCount('台湾 02'), 3)

    const scores = scoreNodeEvidence(ledger, tTw + 40 * 60_000)
    assert.equal(scores.get('新加坡SG-HY2')?.clientDisconnects24h, 0)
    assert.equal(scores.get('日本 02')?.clientDisconnects24h, 0)
    assert.equal(scores.get('新加坡 I3')?.clientDisconnects24h, 2)
    assert.equal(scores.get('新加坡 I3')?.tier, 'bad')
    assert.equal(scores.get('台湾 02')?.clientDisconnects24h, 3)
    assert.equal(scores.get('台湾 02')?.tier, 'bad')
    assert.deepEqual(rankByEvidence(['日本 02', '台湾 02', '新加坡 I3'], scores), ['日本 02'])

    // 5) 24h 过后但仍在 72h 内，台湾 02 因 72h 真实损失 ≥ 3 依然保持 bad 禁入池防回流；新加坡 I3（72h 仅 2 次且 24h 归零）解除 bad 但仍低于未测节点
    const after30h = scoreNodeEvidence(ledger, tTw + 30 * 60 * 60_000)
    assert.equal(after30h.get('台湾 02')?.clientDisconnects24h, 0)
    assert.equal(after30h.get('台湾 02')?.clientDisconnects72h, 3)
    assert.equal(after30h.get('台湾 02')?.tier, 'bad')
    assert.equal(after30h.get('新加坡 I3')?.tier, 'unknown')
    assert.equal(
      rankByEvidence(['未测节点', '新加坡 I3'], after30h)[0],
      '未测节点',
      '2-loss node after 24h must stay below untested nodes instead of bouncing back to Bucket 1'
    )

    // 6) 联合事故：24h 强切 + 孤立断连合计 ≥ 2 直接判 bad，72h 合计 ≥ 3 持续判 bad 满 72h（不因分记两本账漏网）
    const jointLedger = emptyEvidenceLedger()
    withTally(jointLedger, NOON, 'MixNode', 20_000, 0, 0)
    jointLedger.poolEvictions['MixNode'] = [NOON - 3 * 60 * 60_000, NOON - 2 * 60 * 60_000]
    jointLedger.clientDisconnects['MixNode'] = [NOON - 90 * 60_000]
    const joint24 = scoreNodeEvidence(jointLedger, NOON).get('MixNode')
    assert.equal(joint24?.tier, 'bad')
    const joint30h = scoreNodeEvidence(jointLedger, NOON + 30 * 60 * 60_000).get('MixNode')
    assert.equal(joint30h?.tier, 'bad')

    // 7) 超 72h 保留窗自动裁剪
    pruneEvidenceLedger(ledger, tTw + 80 * 60 * 60_000)
    assert.deepEqual(ledger.clientDisconnects, {})
    assert.deepEqual(ledger.recentClientDisconnects, [])
  })

  it('attributes lingering pre-switch disconnects back to the birth node instead of blaming the successor (17:33:59 regression)', () => {
    const ledger = emptyEvidenceLedger()
    const t0 = NOON
    const switchAt = t0 + 10_000
    const disconnectAt = switchAt + 16 * 60_000 + 41_000

    // 1) Cursor Latest 在 日本-优化2 上建连，17:17:17 切到 韩国KR-HY2；+1.292s 在途旧路由完成不得倒写 routeHistory/lastRoute
    recordCursorLogEvent(
      ledger,
      route(t0, poolNodeNameOf('日本-优化2'), CURSOR_LATEST_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    recordCursorLogEvent(
      ledger,
      {
        kind: 'pool-eviction',
        atMs: switchAt,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        node: '日本-优化2',
        nextNode: '韩国KR-HY2',
        degraded: true
      },
      ANYTIME
    )
    recordCursorLogEvent(
      ledger,
      route(switchAt + 1_292, poolNodeNameOf('日本-优化2'), CURSOR_LATEST_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    assert.equal(ledger.lastRoute[CURSOR_LATEST_DEDICATED_GROUP_NAME]?.leaf, '韩国KR-HY2')
    assert.equal(
      getGroupLastSwitchAtMs(ledger.routeHistory, CURSOR_LATEST_DEDICATED_GROUP_NAME, '韩国KR-HY2'),
      switchAt
    )
    assert.equal(
      isImmediatePreviousRouteLeaf(
        ledger.routeHistory,
        CURSOR_LATEST_DEDICATED_GROUP_NAME,
        '韩国KR-HY2',
        '日本-优化2'
      ),
      true
    )
    assert.equal(
      isImmediatePreviousRouteLeaf(ledger.routeHistory, 'unknown-group', '韩国KR-HY2', '日本-优化2'),
      false
    )

    // 2) 16m41s 后，切前出生（t0 + 2s）的老连接被强拆：因 日本-优化2 已在 switchAt 记过 degraded 强切，
    //    滞留老连接归并入同一次强切事故（绝不重复记成第 2 次损失，且 韩国KR-HY2 0 记账）
    recordCursorLogEvent(
      ledger,
      {
        kind: 'client-disconnect',
        atMs: disconnectAt,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        bornAtMs: t0 + 2_000
      },
      ANYTIME
    )
    assert.deepEqual(ledger.poolEvictions['日本-优化2'], [switchAt])
    assert.equal(ledger.clientDisconnects['日本-优化2'], undefined)
    assert.equal(ledger.clientDisconnects['韩国KR-HY2'], undefined)

    // 2b) 对照：非强切（如碰撞/手动切走）后切前出生的老连接断连，仍精准归回原建连节点且不冤枉新节点
    const nonEvictLedger = emptyEvidenceLedger()
    recordCursorLogEvent(
      nonEvictLedger,
      route(t0, poolNodeNameOf('日本 V2'), CURSOR_LATEST_DEDICATED_GROUP_NAME),
      ANYTIME
    )
    recordCursorLogEvent(
      nonEvictLedger,
      {
        kind: 'pool-pin',
        atMs: switchAt,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        node: '韩国KR-HY2',
        switched: true
      },
      ANYTIME
    )
    recordCursorLogEvent(
      nonEvictLedger,
      {
        kind: 'client-disconnect',
        atMs: disconnectAt,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        bornAtMs: t0 + 2_000
      },
      ANYTIME
    )
    assert.deepEqual(nonEvictLedger.clientDisconnects['日本 V2'], [disconnectAt])
    assert.equal(nonEvictLedger.clientDisconnects['韩国KR-HY2'], undefined)

    // 3) 切后 +307ms 才完成握手的在途连接（落在 5s 重叠区内）→ 保守丢弃，既不冤枉 韩国KR-HY2 也不重复记账
    recordCursorLogEvent(
      ledger,
      {
        kind: 'client-disconnect',
        atMs: disconnectAt + 1_000,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        bornAtMs: switchAt + 307
      },
      ANYTIME
    )
    assert.equal(ledger.clientDisconnects['韩国KR-HY2'], undefined)

    // 4) 同一 30s 内真正出生在 韩国KR-HY2（switchAt + 10s）的新连接断连 → 按 (group, leaf) 去重独立记账给 韩国KR-HY2，不被旧节点断连吞掉
    const krDisconnectAt = disconnectAt + 5_000
    recordCursorLogEvent(
      ledger,
      {
        kind: 'client-disconnect',
        atMs: krDisconnectAt,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        bornAtMs: switchAt + CONNECTION_BIRTH_SWITCH_MARGIN_MS + 5_000
      },
      ANYTIME
    )
    // ±60s 跨节点双向免责会把同一分钟内跨两节点的并发波动一起清掉；验证 2 分钟后的真实新节点独立断连仍能准确归属 韩国KR-HY2
    const krIsolatedAt = disconnectAt + 2 * 60_000
    recordCursorLogEvent(
      ledger,
      {
        kind: 'client-disconnect',
        atMs: krIsolatedAt,
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        bornAtMs: switchAt + CONNECTION_BIRTH_SWITCH_MARGIN_MS + 5_000
      },
      ANYTIME
    )
    assert.deepEqual(ledger.clientDisconnects['韩国KR-HY2'], [krIsolatedAt])
  })

  it('prevents a post-switch connection disconnect from escalating the evicted predecessor pendingProbeEviction', () => {
    const ledger = emptyEvidenceLedger()
    const switchAt = NOON
    recordCursorLogEvent(ledger, pin(switchAt - 10 * 60_000, 'OldNode'), ANYTIME)
    recordCursorLogEvent(
      ledger,
      {
        kind: 'pool-eviction',
        atMs: switchAt,
        group: GROUP,
        node: 'OldNode',
        nextNode: 'NewNode',
        confirmedDead: true
      },
      ANYTIME
    )
    assert.ok(ledger.pendingProbeEvictions[GROUP])

    // 切后 +10s 出生在新节点 NewNode 上的连接在 +20s 断连 → 绝不误升 OldNode 的纯探针观察窗
    const evictionsOf = (node: string): readonly number[] | undefined => ledger.poolEvictions[node]
    recordCursorLogEvent(
      ledger,
      {
        kind: 'client-disconnect',
        atMs: switchAt + 20_000,
        group: GROUP,
        bornAtMs: switchAt + CONNECTION_BIRTH_SWITCH_MARGIN_MS + 5_000
      },
      ANYTIME
    )
    assert.equal(evictionsOf('OldNode'), undefined)
    assert.deepEqual(ledger.clientDisconnects['NewNode'], [switchAt + 20_000])

    // 反之，切前 5 分钟出生在 OldNode 上的老连接在 +25s 断连 → 正常佐证并升格 OldNode 的纯探针观察窗
    recordCursorLogEvent(
      ledger,
      {
        kind: 'client-disconnect',
        atMs: switchAt + 25_000,
        group: GROUP,
        bornAtMs: switchAt - 5 * 60_000
      },
      ANYTIME
    )
    assert.equal(evictionsOf('OldNode')?.length, 1)
  })

  it('maintains bounded routeHistory anchors, handles lookup boundaries, and restores routeHistory on 30s eviction rollback', () => {
    const history: Record<string, [number, string][]> = {}
    assert.deepEqual(resolveRouteAtBirth(history, GROUP, NOON), { status: 'unmatched' })
    assert.equal(getGroupLastSwitchAtMs(history, GROUP, 'A'), 0)

    recordRouteHistoryTransition(history, GROUP, 'A', NOON)
    // 重复同叶与逆序时间戳静默忽略
    recordRouteHistoryTransition(history, GROUP, 'A', NOON + 1_000)
    recordRouteHistoryTransition(history, GROUP, 'B', NOON - 1_000)
    assert.deepEqual(history[GROUP], [[NOON, 'A']])
    assert.deepEqual(resolveRouteAtBirth(history, GROUP, NOON - 5_000), { status: 'unmatched' })
    assert.equal(getGroupLastSwitchAtMs(history, GROUP, 'A'), 0)

    recordRouteHistoryTransition(history, GROUP, 'B', NOON + 10_000)
    assert.deepEqual(resolveRouteAtBirth(history, GROUP, NOON - 5_000), { status: 'ambiguous' })
    assert.deepEqual(
      resolveRouteAtBirth(history, GROUP, NOON + 10_000 + CONNECTION_BIRTH_SWITCH_MARGIN_MS - 1),
      { status: 'ambiguous' }
    )
    assert.deepEqual(
      resolveRouteAtBirth(history, GROUP, NOON + 10_000 + CONNECTION_BIRTH_SWITCH_MARGIN_MS),
      { status: 'resolved', leaf: 'B' }
    )
    assert.equal(getGroupLastSwitchAtMs(history, GROUP, 'B'), NOON + 10_000)
    assert.equal(getGroupLastSwitchAtMs(history, GROUP, 'A'), 0)
    assert.equal(getGroupLastSwitchAtMs(history, GROUP, ''), 0)

    // 超过 MAX_ROUTE_HISTORY_PER_GROUP 时自动裁剪并保留尾部
    for (let i = 0; i < MAX_ROUTE_HISTORY_PER_GROUP + 10; i += 1) {
      recordRouteHistoryTransition(history, GROUP, i % 2 === 0 ? 'C' : 'D', NOON + 20_000 + i * 100)
    }
    assert.equal(history[GROUP].length, MAX_ROUTE_HISTORY_PER_GROUP)

    // pruneRouteHistory 保留最晚一条 <= floorMs 的基线锚点，并清理超前于 futureTolerance 的脏记录
    const pruneMap: Record<string, [number, string][]> = {
      [GROUP]: [
        [NOON - 5 * DAY, 'Old1'],
        [NOON - 4 * DAY, 'Old2'],
        [NOON - 1_000, 'Current'],
        [NOON + 10 * 60_000, 'FutureDirty']
      ],
      FutureOnly: [[NOON + 10 * 60_000, 'Ghost']]
    }
    pruneRouteHistory(pruneMap, NOON, 3 * DAY, 5 * 60_000)
    assert.deepEqual(pruneMap[GROUP], [
      [NOON - 4 * DAY, 'Old2'],
      [NOON - 1_000, 'Current']
    ])
    assert.equal(pruneMap['FutureOnly'], undefined)

    // 30s 同节点回钉撤销带 nextNode 的 confirmed-dead 强换时，同步恢复 lastRoute 与 routeHistory
    const rb = emptyEvidenceLedger()
    recordCursorLogEvent(rb, pin(NOON - 60_000, 'KeepNode'), ANYTIME)
    recordCursorLogEvent(
      rb,
      {
        kind: 'pool-eviction',
        atMs: NOON,
        group: GROUP,
        node: 'KeepNode',
        nextNode: 'TempNode',
        confirmedDead: true
      },
      ANYTIME
    )
    assert.equal(rb.lastRoute[GROUP]?.leaf, 'TempNode')
    recordCursorLogEvent(rb, pin(NOON + 10_000, 'KeepNode'), ANYTIME)
    assert.equal(rb.lastRoute[GROUP]?.leaf, 'KeepNode')
    assert.equal(rb.routeHistory[GROUP]?.at(-1)?.[1], 'KeepNode')
  })

  it('guards cold rebuilds against multi-file head-trimmed core log voids without impacting incremental scans', () => {
    const ledger = emptyEvidenceLedger()
    const spanAStart = NOON - 36 * 60 * 60_000
    const spanAEnd = NOON - 25 * 60 * 60_000
    const coreStart = NOON - 60 * 60_000
    // Two disjoint covered spans separated by a 24h head-trim void (plus a 30s normal restart joined into span A).
    const coldWindow = openEventWindow(ledger, NOON, [
      [spanAStart, spanAStart + 3 * 60 * 60_000],
      [spanAStart + 3 * 60 * 60_000 + 30_000, spanAEnd],
      [coreStart, NOON - 30 * 60_000]
    ])
    assert.equal(coldWindow.coreCoverageSpans?.length, 2)

    // Span A route & disconnect (inside covered span A) -> preserved!
    recordCursorLogEvent(ledger, route(spanAStart + 60_000, '稳定池·🇯🇵 日本 02'), coldWindow)
    recordCursorLogEvent(
      ledger,
      { kind: 'client-disconnect', atMs: spanAStart + 90_000, group: GROUP, bornAtMs: spanAStart + 70_000 },
      coldWindow
    )

    // Pre-coverage app pin inside the 24h void keeps activePoolPins for eviction uptime,
    // but must NOT seed lastRoute/routeHistory or blame 韩国KR-HY2 for uncovered disconnects.
    recordCursorLogEvent(ledger, pin(coreStart - 18 * 60 * 60_000, '韩国KR-HY2'), coldWindow)
    assert.equal(ledger.lastRoute[GROUP]?.leaf, '🇯🇵 日本 02')
    assert.equal(ledger.activePoolPins[GROUP]?.node, '韩国KR-HY2')

    // Disconnect inside the 24h trimmed void -> dropped.
    recordCursorLogEvent(
      ledger,
      {
        kind: 'client-disconnect',
        atMs: coreStart - 3 * 60 * 60_000,
        group: GROUP,
        bornAtMs: coreStart - 3 * 60 * 60_000 - 300_000
      },
      coldWindow
    )
    // Post-void disconnect in span B before GROUP has any span-B route -> dropped (never inherits stale span-A route).
    recordCursorLogEvent(
      ledger,
      { kind: 'client-disconnect', atMs: coreStart + 60_000, group: GROUP, bornAtMs: coreStart + 10_000 },
      coldWindow
    )
    // Once core confirms the group's real route in span B at coreStart + 2m:
    recordCursorLogEvent(ledger, route(coreStart + 120_000, '稳定池·🇯🇵 日本 V1'), coldWindow)
    // Disconnect born in span B BEFORE the first span-B route (would walk back to span-A node in routeHistory) -> dropped!
    recordCursorLogEvent(
      ledger,
      { kind: 'client-disconnect', atMs: coreStart + 150_000, group: GROUP, bornAtMs: coreStart + 30_000 },
      coldWindow
    )
    // Disconnect born BEFORE coreStart -> dropped (straddles the void).
    recordCursorLogEvent(
      ledger,
      { kind: 'client-disconnect', atMs: coreStart + 180_000, group: GROUP, bornAtMs: coreStart - 30_000 },
      coldWindow
    )
    // Disconnect born AND ended inside span B after group confirmation -> accurately attributed!
    recordCursorLogEvent(
      ledger,
      { kind: 'client-disconnect', atMs: coreStart + 240_000, group: GROUP, bornAtMs: coreStart + 150_000 },
      coldWindow
    )
    // Group-less disconnect >= coreStart past the 5m isolated-disconnect dedupe window is also permitted once covered.
    recordCursorLogEvent(ledger, route(coreStart + 590_000, '稳定池·🇯🇵 日本 V1'), coldWindow)
    recordCursorLogEvent(ledger, { kind: 'client-disconnect', atMs: coreStart + 600_000 }, coldWindow)

    const ev = scoreNodeEvidence(ledger, NOON)
    assert.equal(ev.get('韩国KR-HY2'), undefined)
    assert.equal(ev.get('🇯🇵 日本 02')?.clientDisconnects72h, 1)
    assert.equal(ev.get('🇯🇵 日本 V1')?.clientDisconnects24h, 2)

    // Incremental scan (watermarkMs > 0) must NEVER activate coreCoverageSpans, even across long idle sessions.
    const incrWindow = openEventWindow(ledger, NOON + 12 * 60 * 60_000, [[NOON + 11 * 60 * 60_000, NOON + 12 * 60 * 60_000]])
    assert.equal(incrWindow.coreCoverageSpans, undefined)
  })
})

describe('v19 outage episodes, 24h minimum burst-ban hold, and endpoint-first attribution', () => {
  const HOUR = 60 * 60_000

  it('holds bad verdict for a full 24h after the latest burst event via hasActiveBurstBan (fixes 6.6h early parole)', () => {
    const t1 = NOON - 25 * HOUR
    const t2 = NOON - 6.6 * HOUR
    assert.equal(hasActiveBurstBan([t1, t2], NOON), true)
    // After 24h past t2 -> hold expires cleanly
    assert.equal(hasActiveBurstBan([t1, t2], t2 + LOSS_WINDOW_24H_MS + 1000), false)
    // Events spaced >24h apart never trigger burst ban hold
    assert.equal(hasActiveBurstBan([NOON - 40 * HOUR, NOON - 10 * HOUR], NOON), false)

    // Real-world replay: 🇺🇸 美国 02 lost at T-25h and T-6.6h -> still bad at T (NO early parole), released 24h after t2
    const ledger = withTally(emptyEvidenceLedger(), NOON, '🇺🇸 美国 02', 5000, 2, 2)
    ledger.poolEvictions['🇺🇸 美国 02'] = [t1, t2]
    assert.equal(scoreNodeEvidence(ledger, NOON).get('🇺🇸 美国 02')?.tier, 'bad')
    assert.equal(
      scoreNodeEvidence(ledger, t2 + LOSS_WINDOW_24H_MS + 1000).get('🇺🇸 美国 02')?.tier,
      'unknown'
    )
  })

  it('grades business losses and outage episodes independently (never summing across dimensions) while demoting single outage to Bucket 3', () => {
    assert.equal(BAD_OUTAGE_THRESHOLD_24H, 2)
    assert.equal(BAD_OUTAGE_THRESHOLD_72H, 3)

    // 1) 1 business loss + 1 outage episode in 24h -> NEVER summed to bad, demoted to Bucket 3
    const mixed = withTally(emptyEvidenceLedger(), NOON, '🇯🇵 日本 V1', 10_000, 1, 1)
    mixed.poolEvictions['🇯🇵 日本 V1'] = [NOON - 3 * HOUR]
    recordOutageEpisode(mixed, '🇯🇵 日本 V1', NOON - 2 * HOUR)
    const mixedEv = scoreNodeEvidence(mixed, NOON).get('🇯🇵 日本 V1')
    assert.equal(mixedEv?.tier, 'unknown')
    assert.equal(mixedEv?.outages24h, 1)
    assert.equal(mixedEv?.outages72h, 1)
    assert.equal(isSolidEvidence(mixedEv), false)
    assert.equal(isHealthyReplacementEvidence(mixedEv), false)

    // 2) Single outage demotes even a 30k-route clean veteran out of proven/solid into Bucket 3 (behind clean Bucket 0/1/2)
    const singleOutage = withTally(emptyEvidenceLedger(), NOON, '🇯🇵 日本 02', 30_000, 0)
    withTally(singleOutage, NOON, '🇹🇼 台湾 02', 3000, 0)
    recordOutageEpisode(singleOutage, '🇯🇵 日本 02', NOON - 2 * HOUR)
    const scoredSingle = scoreNodeEvidence(singleOutage, NOON)
    assert.equal(scoredSingle.get('🇯🇵 日本 02')?.tier, 'unknown')
    assert.equal(isSolidEvidence(scoredSingle.get('🇯🇵 日本 02')), false)
    assert.deepEqual(rankByEvidence(['🇯🇵 日本 02', 'Untested', '🇹🇼 台湾 02'], scoredSingle), [
      '🇹🇼 台湾 02',
      'Untested',
      '🇯🇵 日本 02'
    ])

    // 3) 2 outage episodes in 24h (or 3 in 72h) -> bad even with 30,000 clean routes
    const twoOutages = withTally(emptyEvidenceLedger(), NOON, '🇯🇵 日本 02', 30_000, 0)
    recordOutageEpisode(twoOutages, '🇯🇵 日本 02', NOON - 10 * HOUR)
    recordOutageEpisode(twoOutages, '🇯🇵 日本 02', NOON - 2 * HOUR)
    const twoEv = scoreNodeEvidence(twoOutages, NOON).get('🇯🇵 日本 02')
    assert.equal(twoEv?.tier, 'bad')
    assert.equal(twoEv?.outages24h, 2)
    assert.equal(twoEv?.outages72h, 2)

    // 4) Idempotent 60m bidirectional merge prevents double-counting live vs offline replay
    const addedDupBefore = recordOutageEpisode(twoOutages, '🇯🇵 日本 02', NOON - 2 * HOUR - 20 * 60_000)
    const addedDupAfter = recordOutageEpisode(twoOutages, '🇯🇵 日本 02', NOON - 2 * HOUR + 20 * 60_000)
    assert.equal(addedDupBefore, false)
    assert.equal(addedDupAfter, false)
    assert.equal(twoOutages.outageEpisodes['🇯🇵 日本 02'].length, 2)
  })

  it('prefers exactNode endpoint attribution over post-switch lastRoute and records pool-dead-eviction as outage episodes', () => {
    const ledger = ledgerOf(
      route(NOON, '🇺🇸 美国 02'),
      route(NOON + 1000, '🇯🇵 日本 V1'),
      // 1 秒后到达的迟到拨号失败明确指向 美国 02 端点 → 归因给 美国 02，绝不误伤已切入的 日本 V1
      {
        kind: 'failure',
        atMs: NOON + 2000,
        group: GROUP,
        connection: '198.18.0.1:61001>api2.cursor.sh',
        exactNode: '🇺🇸 美国 02'
      },
      // 稳定池三轮判死踢出 → 直接写入 outageEpisodes
      {
        kind: 'pool-dead-eviction',
        atMs: NOON + 10_000,
        nodes: ['🇯🇵 日本 02', '🇺🇸 美国 02']
      }
    )

    assert.deepEqual(ledger.days['2026-12-14'], {
      '🇺🇸 美国 02': [1, 1, 0],
      '🇯🇵 日本 V1': [1, 0, 0]
    })
    assert.deepEqual(ledger.outageEpisodes['🇯🇵 日本 02'], [NOON + 10_000])
    assert.deepEqual(ledger.outageEpisodes['🇺🇸 美国 02'], [NOON + 10_000])
  })

  it('exonerates isolated client disconnects on disconnect diag node=alive or peer=failed within 60s while preserving confirmed node=failed peer=alive and poolEvictions', () => {
    const aliveDiag = parseCursorAppLogLine(
      '2026-12-28T10:07:49.065Z [CursorStablePool]: [🎯 Cursor 主专用] disconnect diag on 日本-优化3: node=alive peer=none'
    )
    assert.deepEqual(aliveDiag, {
      kind: 'pool-disconnect-diag',
      atMs: Date.parse('2026-12-28T10:07:49.065Z'),
      node: '日本-优化3',
      group: GROUP,
      nodeAlive: true
    })
    const bothFailedDiag = parseCursorAppLogLine(
      '2026-12-28T10:20:20.000Z [CursorStablePool]: [🎯 Cursor 主专用] disconnect diag on 日本-优化3: node=failed peer=failed'
    )
    assert.equal(bothFailedDiag?.kind, 'pool-disconnect-diag')
    if (bothFailedDiag?.kind === 'pool-disconnect-diag') {
      assert.equal(bothFailedDiag.nodeAlive, false)
      assert.equal(bothFailedDiag.peerAlive, false)
    }
    const confirmedBadDiag = parseCursorAppLogLine(
      '2026-12-28T10:40:20.000Z [CursorStablePool]: [🎯 Cursor 主专用] disconnect diag on 坏节点A: node=failed peer=alive'
    )
    assert.equal(confirmedBadDiag?.kind, 'pool-disconnect-diag')
    if (confirmedBadDiag?.kind === 'pool-disconnect-diag') {
      assert.equal(confirmedBadDiag.nodeAlive, false)
      assert.equal(confirmedBadDiag.peerAlive, true)
    }

    const t1 = Date.parse('2026-12-28T10:07:06.356Z')
    const t2 = Date.parse('2026-12-28T10:20:00.000Z')
    const t3 = Date.parse('2026-12-28T10:40:00.000Z')
    const t4 = Date.parse('2026-12-28T11:00:00.000Z')
    const ledger = ledgerOf(
      // 1) 日本-优化3 两次孤立断连分别被 +42.7s node=alive 与 +20s peer=failed 免责 → clientDisconnects 清零、tally[1] 归零、绝不判 bad
      route(t1 - 60_000, '日本-优化3'),
      { kind: 'client-disconnect', atMs: t1, group: GROUP },
      aliveDiag!,
      route(t2 - 60_000, '日本-优化3'),
      { kind: 'client-disconnect', atMs: t2, group: GROUP },
      bothFailedDiag!,
      // 2) 坏节点A（已过 60s 切叶站稳期）被实测 node=failed peer=alive → 不免责，断连与失败计数完整保留；且超过 90s 的 node=alive 绝不跨免责早期事故
      route(t3 - 90_000, '坏节点A'),
      { kind: 'client-disconnect', atMs: t3, group: GROUP },
      confirmedBadDiag!,
      { kind: 'pool-disconnect-diag', atMs: t3 + 95_000, node: '坏节点A', group: GROUP, nodeAlive: true },
      // 3) 已有 poolEvictions（真实故障强切）绝不被同刻 node=alive 抹掉
      route(t4 - 10_000, '坏节点A'),
      { kind: 'pool-eviction', atMs: t4, node: '坏节点A', group: GROUP, degraded: true },
      { kind: 'pool-disconnect-diag', atMs: t4 + 10_000, node: '坏节点A', group: GROUP, nodeAlive: true },
      // 4) 慢探针排队至 +75s（<= 90s）仍能免责，且同步清零 lastNodeFailureAtMs，防止随后 60s 内纯探针强换被误升格为 10x 实损
      route(t4 + 5 * 60_000 - 90_000, '慢探针节点'),
      { kind: 'client-disconnect', atMs: t4 + 5 * 60_000, group: GROUP },
      { kind: 'pool-disconnect-diag', atMs: t4 + 5 * 60_000 + 75_000, node: '慢探针节点', group: GROUP, nodeAlive: true },
      { kind: 'pool-eviction', atMs: t4 + 5 * 60_000 + 80_000, node: '慢探针节点', group: GROUP }
    )

    assert.equal(ledger.clientDisconnects['日本-优化3'], undefined)
    assert.equal(ledger.days['2026-12-28']?.['日本-优化3']?.[1], 0)
    assert.equal(ledger.lastNodeFailureAtMs['日本-优化3'], undefined)
    assert.equal(ledger.clientDisconnects['慢探针节点'], undefined)
    assert.equal(ledger.lastNodeFailureAtMs['慢探针节点'], undefined)
    assert.equal(ledger.poolEvictions['慢探针节点'], undefined)
    assert.deepEqual(ledger.clientDisconnects['坏节点A'], [t3])
    assert.equal(ledger.days['2026-12-28']?.['坏节点A']?.[1], 1)
    assert.deepEqual(ledger.poolEvictions['坏节点A'], [t4])

    const scores = scoreNodeEvidence(ledger, t4 + 60_000)
    assert.notEqual(scores.get('日本-优化3')?.tier, 'bad')
    assert.equal(scores.get('日本-优化3')?.clientDisconnects24h, 0)
    assert.equal(scores.get('坏节点A')?.tier, 'bad')
  })
})
