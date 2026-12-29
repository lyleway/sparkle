import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  emptyEvidenceLedger,
  isHealthyReplacementEvidence,
  isSolidEvidence,
  openEventWindow,
  rankByEvidence,
  recordCursorLogEvent,
  scoreNodeEvidence
} from './cursorNodeEvidenceCore'
import { parseCursorAppLogLine, parseCursorLogLine } from './cursorNodeEvidenceParse'
import {
  buildProxyEndpointIndex,
  createProxyTransportOutageTracker
} from './proxyTransportOutageCore'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import {
  hasPotentialUnoccupiedTarget,
  planCursorPoolPinDedup,
  type GroupPinSnapshot
} from './cursorStablePoolCollisionCore'
import {
  countUdpPoolMembers,
  injectCursorStablePool,
  MAX_UDP_POOL_SEATS,
  originalNodeNameOf,
  poolNodeNameOf
} from './cursorStablePoolCore'
import {
  catalogOf,
  entry,
  livenessOf,
  membersOf,
  poolOf,
  run,
  START,
  worldOf
} from './cursorStablePoolMaintainerRig'
import {
  createCursorPoolHealthTracker,
  CURSOR_HEALTH_DIAL_BURST_WINDOW_MS,
  CURSOR_HEALTH_SETTLE_MS
} from './cursorStablePoolHealthCore'
import { createStablePoolPin } from './cursorStablePoolPin'
import {
  INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
  isFrequentDeadEvidence,
  splitConfirmedRetirePlans
} from './cursorStablePoolRetireCore'
import { markEvictionReload } from './cursorStablePoolState'

const DAY = 24 * 60 * 60_000
const NOW = Date.parse('2026-12-18T08:00:00.000Z')
const JP02 = '🇯🇵 日本 02'
const JPI2 = '🇯🇵 日本 I2'
const KRHY = '韩国KR-HY2'
const SG_BAD = '新加坡SG-A'

/**
 * 五层跨模块黄金不变量回归锁（严禁 mock 中间层）：
 * cursorStablePoolCore -> cursorStablePoolPin -> cursorStablePoolHealthCore -> cursorNodeEvidenceCore/Score -> cursorStablePoolRetireCore
 * 任何未来改动只要破坏下列任一底线，测试立即红灯，防止“改 A 坏 B”。
 */
describe('Cursor stable pool cross-module golden invariants', () => {
  it('Invariant 1: high-volume veteran with 2 brief blips in 10m (alive on reprobe) causes 0 switch and 0 eviction', async () => {
    const profile = {
      'proxy-groups': [
        { name: CURSOR_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] },
        { name: CURSOR_LATEST_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] },
        { name: CURSOR_3_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] }
      ]
    } as unknown as MihomoConfig
    injectCursorStablePool(profile, [
      { name: JP02, type: 'anytls', server: '1.1.1.1', port: 443 },
      { name: KRHY, type: 'hysteria2', server: '2.2.2.2', port: 443 },
      { name: JPI2, type: 'trojan', server: '3.3.3.3', port: 443 }
    ])
    const groups = profile['proxy-groups'] as Array<{
      name: string
      type: string
      proxies: string[]
    }>
    assert.equal(groups[0].type, 'select', 'Cursor groups must use single-arbitrator select')

    const active = poolNodeNameOf(JP02)
    const tracker = createCursorPoolHealthTracker()
    const settledStart = NOW - CURSOR_HEALTH_SETTLE_MS - 10_000
    tracker.observeActive(active, settledStart)

    let current = active
    let switches = 0
    const logs: string[] = []
    const pin = createStablePoolPin({
      loadGroup: async () => ({ now: current, all: groups[0].proxies }),
      select: async (n) => {
        current = n
        switches += 1
      },
      log: async (m) => {
        logs.push(m)
      }
    })

    // Reproduce 15:26 (4 concurrent fails in 3s) + 15:27 (5 concurrent fails 74s later)
    const verdicts = [
      tracker.recordDialFailure(NOW),
      tracker.recordDialFailure(NOW + 500),
      tracker.recordDialFailure(NOW + 1_500),
      tracker.recordDialFailure(NOW + 3_000),
      tracker.recordDialFailure(NOW + 74_000),
      tracker.recordDialFailure(NOW + 74_500),
      tracker.recordDialFailure(NOW + 75_000),
      tracker.recordDialFailure(NOW + 75_500),
      tracker.recordDialFailure(NOW + 76_000)
    ]
    assert.equal(
      verdicts.some((v) => v?.kind === 'degraded'),
      false,
      'two 2-3s bursts must never trigger blind degraded switch'
    )
    assert.equal(verdicts.filter((v) => v?.kind === 'probe-now').length, 2)

    // Alignment controller never probes, switches, or logs on valid active node
    await pin.pollOnce()
    await pin.pollOnce()
    assert.equal(current, active)
    assert.equal(switches, 0)
    assert.equal(logs.length, 0)
  })

  it('Invariant 2: low-upperBound veteran (<=0.5%) is never falsely retired by 72h eviction count alone', () => {
    const ledger = emptyEvidenceLedger()
    const win = openEventWindow(ledger, NOW)
    // 20,000 routes across 3 days with only 10 failures (~0.05%) + 5 historical evictions > SOLID_MAX_EVICTIONS_72H
    for (let d = 2; d >= 0; d -= 1) {
      const base = NOW - d * DAY - 60_000
      for (let i = 0; i < 4000; i += 1) {
        recordCursorLogEvent(
          ledger,
          {
            kind: 'route',
            atMs: base + i,
            group: CURSOR_DEDICATED_GROUP_NAME,
            leaf: poolNodeNameOf(JP02)
          },
          win
        )
      }
    }
    for (let i = 0; i < 5; i += 1) {
      recordCursorLogEvent(
        ledger,
        {
          kind: 'pool-eviction',
          atMs: NOW - (i + 1) * 10 * 60 * 60_000,
          group: CURSOR_DEDICATED_GROUP_NAME,
          node: JP02
        },
        win
      )
    }
    const ev = scoreNodeEvidence(ledger, NOW).get(JP02)
    assert.ok(ev)
    assert.ok(ev.upperBound <= 0.005, `expected veteran upperBound <= 0.5%, got ${ev.upperBound}`)
    assert.equal(
      isFrequentDeadEvidence(ev),
      false,
      'low-upperBound veteran must not be retired by historical 72h eviction count'
    )
  })

  it('Invariant 3: genuinely dead or 3-burst degraded node fails over immediately to healthy unoccupied seat, skipping bad seats', async () => {
    const ledger = emptyEvidenceLedger()
    const win = openEventWindow(ledger, NOW)
    // Mark JPI2 as bad in evidence ledger
    for (let i = 0; i < 100; i += 1) {
      recordCursorLogEvent(
        ledger,
        {
          kind: 'route',
          atMs: NOW - 3600_000 + i * 100,
          group: CURSOR_DEDICATED_GROUP_NAME,
          leaf: poolNodeNameOf(JPI2)
        },
        win
      )
    }
    for (let i = 0; i < 6; i += 1) {
      const t = NOW - 1800_000 + i * 40_000
      recordCursorLogEvent(
        ledger,
        {
          kind: 'route',
          atMs: t - 1_000,
          group: CURSOR_DEDICATED_GROUP_NAME,
          leaf: poolNodeNameOf(JPI2)
        },
        win
      )
      recordCursorLogEvent(
        ledger,
        {
          kind: 'failure',
          atMs: t,
          group: CURSOR_DEDICATED_GROUP_NAME,
          connection: `198.18.0.1:${50000 + i}>api2.cursor.sh`
        },
        win
      )
    }
    const scored = scoreNodeEvidence(ledger, NOW)
    const degradedNames = new Set(
      [...scored.entries()].filter(([, e]) => isFrequentDeadEvidence(e)).map(([name]) => name)
    )
    assert.equal(degradedNames.has(JPI2), true)

    const tracker = createCursorPoolHealthTracker()
    const settledStart = NOW - CURSOR_HEALTH_SETTLE_MS - 10_000
    tracker.observeActive(poolNodeNameOf(JP02), settledStart)

    // 3 distinct 15s dial-failure bursts with >= 6 total raw failures within 120s -> degraded!
    assert.equal(tracker.recordDialFailure(NOW), undefined)
    assert.equal(tracker.recordDialFailure(NOW + 200)?.kind, 'probe-now')
    const b2 = NOW + CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000
    assert.equal(tracker.recordDialFailure(b2), undefined)
    assert.equal(tracker.recordDialFailure(b2 + 200)?.kind, 'probe-now')
    const b3 = NOW + (CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000) * 2
    assert.equal(tracker.recordDialFailure(b3), undefined)
    const verdict = tracker.recordDialFailure(b3 + 200)
    assert.equal(verdict?.kind, 'degraded')

    // Even though JPI2 sits before KRHY in all[], replacement picker skips bad JPI2 and picks healthy KRHY
    const order = tracker.pickReplacements(
      [poolNodeNameOf(JP02), poolNodeNameOf(JPI2), poolNodeNameOf(KRHY)],
      poolNodeNameOf(JP02),
      NOW + 40_000,
      new Set(),
      degradedNames
    )
    assert.equal(order[0], poolNodeNameOf(KRHY))
  })

  it('Invariant 4: corroborated short-lived frequent-dead bad node is accurately retired while uncorroborated probe-only evictions incur zero blame', () => {
    const ledger = emptyEvidenceLedger()
    const win = openEventWindow(ledger, NOW)
    const line1 =
      '2026-12-18T06:00:00.000Z [CursorStablePool]: [🎯 Cursor 3 专用] pinned 新加坡SG-A'
    const line2 =
      '2026-12-18T06:10:00.000Z [CursorStablePool]: [🎯 Cursor 3 专用] pin lost on 新加坡SG-A, confirmed dead; switched to 韩国KR-HY2'
    const line3 =
      '2026-12-18T07:00:00.000Z [CursorStablePool]: [🎯 Cursor 3 专用] pinned 新加坡SG-A'
    const line4 =
      '2026-12-18T07:15:00.000Z [CursorStablePool]: [🎯 Cursor 3 专用] pin lost on 新加坡SG-A, confirmed dead; switched to 韩国KR-HY2'

    // 真实故障佐证的两次短命死亡必须精准退役
    const events = [
      parseCursorAppLogLine(line1)!,
      {
        kind: 'route' as const,
        atMs: Date.parse('2026-12-18T06:09:40.000Z'),
        group: CURSOR_3_DEDICATED_GROUP_NAME,
        leaf: poolNodeNameOf(SG_BAD)
      },
      {
        kind: 'failure' as const,
        atMs: Date.parse('2026-12-18T06:09:50.000Z'),
        group: CURSOR_3_DEDICATED_GROUP_NAME,
        connection: '198.18.0.1:50001>api2.cursor.sh'
      },
      parseCursorAppLogLine(line2)!,
      parseCursorAppLogLine(line3)!,
      {
        kind: 'client-disconnect' as const,
        atMs: Date.parse('2026-12-18T07:14:55.000Z'),
        group: CURSOR_3_DEDICATED_GROUP_NAME
      },
      parseCursorAppLogLine(line4)!
    ]
    for (const event of events) {
      recordCursorLogEvent(ledger, event, win)
    }

    const parsedSwitch = parseCursorAppLogLine(line2)
    assert.equal(parsedSwitch?.kind, 'pool-eviction')
    if (parsedSwitch?.kind === 'pool-eviction') {
      assert.equal(parsedSwitch.node, SG_BAD)
      assert.equal(parsedSwitch.nextNode, KRHY)
      assert.equal(parsedSwitch.confirmedDead, true)
    }

    const ev = scoreNodeEvidence(ledger, NOW).get(SG_BAD)
    assert.ok(ev)
    assert.equal(ev.evictions24h, 2)
    assert.equal(ev.tier, 'bad')
    assert.equal(isFrequentDeadEvidence(ev), true)

    // 无真实断连/拨号故障佐证的纯探针/未佐证 dial-burst 切换绝不污蔑或淘汰健康节点
    const dialBurstLine1 =
      '2026-12-18T06:10:00.000Z [CursorStablePool]: [🎯 Cursor 3 专用] dial-burst switch 新加坡SG-A -> 韩国KR-HY2 (dial-burst, count=2)'
    const dialBurstLine2 =
      '2026-12-18T07:15:00.000Z [CursorStablePool]: [🎯 Cursor 3 专用] dial-burst switch 新加坡SG-A -> 韩国KR-HY2 (dial-burst, count=2)'
    const probeOnlyLedger = emptyEvidenceLedger()
    const probeWin = openEventWindow(probeOnlyLedger, NOW)
    for (const line of [line1, line2, line3, line4]) {
      recordCursorLogEvent(probeOnlyLedger, parseCursorAppLogLine(line)!, probeWin)
    }
    const probeOnlyEv = scoreNodeEvidence(probeOnlyLedger, NOW).get(SG_BAD)
    assert.equal(probeOnlyEv, undefined)
    assert.equal(isFrequentDeadEvidence(probeOnlyEv), false)

    const uncorroboratedBurstLedger = emptyEvidenceLedger()
    const burstWin = openEventWindow(uncorroboratedBurstLedger, NOW)
    for (const line of [line1, dialBurstLine1, line3, dialBurstLine2]) {
      recordCursorLogEvent(uncorroboratedBurstLedger, parseCursorAppLogLine(line)!, burstWin)
    }
    assert.equal(scoreNodeEvidence(uncorroboratedBurstLedger, NOW).get(SG_BAD), undefined)
    assert.equal(
      isFrequentDeadEvidence(scoreNodeEvidence(uncorroboratedBurstLedger, NOW).get(SG_BAD)),
      false
    )
  })

  it('Invariant 5: real long-stream losses unify at 24h>=2 or 72h>=3 regardless of short-connection upperBound, while sparing single incidents, 60h-spaced veterans, and lingering pre-eviction sockets', () => {
    // 1) 30k 路由低上界老节点 72h 内 3 次孤立真实断连（ub ≈ 0.03% <= 0.5%）→ 无视短连接分母，直接 bad 淘汰并禁入 72h
    const veteranThreeDisc = emptyEvidenceLedger()
    veteranThreeDisc.days['2026-12-17'] = { [KRHY]: [30_000, 3, 0] }
    veteranThreeDisc.clientDisconnects[KRHY] = [
      NOW - 50 * 3600_000,
      NOW - 26 * 3600_000,
      NOW - 2 * 3600_000
    ]
    const vetThreeEv = scoreNodeEvidence(veteranThreeDisc, NOW).get(KRHY)
    assert.ok(vetThreeEv)
    assert.equal(vetThreeEv.clientDisconnects72h, 3)
    assert.ok(vetThreeEv.upperBound <= 0.005)
    assert.equal(vetThreeEv.tier, 'bad')
    assert.equal(isFrequentDeadEvidence(vetThreeEv), true)

    // 2) 30k 路由低上界老节点 72h 内仅 2 次且间隔 >24h（长跑劳模）→ 不误杀为 bad
    const veteranTwoDisc = emptyEvidenceLedger()
    veteranTwoDisc.days['2026-12-17'] = { [KRHY]: [30_000, 2, 0] }
    veteranTwoDisc.clientDisconnects[KRHY] = [NOW - 50 * 3600_000, NOW - 2 * 3600_000]
    const vetTwoEv = scoreNodeEvidence(veteranTwoDisc, NOW).get(KRHY)
    assert.ok(vetTwoEv)
    assert.equal(vetTwoEv.clientDisconnects72h, 2)
    assert.ok(vetTwoEv.upperBound <= 0.005)
    assert.equal(vetTwoEv.tier, 'unknown')
    assert.equal(isFrequentDeadEvidence(vetTwoEv), false)

    // 3) 24h 内 1 次真实故障强切 + 1 次孤立断连（ub <= 0.5%，无视在位时长）→ 直接判 bad 淘汰并禁入
    const twoIn24h = emptyEvidenceLedger()
    twoIn24h.days['2026-12-18'] = { [JP02]: [10_000, 2, 1] }
    twoIn24h.poolEvictions[JP02] = [NOW - 2 * 3600_000]
    twoIn24h.clientDisconnects[JP02] = [NOW - 18 * 3600_000]
    const twoIn24hEv = scoreNodeEvidence(twoIn24h, NOW).get(JP02)
    assert.ok(twoIn24hEv)
    assert.ok(twoIn24hEv.upperBound <= 0.005)
    assert.equal(twoIn24hEv.tier, 'bad')
    assert.equal(isFrequentDeadEvidence(twoIn24hEv), true)

    // 4) 72h 仅 1 次真实强切（含 10 分钟后同事故强切前老连接断流）→ 归并成 1 次，不双记、不误杀
    const singlePlusLingering = emptyEvidenceLedger()
    const win = openEventWindow(singlePlusLingering, NOW)
    const evAt = NOW - 2 * 3600_000
    recordCursorLogEvent(
      singlePlusLingering,
      { kind: 'route', atMs: evAt - 18 * 60_000, group: CURSOR_DEDICATED_GROUP_NAME, leaf: poolNodeNameOf(JP02) },
      win
    )
    recordCursorLogEvent(
      singlePlusLingering,
      { kind: 'pool-eviction', atMs: evAt, group: CURSOR_DEDICATED_GROUP_NAME, node: JP02, nextNode: KRHY, degraded: true },
      win
    )
    recordCursorLogEvent(
      singlePlusLingering,
      {
        kind: 'client-disconnect',
        atMs: evAt + 10 * 60_000 + 13_000,
        group: CURSOR_DEDICATED_GROUP_NAME,
        bornAtMs: evAt - 17 * 60_000
      },
      win
    )
    const singleEv = scoreNodeEvidence(singlePlusLingering, NOW).get(JP02)
    assert.equal(singleEv?.evictions24h, 1)
    assert.equal(singleEv?.clientDisconnects24h, 0)
    assert.equal(isFrequentDeadEvidence(singleEv), false)
  })

  it('Invariant 6: UDP seats never exceed MAX_UDP_POOL_SEATS when healthy TCP candidates exist, and drifted 3-UDP pools auto-converge to <=1 UDP', async () => {
    const failingTcp = Array.from({ length: 10 }, (_, i) => `坏TCP-${i + 1}`)
    const catalog = catalogOf(
      entry('日本JP-HY2', 'jp.mjhy2.com', 'hysteria2'),
      entry('韩国KR-HY2', 'kr.mjhy2.com', 'hysteria2'),
      entry('日本 01', 'jp.yydzx.xyz', 'hysteria2'),
      entry('新加坡 V2', '123.117.152.203', 'trojan'),
      entry('日本 V1', '56.155.4.204', 'trojan'),
      ...failingTcp.map((name, i) => entry(name, `bad-tcp-${i + 1}.example.com`, 'trojan')),
      entry('台湾 02', 'tw.tls.yytls.top', 'anytls'),
      entry('韩国 02', 'kr.tls.yytls.top', 'anytls'),
      entry('新加坡 02', 'sg.tls.yytls.top', 'anytls')
    )
    const byName = new Map(catalog.entries.map((item) => [item.candidate.name, item.candidate]))
    const udpCountOf = (names: readonly string[]): number =>
      countUdpPoolMembers(names.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : [])))

    // Part A: 补位面对 >8 个失效 TCP，仍跳过排第 1 的 UDP，取第 11 个健康 TCP，UDP 席位恒 ≤ MAX_UDP_POOL_SEATS
    const refillWorld = worldOf({
      catalog,
      ranked: ['日本 01', '韩国KR-HY2', ...failingTcp, '台湾 02', '韩国 02', '新加坡 02'],
      failing: new Set(failingTcp),
      stored: poolOf(['日本JP-HY2', '新加坡 V2', '日本 V1', '韩国 02', '新加坡 02']),
      livenessProbe: livenessOf({
        '日本JP-HY2': true,
        '新加坡 V2': true,
        '日本 V1': true,
        '韩国 02': true,
        '新加坡 02': true
      })
    })
    await run(refillWorld)
    assert.equal(udpCountOf(membersOf(refillWorld)), MAX_UDP_POOL_SEATS)
    assert.equal(membersOf(refillWorld).includes('台湾 02'), true)

    // Part B: 线上漂移成 3 UDP + 3 TCP 的存量池自动收敛至 <=1 UDP + >=5 TCP（不触碰活跃受保护节点）
    const driftedWorld = worldOf({
      catalog,
      ranked: ['韩国 02', '新加坡 02'],
      stored: poolOf(['日本JP-HY2', '韩国KR-HY2', '台湾 02', '新加坡 V2', '日本 01', '日本 V1']),
      livenessProbe: livenessOf({
        '日本JP-HY2': true,
        '韩国KR-HY2': true,
        '台湾 02': true,
        '新加坡 V2': true,
        '日本 01': true,
        '日本 V1': true
      }),
      evidence: new Map([
        ['新加坡 V2', { tier: 'proven', failureRate: 0, upperBound: 0.001, attempts: 5000 }]
      ]),
      protectedMembers: new Set(['日本JP-HY2'])
    })
    await run(driftedWorld)
    assert.equal(udpCountOf(membersOf(driftedWorld)), MAX_UDP_POOL_SEATS)
    assert.equal(
      membersOf(driftedWorld).includes('日本JP-HY2'),
      true,
      'active protected UDP stays intact'
    )
  })

  it('Invariant 7: end-to-end closed-loop convergence breaks Pin<->Retire deadlock to 0 bad seats, <=1 UDP, 6 full seats, and 0 oscillation', async () => {
    // 复现 2026-12-22 真实盘面：3 UDP + 3 TCP，主组钉在 bad 日本JP-HY2、Cursor 3 钉在 bad 韩国KR-HY2、Latest 钉在 proven 新加坡 V2
    const ledger = emptyEvidenceLedger()
    const win = openEventWindow(ledger, NOW)
    ledger.days['2026-12-18'] = {
      '日本JP-HY2': [4000, 2, 1],
      '韩国KR-HY2': [12_000, 3, 1],
      '新加坡 V2': [6000, 0, 0],
      '日本 V1': [3500, 1, 1]
    }
    ledger.poolEvictions['日本JP-HY2'] = [NOW - 5 * 3600_000]
    ledger.clientDisconnects['日本JP-HY2'] = [NOW - 18 * 3600_000]
    ledger.poolEvictions['韩国KR-HY2'] = [NOW - 5 * 3600_000]
    ledger.clientDisconnects['韩国KR-HY2'] = [NOW - 18 * 3600_000, NOW - 17 * 3600_000]
    // 日本 V1 只有 1 次强切 + 10 分钟后滞留老连接断流（不得双记成 bad）
    const v1EvAt = NOW - 3 * 3600_000
    recordCursorLogEvent(
      ledger,
      { kind: 'route', atMs: v1EvAt - 18 * 60_000, group: CURSOR_DEDICATED_GROUP_NAME, leaf: poolNodeNameOf('日本 V1') },
      win
    )
    recordCursorLogEvent(
      ledger,
      { kind: 'pool-eviction', atMs: v1EvAt, group: CURSOR_DEDICATED_GROUP_NAME, node: '日本 V1', nextNode: '日本JP-HY2', degraded: true },
      win
    )
    recordCursorLogEvent(
      ledger,
      { kind: 'client-disconnect', atMs: v1EvAt + 10 * 60_000, group: CURSOR_DEDICATED_GROUP_NAME, bornAtMs: v1EvAt - 17 * 60_000 },
      win
    )

    const evidence = scoreNodeEvidence(ledger, NOW)
    assert.equal(evidence.get('日本JP-HY2')?.tier, 'bad')
    assert.equal(evidence.get('韩国KR-HY2')?.tier, 'bad')
    assert.equal(evidence.get('日本 V1')?.tier, 'unknown', 'single outage + lingering socket must not misban 日本 V1')

    const catalog = catalogOf(
      entry('日本JP-HY2', 'u1.example.com', 'hysteria2'),
      entry('韩国KR-HY2', 'u2.example.com', 'hysteria2'),
      entry('台湾 02', 'tw02.example.com', 'anytls'),
      entry('新加坡 V2', 'sgv2.example.com', 'trojan'),
      entry('日本 01', 'u3.example.com', 'hysteria2'),
      entry('日本 V1', 'jpv1.example.com', 'trojan'),
      entry('韩国 02', 'kr02.example.com', 'anytls'),
      entry('新加坡 02', 'sg02.example.com', 'anytls'),
      entry('德国 01', 'de01.example.com', 'trojan')
    )
    const byName = new Map(catalog.entries.map((item) => [item.candidate.name, item.candidate]))
    const udpCountOf = (names: readonly string[]): number =>
      countUdpPoolMembers(names.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : [])))

    // 模拟 3 组真实选路状态 + 耦合的 Pin 疏散 + Maintainer 淘汰闭环
    const groupPins: Record<string, string> = {
      [CURSOR_DEDICATED_GROUP_NAME]: poolNodeNameOf('日本JP-HY2'),
      [CURSOR_LATEST_DEDICATED_GROUP_NAME]: poolNodeNameOf('新加坡 V2'),
      [CURSOR_3_DEDICATED_GROUP_NAME]: poolNodeNameOf('韩国KR-HY2')
    }
    const world = worldOf({
      catalog,
      ranked: ['韩国 02', '新加坡 02', '德国 01'],
      stored: markEvictionReload(
        poolOf(['日本JP-HY2', '韩国KR-HY2', '台湾 02', '新加坡 V2', '日本 01', '日本 V1']),
        START
      ),
      nowMs: START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
      livenessProbe: livenessOf({
        '日本JP-HY2': true,
        '韩国KR-HY2': true,
        '台湾 02': true,
        '新加坡 V2': true,
        '日本 01': true,
        '日本 V1': true
      }),
      evidence,
      protectedMembers: () => {
        const set = new Set<string>()
        for (const pin of Object.values(groupPins)) {
          const orig = originalNodeNameOf(pin)
          if (orig) set.add(orig)
        }
        return set
      }
    })

    const alignPins = (): number => {
      const all = membersOf(world).map(poolNodeNameOf)
      const isAvoided = (node: string): boolean => {
        const orig = originalNodeNameOf(node)
        return orig !== undefined && isFrequentDeadEvidence(evidence.get(orig))
      }
      const snaps: GroupPinSnapshot[] = CURSOR_DEDICATED_GROUP_NAMES.map((group) => ({
        group,
        fixed: groupPins[group],
        all
      }))
      if (!hasPotentialUnoccupiedTarget(snaps, isAvoided)) {
        return 0
      }
      const moves = planCursorPoolPinDedup(snaps, (n) => !isAvoided(n), evidence, { isAvoided })
      for (const m of moves) {
        groupPins[m.group] = m.to
      }
      return moves.length
    }

    // Tick 1：证据刷新后立刻无损疏散 → 随后同轮维护一次重载清退全部 bad（日本JP-HY2 + 韩国KR-HY2）
    const evacuated = alignPins()
    assert.equal(evacuated, 2, 'both groups on bad seats evacuate immediately')
    for (const pin of Object.values(groupPins)) {
      assert.equal(isFrequentDeadEvidence(evidence.get(originalNodeNameOf(pin) ?? '')), false)
    }
    const tick1 = await run(world)
    assert.equal(tick1.changed, true)
    assert.equal(world.applied.length, 1, 'all bad and excess UDP seats converge in 1 reload')
    assert.equal(membersOf(world).length, 6)
    assert.equal(
      membersOf(world).filter((n) => isFrequentDeadEvidence(evidence.get(n))).length,
      0,
      '0 bad seats remain after single reload'
    )
    assert.ok(udpCountOf(membersOf(world)) <= MAX_UDP_POOL_SEATS, 'UDP seats converge to <= 1')
    assert.equal(membersOf(world).includes('日本 V1'), true, 'spares single-incident 日本 V1')

    // Tick 2..11：后续 10 轮稳态 0 迁徙、0 重载、0 震荡
    world.livenessProbe = livenessOf(Object.fromEntries(membersOf(world).map((n) => [n, true])))
    for (let i = 0; i < 10; i += 1) {
      world.nowMs += 30 * 60_000
      assert.equal(alignPins(), 0, `tick ${i + 2}: 0 pin moves in steady state`)
      const steady = await run(world)
      assert.equal(steady.changed, false, `tick ${i + 2}: 0 pool reloads in steady state`)
    }
    assert.equal(world.applied.length, 1)
  })

  it('Invariant 8: concurrent active-protection recheck never lets retirement increase UDP seats past MAX_UDP_POOL_SEATS', () => {
    const catalog = catalogOf(
      entry('U1', 'u1.example.com', 'hysteria2'),
      entry('T1', 't1.example.com', 'trojan'),
      entry('T2', 't2.example.com', 'trojan'),
      entry('T3', 't3.example.com', 'trojan'),
      entry('T4', 't4.example.com', 'trojan'),
      entry('T5', 't5.example.com', 'trojan'),
      entry('T6', 't6.example.com', 'trojan'),
      entry('U2', 'u2.example.com', 'hysteria2')
    )
    const byName = new Map(catalog.entries.map((item) => [item.candidate.name, item.candidate]))
    const state = poolOf(['U1', 'T1', 'T2', 'T3', 'T4', 'T5'])
    const planned = [
      {
        target: { name: 'T1', reason: 'degraded' as const, tier: 'bad' as const, evictions24h: 2, evictions72h: 2, clientDisconnects24h: 0, clientDisconnects72h: 0 },
        replacement: 'U2',
        detail: 'udp-fallback'
      },
      {
        target: { name: 'U1', reason: 'degraded' as const, tier: 'bad' as const, evictions24h: 2, evictions72h: 2, clientDisconnects24h: 0, clientDisconnects72h: 0 },
        replacement: 'T6',
        detail: 'tcp'
      }
    ]
    for (const protectedSubset of [[], ['U1'], ['T1'], ['U1', 'T1']]) {
      const { confirmed } = splitConfirmedRetirePlans(planned, new Set(protectedSubset), {
        state,
        candidateByName: byName
      })
      const removed = new Set(confirmed.map((c) => c.target.name))
      const finalNames = [
        ...state.members.map((m) => m.name).filter((n) => !removed.has(n)),
        ...confirmed.map((c) => c.replacement)
      ]
      const finalUdp = countUdpPoolMembers(finalNames.map((n) => byName.get(n)!))
      assert.ok(
        finalUdp <= MAX_UDP_POOL_SEATS,
        `protected=${JSON.stringify(protectedSubset)} produced ${finalUdp} UDP seats`
      )
    }
  })

  it('Invariant 9: 7-day real-world transport health replay catches multi-wave outages, holds 24h burst bans, preserves exactNode attribution, isolates single-port failures, and suppresses ISP-wide jitter', () => {
    const HOUR = 60 * 60_000
    const MIN = 60_000
    const index = buildProxyEndpointIndex([
      { name: '🇯🇵 日本 02', server: 'jp.tls.yytls.top', port: 27004 },
      { name: '🇺🇸 美国 02', server: 'us.tls.yytls.top', port: 27001 },
      { name: '🇹🇼 台湾 02', server: 'tw.tls.yytls.top', port: 27005 },
      { name: '🇯🇵 日本 V1', server: '56.155.4.204', port: 12001 }
    ])

    // Scenario 1: 🇯🇵 日本 02 跨非 Cursor 组（自动选择 / Google）多波宕机：
    //   第 1 波立刻降到 Bucket 3（退出 Bucket 0/1）；第 2 波直接判 bad 并禁入，零等 12:44 误入池
    const ledger = emptyEvidenceLedger()
    const win = openEventWindow(ledger, NOW)
    const tracker = createProxyTransportOutageTracker()
    ledger.days['2026-12-18'] = {
      '🇯🇵 日本 02': [30_000, 0, 0],
      '🇺🇸 美国 02': [5000, 2, 2],
      '🇹🇼 台湾 02': [6000, 0, 0],
      '🇯🇵 日本 V1': [4000, 1, 1]
    }
    const pushWave = (startMs: number, group: string, err: string, basePort: number): void => {
      for (let m = 0; m < 3; m += 1) {
        for (let c = 0; c < 2; c += 1) {
          const line = `time="${new Date(startMs + m * MIN + c * 1000).toISOString()}" level=warning msg="[TCP] dial ${group} (match Match) 198.18.0.1:${basePort + m * 10 + c}(Chrome) --> www.google.com:443 error: ${err}"`
          const ev = parseCursorLogLine(line, index)
          if (ev) {
            recordCursorLogEvent(ledger, ev, win, tracker)
          }
        }
      }
    }
    pushWave(NOW - 10 * HOUR, '🔍 Google', 'jp.tls.yytls.top:27004 connect error: context deadline exceeded', 50100)
    const afterWave1 = scoreNodeEvidence(ledger, NOW)
    assert.equal(afterWave1.get('🇯🇵 日本 02')?.tier, 'unknown')
    assert.equal(isSolidEvidence(afterWave1.get('🇯🇵 日本 02')), false, 'single outage demotes out of Bucket 0/1')
    assert.equal(isHealthyReplacementEvidence(afterWave1.get('🇯🇵 日本 02')), false)
    assert.deepEqual(rankByEvidence(['🇯🇵 日本 02', '🇹🇼 台湾 02'], afterWave1), ['🇹🇼 台湾 02', '🇯🇵 日本 02'])

    pushWave(NOW - 4 * HOUR, '自动选择', 'jp.tls.yytls.top:27004 connect error: context deadline exceeded', 50200)
    const afterWave2 = scoreNodeEvidence(ledger, NOW)
    assert.equal(afterWave2.get('🇯🇵 日本 02')?.tier, 'bad')
    assert.equal(afterWave2.get('🇯🇵 日本 02')?.outages24h, 2)
    assert.equal(rankByEvidence(['🇯🇵 日本 02', '🇹🇼 台湾 02'], afterWave2).includes('🇯🇵 日本 02'), false)

    // Scenario 2: 🇺🇸 美国 02 24h 最低冷却锁（T-25h & T-6.6h -> 仍维持 bad，修复 6.6h 提前假释）+ 切后 1s 端点优先归因不误伤 🇯🇵 日本 V1
    ledger.poolEvictions['🇺🇸 美国 02'] = [NOW - 25 * HOUR, NOW - 6.6 * HOUR]
    recordCursorLogEvent(
      ledger,
      { kind: 'route', atMs: NOW - 30 * MIN, group: CURSOR_DEDICATED_GROUP_NAME, leaf: poolNodeNameOf('🇺🇸 美国 02') },
      win,
      tracker
    )
    recordCursorLogEvent(
      ledger,
      { kind: 'route', atMs: NOW - 30 * MIN + 1000, group: CURSOR_DEDICATED_GROUP_NAME, leaf: poolNodeNameOf('🇯🇵 日本 V1') },
      win,
      tracker
    )
    const lateUsFail = parseCursorLogLine(
      `time="${new Date(NOW - 30 * MIN + 2000).toISOString()}" level=warning msg="[TCP] dial ${CURSOR_DEDICATED_GROUP_NAME} (match Match) 198.18.0.1:50301(Cursor) --> api2.cursor.sh:443 error: failed to create session: dial tcp us.tls.yytls.top:27001: i/o timeout"`,
      index
    )
    assert.ok(lateUsFail)
    recordCursorLogEvent(ledger, lateUsFail, win, tracker)
    assert.equal(ledger.days['2026-12-18']['🇯🇵 日本 V1'][1], 1, 'successor 日本 V1 takes zero blame for late 美国 02 timeout')
    assert.equal(scoreNodeEvidence(ledger, NOW).get('🇺🇸 美国 02')?.tier, 'bad')

    // Scenario 3: 🇯🇵 日本 V1 1 次业务强切 + 1 次宕机波段 -> 两维独立绝不相加成 bad
    ledger.poolEvictions['🇯🇵 日本 V1'] = [NOW - 3 * HOUR]
    ledger.outageEpisodes['🇯🇵 日本 V1'] = [NOW - 2 * HOUR]
    assert.equal(scoreNodeEvidence(ledger, NOW).get('🇯🇵 日本 V1')?.tier, 'unknown')

    // Scenario 4 & 5: 单端口 connection refused 不熔断物理入口（保护 🇹🇼 台湾 02）；双端口同挂熔断 5m；60s >=3 不同 endpointHost 联动豁免
    const hostTracker = createProxyTransportOutageTracker()
    for (let i = 0; i < 6; i += 1) {
      hostTracker.recordFailure({
        atMs: NOW + i * 1000,
        group: '自动选择',
        connection: `198.18.0.1:${51000 + i}>a.com`,
        endpointHost: '18.167.96.56',
        endpointPort: 27005,
        node: '🇹🇼 台湾 02',
        configuredServer: 'tw.tls.yytls.top'
      })
    }
    assert.equal(hostTracker.isHostCircuitOpen('18.167.96.56', NOW + 10_000), false)
    hostTracker.recordFailure({
      atMs: NOW + 12_000,
      group: '自动选择',
      connection: '198.18.0.1:51099>a.com',
      endpointHost: '18.167.96.56',
      endpointPort: 27004,
      node: '🇯🇵 日本 02',
      configuredServer: 'jp.tls.yytls.top'
    })
    assert.equal(hostTracker.isHostCircuitOpen('18.167.96.56', NOW + 15_000), true)

    const ispTracker = createProxyTransportOutageTracker()
    ispTracker.recordFailure({
      atMs: NOW,
      group: '自动选择',
      connection: '198.18.0.1:52001>a.com',
      endpointHost: '1.1.1.1',
      endpointPort: 27001,
      node: 'A'
    })
    ispTracker.recordFailure({
      atMs: NOW + 5_000,
      group: '自动选择',
      connection: '198.18.0.1:52002>a.com',
      endpointHost: '2.2.2.2',
      endpointPort: 27002,
      node: 'B'
    })
    const suppressed = ispTracker.recordFailure({
      atMs: NOW + 10_000,
      group: '自动选择',
      connection: '198.18.0.1:52003>a.com',
      endpointHost: '3.3.3.3',
      endpointPort: 27003,
      node: 'C'
    })
    assert.equal(suppressed.episodeTriggered, undefined)
    assert.equal(suppressed.hostCircuitOpened, undefined)
  })

  it('Invariant 10: disconnect diag node=alive spares healthy TCP veterans, clean zero-loss TCP always beats untested UDP, and drifted 5-UDP pools converge back to 5 TCP + 1 UDP with 3/3 groups on distinct TCP', async () => {
    // 1) 底线 2：实盘 2026-12-28 日本-优化3 被 +42.7s disconnect diag node=alive 实测免责，绝不冤判 bad
    const ledger = emptyEvidenceLedger()
    const win = openEventWindow(ledger, NOW)
    const dayKey = new Date(NOW).toISOString().slice(0, 10)
    const oldDayKey = new Date(NOW - 5 * DAY).toISOString().slice(0, 10)
    // 近 3 天零故障，仅 5 天前有少量历史拨号失败（还原实盘 14 个零 72h 实损干净老牌 TCP 被误排成 Bucket 3 的真实场景）
    ledger.days[oldDayKey] = {
      '新加坡-优化3': [2440, 10, 0], // 0.41% 失败率（Bucket 3 干净 TCP）
      '美国USLA-A': [930, 10, 0], // 1.06% 失败率（Bucket 3 干净 TCP）
      '加拿大-优化2': [209, 3, 0], // 1.42% 失败率（Bucket 3 干净 TCP）
      '韩国 02': [288, 7, 0], // 2.37% 失败率（Bucket 3 干净 TCP）
      '坏Bucket3-高失败': [100, 12, 0] // 非 bad（>3 天前）但 10.7% 失败率 > 5%，绝不放行
    }
    ledger.days[dayKey] = {
      '日本-优化3': [5800, 12, 0],
      '坏Bucket3-有宕机': [2000, 0, 0] // 有 1 次 72h 宕机，绝不放行
    }
    ledger.outageEpisodes['坏Bucket3-有宕机'] = [NOW - 2 * 60 * 60_000]
    const d1 = NOW - 6 * 60 * 60_000
    const d2 = NOW - 2 * 60 * 60_000
    for (const ev of [
      { kind: 'route' as const, atMs: d1 - 60_000, group: CURSOR_DEDICATED_GROUP_NAME, leaf: poolNodeNameOf('日本-优化3') },
      { kind: 'client-disconnect' as const, atMs: d1, group: CURSOR_DEDICATED_GROUP_NAME },
      parseCursorAppLogLine(`${new Date(d1 + 42_709).toISOString()} [CursorStablePool]: [🎯 Cursor 主专用] disconnect diag on 日本-优化3: node=alive peer=none`)!,
      { kind: 'route' as const, atMs: d2 - 60_000, group: CURSOR_DEDICATED_GROUP_NAME, leaf: poolNodeNameOf('日本-优化3') },
      { kind: 'client-disconnect' as const, atMs: d2, group: CURSOR_DEDICATED_GROUP_NAME },
      parseCursorAppLogLine(`${new Date(d2 + 18_000).toISOString()} [CursorStablePool]: [🎯 Cursor 主专用] disconnect diag on 日本-优化3: node=failed peer=failed`)!
    ]) {
      recordCursorLogEvent(ledger, ev, win)
    }
    const evidence = scoreNodeEvidence(ledger, NOW)
    assert.notEqual(evidence.get('日本-优化3')?.tier, 'bad', 'exonerated 日本-优化3 must not be banned as bad')
    assert.equal(evidence.get('日本-优化3')?.clientDisconnects24h, 0)
    assert.equal(evidence.get('坏Bucket3-高失败')?.tier, 'unknown', 'old >5% node must be non-bad yet still rejected by fallback gate')
    assert.equal(evidence.get('坏Bucket3-有宕机')?.tier, 'unknown', 'single-outage node must be non-bad yet still rejected by fallback gate')

    // 2) 底线 3：当前 1 TCP + 5 UDP 漂移池（含 2 组正在 UDP 上）遇到 4 个干净 Bucket-3 TCP + 19 个未测 UDP 时，
    //    先 1 轮把全部 3 个空闲超标 UDP 换成干净 TCP（绝不放行高失败或有宕机 Bucket 3），Pin 立即把 3/3 组无损迁回 TCP，
    //    再 1 轮把最后 1 个超标 UDP 收敛至 5 TCP + 1 尾部 UDP
    const catalog = catalogOf(
      entry('美国LA-优化3-GPT', 't1.alpha.net', 'vmess'),
      entry('新加坡-优化3', 't2.beta.net', 'vmess'),
      entry('美国USLA-A', 't3.gamma.net', 'anytls'),
      entry('加拿大-优化2', 't4.delta.net', 'vmess'),
      entry('韩国 02', 't5.epsilon.net', 'anytls'),
      entry('坏Bucket3-高失败', 'tbad1.zeta.net', 'vmess'),
      entry('坏Bucket3-有宕机', 'tbad2.eta.net', 'vmess'),
      entry('墨西哥 01', 'u1.theta.net', 'hysteria2'),
      entry('新加坡 01', 'u2.iota.net', 'hysteria2'),
      entry('新加坡SG-HY2', 'u3.kappa.net', 'hysteria2'),
      entry('越南 01', 'u4.lambda.net', 'hysteria2'),
      entry('美国 01', 'u5.mu.net', 'hysteria2'),
      entry('未测UDP-6', 'u6.nu.net', 'hysteria2')
    )
    const byName = new Map(catalog.entries.map((item) => [item.candidate.name, item.candidate]))
    const isUdpOrig = (name: string): boolean => byName.get(name)?.transport === 'udp'
    const udpCountOf = (names: readonly string[]): number =>
      countUdpPoolMembers(names.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : [])))

    const groupPins: Record<string, string> = {
      [CURSOR_DEDICATED_GROUP_NAME]: poolNodeNameOf('墨西哥 01'),
      [CURSOR_LATEST_DEDICATED_GROUP_NAME]: poolNodeNameOf('美国LA-优化3-GPT'),
      [CURSOR_3_DEDICATED_GROUP_NAME]: poolNodeNameOf('新加坡SG-HY2')
    }
    const world = worldOf({
      catalog,
      ranked: [
        '未测UDP-6',
        '坏Bucket3-有宕机',
        '新加坡-优化3',
        '美国USLA-A',
        '加拿大-优化2',
        '韩国 02',
        '坏Bucket3-高失败'
      ],
      stored: markEvictionReload(
        poolOf(['美国LA-优化3-GPT', '新加坡 01', '新加坡SG-HY2', '墨西哥 01', '越南 01', '美国 01']),
        START
      ),
      nowMs: START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS + 1_000,
      livenessProbe: livenessOf({
        '美国LA-优化3-GPT': true,
        '新加坡 01': true,
        '新加坡SG-HY2': true,
        '墨西哥 01': true,
        '越南 01': true,
        '美国 01': true
      }),
      evidence,
      protectedMembers: () => {
        const set = new Set<string>()
        for (const pin of Object.values(groupPins)) {
          const orig = originalNodeNameOf(pin)
          if (orig) set.add(orig)
        }
        return set
      }
    })

    // Tick 1：清退 3 个未占用超标 UDP → 换入 3 个干净 TCP → 池变为 4 TCP + 2 UDP
    const tick1 = await run(world)
    assert.equal(tick1.changed, true)
    assert.equal(udpCountOf(membersOf(world)), 2)
    assert.equal(membersOf(world).includes('坏Bucket3-高失败'), false)
    assert.equal(membersOf(world).includes('坏Bucket3-有宕机'), false)

    // 重载后 Pin 立即把停留在 UDP 上的 2 个组无损迁入刚入池的空闲 TCP → 3/3 组全在互异 TCP 上
    const snaps: GroupPinSnapshot[] = CURSOR_DEDICATED_GROUP_NAMES.map((group) => ({
      group,
      fixed: groupPins[group],
      all: membersOf(world).map(poolNodeNameOf)
    }))
    const moves = planCursorPoolPinDedup(snaps, () => true, evidence, {
      isUdp: (poolNode) => isUdpOrig(originalNodeNameOf(poolNode) ?? poolNode)
    })
    assert.equal(moves.length, 2, 'both UDP-seated groups must immediately migrate onto unoccupied TCP')
    for (const m of moves) {
      assert.equal(m.reason, 'prefer-tcp')
      groupPins[m.group] = m.to
    }
    assert.equal(new Set(Object.values(groupPins)).size, 3)
    for (const pin of Object.values(groupPins)) {
      assert.equal(isUdpOrig(originalNodeNameOf(pin) ?? pin), false, `${pin} must be TCP`)
    }

    // Tick 2（1h 后）：两个 UDP 均已释放保护 → 收敛最后 1 个超标 UDP → 最终稳态 5 TCP + 1 尾部 UDP
    world.nowMs += INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS + 1_000
    world.livenessProbe = livenessOf(Object.fromEntries(membersOf(world).map((n) => [n, true])))
    const tick2 = await run(world)
    assert.equal(tick2.changed, true)
    assert.equal(udpCountOf(membersOf(world)), MAX_UDP_POOL_SEATS)
    assert.equal(membersOf(world).length, 6)
    const injectedProfile = {
      proxies: [],
      'proxy-groups': CURSOR_DEDICATED_GROUP_NAMES.map((name) => ({ name, type: 'select', proxies: ['DIRECT'] }))
    } as unknown as MihomoConfig
    injectCursorStablePool(
      injectedProfile,
      membersOf(world).map((name) => catalog.entries.find((e) => e.candidate.name === name)!.record)
    )
    const finalGroups = injectedProfile['proxy-groups'] as Array<{ name: string; proxies: string[] }>
    for (const g of finalGroups) {
      assert.equal(isUdpOrig(originalNodeNameOf(g.proxies[5]) ?? ''), true, `${g.name} must keep the single UDP strictly at tail [5]`)
      assert.ok(g.proxies.slice(0, 5).every((n) => !isUdpOrig(originalNodeNameOf(n) ?? '')))
    }
  })
})
