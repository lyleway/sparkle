import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  emptyEvidenceLedger,
  openEventWindow,
  recordCursorLogEvent,
  scoreNodeEvidence
} from './cursorNodeEvidenceCore'
import { parseCursorAppLogLine } from './cursorNodeEvidenceParse'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import {
  countUdpPoolMembers,
  injectCursorStablePool,
  MAX_UDP_POOL_SEATS,
  poolNodeNameOf
} from './cursorStablePoolCore'
import {
  catalogOf,
  entry,
  livenessOf,
  membersOf,
  poolOf,
  run,
  worldOf
} from './cursorStablePoolMaintainerRig'
import {
  createCursorPoolHealthTracker,
  CURSOR_HEALTH_DIAL_BURST_WINDOW_MS,
  CURSOR_HEALTH_SETTLE_MS
} from './cursorStablePoolHealthCore'
import { createStablePoolPin } from './cursorStablePoolPin'
import { isFrequentDeadEvidence } from './cursorStablePoolRetireCore'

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
    assert.equal(ev.shortLivedEvictions24h, 2)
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

  it('Invariant 5: real long-stream losses cannot hide behind short-connection upperBound denominator without falsely retiring single-incident veterans', () => {
    // 1) 30k 路由低上界老节点 72h 内 3 次孤立真实断连（ub ≈ 0.03% <= 0.5%）→ 不受短连接分母豁免，纳入安全淘汰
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
    assert.equal(isFrequentDeadEvidence(vetThreeEv), true)

    // 2) 30k 路由低上界老节点 72h 内仅 2 次分散孤立断连且无短命强换 → 仍受保护不误淘汰
    const veteranTwoDisc = emptyEvidenceLedger()
    veteranTwoDisc.days['2026-12-17'] = { [KRHY]: [30_000, 2, 0] }
    veteranTwoDisc.clientDisconnects[KRHY] = [NOW - 50 * 3600_000, NOW - 2 * 3600_000]
    const vetTwoEv = scoreNodeEvidence(veteranTwoDisc, NOW).get(KRHY)
    assert.ok(vetTwoEv)
    assert.equal(vetTwoEv.clientDisconnects72h, 2)
    assert.ok(vetTwoEv.upperBound <= 0.005)
    assert.equal(isFrequentDeadEvidence(vetTwoEv), false)

    // 3) 高流量低上界节点 24h 内 1 次真实短命强换 + 1 次孤立断连（日本JP-HY2 模型，ub <= 0.5%）→ 立即退出准稳健并纳入安全淘汰
    const shortPlusDisc = emptyEvidenceLedger()
    shortPlusDisc.days['2026-12-18'] = { [JP02]: [10_000, 2, 1] }
    shortPlusDisc.poolEvictions[JP02] = [[NOW - 2 * 3600_000, 1]]
    shortPlusDisc.clientDisconnects[JP02] = [NOW - 18 * 3600_000]
    const shortPlusDiscEv = scoreNodeEvidence(shortPlusDisc, NOW).get(JP02)
    assert.ok(shortPlusDiscEv)
    assert.ok(shortPlusDiscEv.upperBound <= 0.005)
    assert.equal(shortPlusDiscEv.shortLivedEvictions24h, 1)
    assert.equal(isFrequentDeadEvidence(shortPlusDiscEv), true)

    // 4) 高流量低上界节点 24h 仅单次短命强换且无其它事故（disruptions24h = 1）→ 暂不淘汰，避免单次偶发一击清退
    const singleShort = emptyEvidenceLedger()
    singleShort.days['2026-12-18'] = { [JP02]: [10_000, 1, 1] }
    singleShort.poolEvictions[JP02] = [[NOW - 2 * 3600_000, 1]]
    const singleShortEv = scoreNodeEvidence(singleShort, NOW).get(JP02)
    assert.ok(singleShortEv)
    assert.equal(singleShortEv.shortLivedEvictions24h, 1)
    assert.equal(isFrequentDeadEvidence(singleShortEv), false)

    // 5) 小样本/高上界脆节点 72h 内 3 次孤立断连（ub > 0.5%）与 24h 3 次孤立断连（急性长流杀手）→ 均精准淘汰
    const flaky = emptyEvidenceLedger()
    flaky.days['2026-12-17'] = { [SG_BAD]: [1_000, 3, 0] }
    flaky.clientDisconnects[SG_BAD] = [NOW - 50 * 3600_000, NOW - 26 * 3600_000, NOW - 2 * 3600_000]
    const flakyEv = scoreNodeEvidence(flaky, NOW).get(SG_BAD)
    assert.ok(flakyEv)
    assert.ok(flakyEv.upperBound > 0.005)
    assert.equal(isFrequentDeadEvidence(flakyEv), true)

    const acute = emptyEvidenceLedger()
    acute.days['2026-12-18'] = { [JP02]: [30_000, 3, 0] }
    acute.clientDisconnects[JP02] = [NOW - 6 * 3600_000, NOW - 3 * 3600_000, NOW - 1 * 3600_000]
    const acuteEv = scoreNodeEvidence(acute, NOW).get(JP02)
    assert.equal(acuteEv?.tier, 'bad')
    assert.equal(isFrequentDeadEvidence(acuteEv), true)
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
})
