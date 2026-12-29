import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { CURSOR_STABLE_POOL_SIZE } from './cursorStablePoolCore'
import {
  INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS,
  INCUMBENT_HEALTHY_SEAT_FLOOR
} from './cursorStablePoolMaintainer'
import { splitConfirmedRetirePlans } from './cursorStablePoolRetireCore'
import {
  CATALOG,
  catalogOf,
  entry,
  livenessOf,
  membersOf,
  PROFILE,
  poolOf,
  run,
  START,
  worldOf
} from './cursorStablePoolMaintainerRig'
import {
  DEAD_STRIKES_TO_EVICT,
  markEvictionReload,
  RETIRE_TTL_MS,
  type PoolState
} from './cursorStablePoolState'
import { HOST_CIRCUIT_OPEN_MS } from './proxyTransportOutageCore'

describe('maintainCursorStablePool: building the pool', () => {
  it('fills every seat strictly by stability rank and failure-domain diversity without region bias', async () => {
    const world = worldOf()

    const outcome = await run(world)

    assert.deepEqual(membersOf(world), [
      '台湾-a',
      '台湾-c',
      '韩国-d',
      '新加坡-e',
      '日本-f',
      '美国-g'
    ])
    assert.equal(membersOf(world).length, CURSOR_STABLE_POOL_SIZE)
    assert.equal(outcome.changed, true)
    assert.deepEqual(world.applied, [PROFILE], 'one reload for the whole pool, not one per seat')
  })

  it('skips candidates that fail admission probes and admits the next qualified node', async () => {
    const world = worldOf({ failing: new Set(['台湾-a']) })

    await run(world)

    assert.equal(membersOf(world)[0], '台湾-b')
    assert.deepEqual(
      world.walkProfiles,
      world.walkCalls.map(() => PROFILE)
    )
  })

  it('does not re-probe a candidate rejected while admitting an earlier seat in the same round', async () => {
    const world = worldOf({ failing: new Set(['台湾-a']) })

    await run(world)

    assert.deepEqual(membersOf(world), [
      '台湾-b',
      '台湾-c',
      '韩国-d',
      '新加坡-e',
      '日本-f',
      '美国-g'
    ])
    const probedA = world.walkCalls.filter((call) => call.includes('台湾-a')).length
    assert.equal(probedA, 1, '台湾-a must not be re-probed when filling later seats')
  })

  it('defers high-latency candidates without re-probing them when faster nodes can fill all seats', async () => {
    const world = worldOf({ slowDelays: new Map([['台湾-a', 950]]) })

    await run(world)

    assert.deepEqual(membersOf(world), [
      '台湾-b',
      '台湾-c',
      '韩国-d',
      '新加坡-e',
      '日本-f',
      '美国-g'
    ])
    const probedA = world.walkCalls.filter((call) => call.includes('台湾-a')).length
    assert.equal(probedA, 1, 'deferred slow candidate must not be re-probed in later seats')
  })

  it('falls back to deferred slow candidates ordered by latency when fast candidates cannot fill the pool', async () => {
    const world = worldOf({
      catalog: catalogOf(
        entry('慢-1100', 's1.alpha.com'),
        entry('慢-900', 's2.beta.com'),
        entry('快-100', 'f1.gamma.com')
      ),
      ranked: ['慢-1100', '慢-900', '快-100'],
      slowDelays: new Map([
        ['慢-1100', 1100],
        ['慢-900', 900]
      ])
    })

    await run(world)

    assert.deepEqual(membersOf(world), ['快-100', '慢-900', '慢-1100'])
  })

  it('does not re-probe slow nodes deferred in the strict pass during the relaxed fast pass', async () => {
    const world = worldOf({
      catalog: catalogOf(
        entry('主-a', '203.0.113.1'),
        entry('快-同域', '203.0.113.2'),
        entry('慢-异域', 'slow.beta.com')
      ),
      ranked: ['主-a', '慢-异域', '快-同域'],
      slowDelays: new Map([['慢-异域', 950]])
    })

    await run(world)

    assert.deepEqual(membersOf(world), ['主-a', '快-同域', '慢-异域'])
    // 第 1 席 主-a 立即入选；第 2 席严格轮（800ms）延后 慢-异域 后，放宽轮仅测 快-同域、绝不重复测 慢-异域；第 3 席才进入无延迟红线兜底轮收入 慢-异域
    assert.deepEqual(world.walkCalls, [
      ['主-a', '慢-异域', '快-同域'],
      ['慢-异域'],
      ['快-同域'],
      ['慢-异域']
    ])
  })

  it('accepts a node from a failure domain already in the pool when nothing else qualifies', async () => {
    const world = worldOf({
      catalog: catalogOf(
        entry('x1', '203.0.113.1'),
        entry('x2', '203.0.113.2'),
        entry('x3', '203.0.113.3')
      ),
      ranked: ['x1', 'x2', 'x3']
    })

    await run(world)

    assert.deepEqual(membersOf(world), ['x1', 'x2', 'x3'])
  })

  it('keeps the seats it could fill when the supply runs out', async () => {
    const world = worldOf({
      catalog: catalogOf(entry('only', 'o.alpha.com')),
      ranked: ['only']
    })

    await run(world)

    assert.deepEqual(membersOf(world), ['only'])
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('does not touch anything when the subscription is unavailable or empty', async () => {
    for (const catalog of [undefined, catalogOf()]) {
      const world = worldOf({ catalog, stored: poolOf(['台湾-a']) })

      const outcome = await run(world)

      assert.equal(outcome.changed, false)
      assert.deepEqual(world.saved, [])
      assert.deepEqual(world.applied, [])
    }
  })

  it('skips the whole round when the controller is unreachable instead of treating the pool as missing', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d']),
      livenessProbe: { kind: 'unreachable' }
    })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
    assert.deepEqual(world.walkCalls, [])
  })

  it('discards a pool that belongs to another subscription and starts over', async () => {
    const world = worldOf({ stored: poolOf(['台湾-a', '台湾-c'], { profileId: 'old' }) })

    await run(world)

    assert.equal(world.stored?.profileId, PROFILE)
    assert.deepEqual(membersOf(world), [
      '台湾-a',
      '台湾-c',
      '韩国-d',
      '新加坡-e',
      '日本-f',
      '美国-g'
    ])
  })
})

describe('maintainCursorStablePool: when filling cannot proceed', () => {
  it('changes nothing while the probe channel is unusable, and tries again next round', async () => {
    const world = worldOf({ walkMode: 'unverified' })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
    assert.equal(outcome.memory.fillRetryAtMs, 0)
  })

  it('uses a short 10-minute cooldown when the pool is still empty, then fills once ready', async () => {
    const world = worldOf({ failing: new Set(CATALOG.entries.map((item) => item.candidate.name)) })

    const first = await run(world)
    assert.equal(first.memory.fillRetryAtMs, START + 10 * 60 * 1000)

    const callsAfterFirst = world.walkCalls.length
    world.nowMs += 5 * 60 * 1000
    await run(world, first.memory)
    assert.equal(world.walkCalls.length, callsAfterFirst, 'still paused')

    world.nowMs = first.memory.fillRetryAtMs
    world.failing.clear()
    await run(world, first.memory)
    assert.equal(membersOf(world).length, CURSOR_STABLE_POOL_SIZE)
  })

  it('uses a 2-hour cooldown when the pool already has active seats and remaining candidates fail', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a']),
      livenessProbe: livenessOf({ '台湾-a': true }),
      failing: new Set(CATALOG.entries.map((item) => item.candidate.name))
    })

    const first = await run(world)
    assert.equal(first.memory.fillRetryAtMs, START + 2 * 60 * 60 * 1000)
  })

  it('does not wait out a pause when there was simply nothing to test, and signals bootstrap retry', async () => {
    const world = worldOf({ ranked: [] })

    const outcome = await run(world)

    assert.equal(outcome.memory.fillRetryAtMs, 0)
    assert.equal(outcome.needsBootstrapRetry, true)
    assert.deepEqual(world.walkCalls, [])
  })
})

describe('maintainCursorStablePool: members that stop working', () => {
  it('evicts a member only after it was seen dead in consecutive rounds, then fills the seat', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e', '日本-f', '美国-g']),
      livenessProbe: livenessOf({
        '台湾-a': true,
        '台湾-c': false,
        '韩国-d': true,
        '新加坡-e': true,
        '日本-f': true,
        '美国-g': true
      })
    })

    for (let round = 1; round < DEAD_STRIKES_TO_EVICT; round += 1) {
      const outcome = await run(world)
      assert.equal(outcome.changed, false)
      assert.deepEqual(world.applied, [], 'a first sighting is only recorded')
      assert.equal(world.stored?.members[1].deadStrikes, round)
    }

    const outcome = await run(world)

    assert.equal(outcome.changed, true)
    assert.deepEqual(membersOf(world), [
      '台湾-a',
      '德国-h',
      '韩国-d',
      '新加坡-e',
      '日本-f',
      '美国-g'
    ])
    assert.ok('台湾-c' in (world.stored?.retiredAtMs ?? {}), 'the evicted node cools down')
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('does not take the evicted node back while it cools down, and does after the cooldown', async () => {
    const cooling = (): PoolState =>
      poolOf(['台湾-a', '韩国-d', '日本-f', '美国-g', '德国-h'], {
        retiredAtMs: { '台湾-c': START }
      })
    const world = worldOf({
      stored: cooling(),
      livenessProbe: livenessOf({
        '台湾-a': true,
        '韩国-d': true,
        '日本-f': true,
        '美国-g': true,
        '德国-h': true
      }),
      ranked: ['台湾-c', '台湾-a', '韩国-d', '日本-f', '美国-g', '德国-h', '新加坡-e']
    })

    await run(world)
    assert.deepEqual(
      membersOf(world),
      ['台湾-a', '韩国-d', '日本-f', '美国-g', '德国-h', '新加坡-e'],
      '台湾-c is still cooling down'
    )

    world.stored = cooling()
    world.nowMs = START + RETIRE_TTL_MS
    await run(world)
    assert.deepEqual(membersOf(world), ['台湾-a', '韩国-d', '日本-f', '美国-g', '德国-h', '台湾-c'])
  })

  it('treats every member being dead at once as a local outage and keeps the pool', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e', '日本-f', '美国-g']),
      livenessProbe: livenessOf({
        '台湾-a': false,
        '台湾-c': false,
        '韩国-d': false,
        '新加坡-e': false,
        '日本-f': false,
        '美国-g': false
      })
    })

    for (let round = 0; round <= DEAD_STRIKES_TO_EVICT; round += 1) {
      await run(world)
    }

    assert.deepEqual(membersOf(world), [
      '台湾-a',
      '台湾-c',
      '韩国-d',
      '新加坡-e',
      '日本-f',
      '美国-g'
    ])
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
  })

  it('drops members that left the subscription without a cooldown and fills their seats', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', 'renamed-node', '韩国-d', '新加坡-e', '日本-f', '美国-g']),
      livenessProbe: livenessOf({
        '台湾-a': true,
        '韩国-d': true,
        '新加坡-e': true,
        '日本-f': true,
        '美国-g': true
      })
    })

    await run(world)

    assert.deepEqual(membersOf(world), [
      '台湾-a',
      '台湾-c',
      '韩国-d',
      '新加坡-e',
      '日本-f',
      '美国-g'
    ])
    assert.deepEqual(world.stored?.retiredAtMs, {})
  })

  it('re-applies the config when the kernel runs a different pool than the state says', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e', '日本-f', '美国-g']),
      livenessProbe: livenessOf({
        '台湾-a': true,
        '台湾-c': true,
        '韩国-d': true,
        '新加坡-e': true,
        '日本-f': true
      })
    })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('applies a pool when the controller is reachable but the pool group is missing', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e', '日本-f', '美国-g']),
      livenessProbe: { kind: 'missing' }
    })

    await run(world)

    assert.deepEqual(world.applied, [PROFILE])
  })

  it('leaves a healthy, complete, consistent pool alone without throughput eviction', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e', '日本-f', '美国-g']),
      livenessProbe: livenessOf({
        '台湾-a': true,
        '台湾-c': true,
        '韩国-d': true,
        '新加坡-e': true,
        '日本-f': true,
        '美国-g': true
      })
    })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
    assert.deepEqual(world.walkCalls, [])
    assert.equal(world.evidenceLoads, 1, 'evidence ledger refreshes even when pool is already full')
  })
})

describe('maintainCursorStablePool: real-IP domain deduplication, protocol-agnostic ranking and safe 24h retirement', () => {
  const evOf = (losses24h: number, losses72h = losses24h): NodeEvidence => ({
    tier: losses24h >= 2 || losses72h >= 3 ? 'bad' : 'unknown',
    failureRate: 0,
    upperBound: 0.01,
    attempts: 100,
    evictions24h: losses24h,
    evictions72h: losses72h
  })

  it('deduplicates different subdomains resolving to the same real IP /24 (bypassing fake-ip)', async () => {
    const world = worldOf({
      catalog: catalogOf(
        entry('台湾 02', 'tw02.example.com'),
        entry('日本 02', 'jp02.example.com'),
        entry('韩国 01', 'kr01.example.com'),
        entry('新加坡 01', 'sg01.example.com'),
        entry('美国 01', 'us01.example.com'),
        entry('欧洲 01', 'eu01.example.com'),
        entry('澳洲 01', 'au01.example.com')
      ),
      ranked: ['台湾 02', '日本 02', '韩国 01', '新加坡 01', '美国 01', '欧洲 01', '澳洲 01'],
      resolvedDomains: new Map([
        ['tw02.example.com', ['203.0.113.0/24']],
        ['jp02.example.com', ['203.0.113.0/24']],
        ['kr01.example.com', ['198.51.100.0/24']],
        ['sg01.example.com', ['192.0.2.0/24']],
        ['us01.example.com', ['198.19.1.0/24']],
        ['eu01.example.com', ['198.19.2.0/24']],
        ['au01.example.com', ['198.19.3.0/24']]
      ])
    })

    await run(world)

    assert.deepEqual(membersOf(world), [
      '台湾 02',
      '韩国 01',
      '新加坡 01',
      '美国 01',
      '欧洲 01',
      '澳洲 01'
    ])
  })

  it('caps UDP/QUIC to 1 seat for 1 UDP + 5 TCP resilience while softly falling back on UDP-only subscriptions and seamless 5->6 upgrades', async () => {
    // 1) Top 4 全是 HY2 时，仅收第 1 个 UDP，剩余 5 席自动补足独立 TCP（收敛为 1 UDP + 5 TCP）
    const mixedWorld = worldOf({
      catalog: catalogOf(
        entry('日本 HY2-1', 'u1.example.com', 'hysteria2'),
        entry('韩国 HY2-2', 'u2.example.com', 'hysteria2'),
        entry('新加坡 HY2-3', 'u3.example.com', 'hysteria2'),
        entry('美国 TUIC-4', 'u4.example.com', 'tuic'),
        entry('台湾 TCP-1', 't1.example.com', 'trojan'),
        entry('新加坡 TCP-2', 't2.example.com', 'vless'),
        entry('美国 TCP-3', 't3.example.com', 'anytls'),
        entry('欧洲 TCP-4', 't4.example.com', 'trojan'),
        entry('澳洲 TCP-5', 't5.example.com', 'trojan')
      ),
      ranked: [
        '日本 HY2-1',
        '韩国 HY2-2',
        '新加坡 HY2-3',
        '美国 TUIC-4',
        '台湾 TCP-1',
        '新加坡 TCP-2',
        '美国 TCP-3',
        '欧洲 TCP-4',
        '澳洲 TCP-5'
      ]
    })

    await run(mixedWorld)
    assert.deepEqual(
      membersOf(mixedWorld),
      ['台湾 TCP-1', '新加坡 TCP-2', '美国 TCP-3', '欧洲 TCP-4', '澳洲 TCP-5', '日本 HY2-1'],
      'admits all clean TCP first and places the sole tail UDP seat last for 5 TCP + 1 UDP resilience'
    )

    // 2) 纯 UDP 订阅软回退：无 TCP 可选时不留空席，照样凑满 6 席
    const udpOnlyWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('HY2-3', 'u3.example.com', 'hysteria2'),
        entry('HY2-4', 'u4.example.com', 'hysteria2'),
        entry('HY2-5', 'u5.example.com', 'hysteria2'),
        entry('HY2-6', 'u6.example.com', 'hysteria2')
      ),
      ranked: ['HY2-1', 'HY2-2', 'HY2-3', 'HY2-4', 'HY2-5', 'HY2-6']
    })
    await run(udpOnlyWorld)
    assert.deepEqual(membersOf(udpOnlyWorld), [
      'HY2-1',
      'HY2-2',
      'HY2-3',
      'HY2-4',
      'HY2-5',
      'HY2-6'
    ])

    // 3) 线上旧 5 席池（3 UDP + 2 TCP）平滑升级到 6 席：不踢现有健康 UDP，第 6 席跳过第 4 个 UDP 精准补进 TCP
    const upgrade5To6 = worldOf({
      catalog: catalogOf(
        entry('SG-HY2', 'u1.example.com', 'hysteria2'),
        entry('KR-HY2', 'u2.example.com', 'hysteria2'),
        entry('KR-01', 'u3.example.com', 'hysteria2'),
        entry('US-02', 't1.example.com', 'anytls'),
        entry('JP-V0', 't2.example.com', 'trojan'),
        entry('JP-HY2', 'u4.example.com', 'hysteria2'),
        entry('TW-02', 't3.example.com', 'anytls')
      ),
      ranked: ['JP-HY2', 'TW-02'],
      stored: poolOf(['SG-HY2', 'KR-HY2', 'US-02', 'JP-V0', 'KR-01']),
      livenessProbe: livenessOf({
        'SG-HY2': true,
        'KR-HY2': true,
        'US-02': true,
        'JP-V0': true,
        'KR-01': true
      })
    })
    await run(upgrade5To6)
    assert.deepEqual(membersOf(upgrade5To6), [
      'SG-HY2',
      'KR-HY2',
      'US-02',
      'JP-V0',
      'KR-01',
      'TW-02'
    ])
  })

  it('batch-retires all idle bad incumbents in one reload and enforces 6h routine cooldown when >=4 healthy seats remain', async () => {
    assert.equal(INCUMBENT_HEALTHY_SEAT_FLOOR, 4)
    const catalog = catalogOf(
      entry('台湾 02', 'tw02.example.com', 'anytls'),
      entry('日本 HY2', 'jp-hy2.example.com', 'hysteria2'),
      entry('美国 01', 'us01.example.com', 'anytls'),
      entry('欧洲备', 'eu-ok.example.com', 'trojan'),
      entry('澳洲备', 'au-ok.example.com', 'trojan'),
      entry('加拿大备', 'ca-ok.example.com', 'trojan'),
      entry('韩国 TCP', 'kr-tcp.example.com', 'anytls'),
      entry('新加坡 TCP', 'sg-tcp.example.com', 'trojan'),
      entry('德国 TCP', 'de-tcp.example.com', 'trojan')
    )
    // 4 个健康席位（满足底线 4）+ 2 个空闲 bad 席位：单次重载一次清净两个坏席位，避免拆成两次重载
    const world = worldOf({
      catalog,
      ranked: ['韩国 TCP', '新加坡 TCP', '德国 TCP'],
      stored: poolOf(['台湾 02', '欧洲备', '澳洲备', '加拿大备', '日本 HY2', '美国 01']),
      livenessProbe: livenessOf({
        '台湾 02': true,
        欧洲备: true,
        澳洲备: true,
        加拿大备: true,
        '日本 HY2': true,
        '美国 01': true
      }),
      evidence: new Map([
        ['日本 HY2', evOf(2)],
        ['美国 01', evOf(2)]
      ]),
      protectedMembers: new Set(['台湾 02'])
    })

    const first = await run(world)
    assert.equal(first.changed, true)
    assert.deepEqual(membersOf(world), [
      '台湾 02',
      '欧洲备',
      '澳洲备',
      '加拿大备',
      '新加坡 TCP',
      '韩国 TCP'
    ])
    assert.equal(world.stored?.lastEvictionReloadAtMs, START)
    assert.ok('日本 HY2' in (world.stored?.retiredAtMs ?? {}))
    assert.ok('美国 01' in (world.stored?.retiredAtMs ?? {}))
    assert.deepEqual(world.applied, [PROFILE])

    // 池内仍有 ≥ 4 个健康席位时，6 小时冷却期内新晋 bad 成员不得再次触发整配置重载
    world.nowMs = START + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS - 60_000
    world.livenessProbe = livenessOf({
      '台湾 02': true,
      欧洲备: true,
      澳洲备: true,
      加拿大备: true,
      '新加坡 TCP': true,
      '韩国 TCP': true
    })
    world.evidence = new Map([['欧洲备', evOf(2)]])
    const duringCooldown = await run(world)
    assert.equal(duringCooldown.changed, false)
    assert.equal(world.applied.length, 1)

    // 满 6 小时后才允许再次重载淘汰新坏成员
    world.nowMs = START + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
    const afterCooldown = await run(world)
    assert.equal(afterCooldown.changed, true)
    assert.deepEqual(membersOf(world), [
      '台湾 02',
      '德国 TCP',
      '澳洲备',
      '加拿大备',
      '新加坡 TCP',
      '韩国 TCP'
    ])
    assert.equal(world.applied.length, 2)
  })

  it('uses 1h emergency cooldown when healthy seats drop below 4 (0 hot spare) and replaces all idle bad seats in one reload', async () => {
    const catalog = catalogOf(
      entry('日本 02', 'jp02.example.com', 'hysteria2'),
      entry('韩国KR-HY2', 'krhy2.example.com', 'hysteria2'),
      entry('日本-优化', 'jpopt.example.com', 'trojan'),
      entry('新加坡SG-A', 'sga.example.com', 'trojan'),
      entry('新加坡 01', 'sg01.example.com', 'anytls'),
      entry('英国 01', 'uk01.example.com', 'trojan'),
      entry('台湾 01', 'tw01.example.com', 'trojan'),
      entry('美国 02', 'us02.example.com', 'trojan'),
      entry('德国 01', 'de01.example.com', 'trojan'),
      entry('法国 01', 'fr01.example.com', 'trojan')
    )
    // 仅 2 个健康席位（日本 02 + 韩国KR-HY2），其余 4 个全为 bad（其中 新加坡 01 与 英国 01 活跃受保护，日本-优化 与 新加坡SG-A 空闲）
    const world = worldOf({
      catalog,
      ranked: ['台湾 01', '美国 02', '德国 01'],
      stored: markEvictionReload(
        poolOf(['日本 02', '韩国KR-HY2', '日本-优化', '新加坡SG-A', '新加坡 01', '英国 01']),
        START
      ),
      livenessProbe: livenessOf({
        '日本 02': true,
        '韩国KR-HY2': true,
        '日本-优化': true,
        '新加坡SG-A': true,
        '新加坡 01': true,
        '英国 01': true
      }),
      evidence: new Map([
        ['日本-优化', evOf(3)],
        ['新加坡SG-A', evOf(5)],
        ['新加坡 01', evOf(2)],
        ['英国 01', evOf(2)]
      ]),
      protectedMembers: new Set(['日本 02', '韩国KR-HY2', '新加坡 01', '英国 01'])
    })

    // 未满 1 小时紧急冷却期仍不触发重载
    world.nowMs = START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS - 60_000
    assert.equal((await run(world)).changed, false)
    assert.equal(world.applied.length, 0)

    // 满 1 小时后一次重载批量清退全部 2 个空闲 bad 席位（新加坡SG-A + 日本-优化），原位补入 台湾 01 + 美国 02
    world.nowMs = START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS
    const outcome = await run(world)
    assert.equal(outcome.changed, true)
    assert.equal(world.applied.length, 1, 'batch replaces both idle bad seats in a single reload')
    assert.deepEqual(membersOf(world), [
      '日本 02',
      '韩国KR-HY2',
      '台湾 01',
      '美国 02',
      '新加坡 01',
      '英国 01'
    ])
    assert.ok('日本-优化' in (world.stored?.retiredAtMs ?? {}))
    assert.ok('新加坡SG-A' in (world.stored?.retiredAtMs ?? {}))

    // 场景 2：旧 5 席池扩容至 6 席的同一轮里，若健康席位仍不足 3 席，单次重载同步补位并清退全部空闲 bad 席位（不拖延 30 分钟）
    const upgradeWarm = worldOf({
      catalog,
      ranked: ['台湾 01', '美国 02', '德国 01'],
      stored: markEvictionReload(
        poolOf(['日本 02', '韩国KR-HY2', '日本-优化', '新加坡SG-A', '新加坡 01']),
        START
      ),
      nowMs: START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
      livenessProbe: livenessOf({
        '日本 02': true,
        '韩国KR-HY2': true,
        '日本-优化': true,
        '新加坡SG-A': true,
        '新加坡 01': true
      }),
      evidence: new Map([
        ['日本 02', evOf(0, 3)],
        ['日本-优化', evOf(3)],
        ['新加坡SG-A', evOf(5)],
        ['新加坡 01', evOf(2)]
      ]),
      protectedMembers: new Set(['日本 02', '韩国KR-HY2', '新加坡 01'])
    })
    const warmOutcome = await run(upgradeWarm)
    assert.equal(warmOutcome.changed, true)
    assert.equal(
      upgradeWarm.applied.length,
      1,
      'expands 5->6 and clears both bad seats in 1 reload'
    )
    assert.deepEqual(membersOf(upgradeWarm), [
      '日本 02',
      '韩国KR-HY2',
      '台湾 01',
      '美国 02',
      '新加坡 01',
      '德国 01'
    ])
    assert.equal(warmOutcome.needsLivenessRecheck, false)

    // 场景 3：冷启动首轮（observed 为空）5→6 扩容后健康席位仍不足 3 席，必须请求 15s 补查而非等 30 分钟
    const upgradeCold = worldOf({
      catalog,
      ranked: ['台湾 01', '美国 02', '德国 01'],
      stored: markEvictionReload(
        poolOf(['日本 02', '韩国KR-HY2', '日本-优化', '新加坡SG-A', '新加坡 01']),
        START
      ),
      nowMs: START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
      livenessProbe: {
        kind: 'ok',
        liveness: {
          loaded: new Set(['日本 02', '韩国KR-HY2', '日本-优化', '新加坡SG-A', '新加坡 01']),
          observed: new Map()
        }
      },
      evidence: new Map([
        ['日本 02', evOf(0, 3)],
        ['日本-优化', evOf(3)],
        ['新加坡SG-A', evOf(5)],
        ['新加坡 01', evOf(2)]
      ]),
      protectedMembers: new Set(['日本 02', '韩国KR-HY2', '新加坡 01'])
    })
    const coldOutcome = await run(upgradeCold)
    assert.equal(coldOutcome.changed, true)
    assert.equal(coldOutcome.needsLivenessRecheck, true)
  })

  it('also retires an idle bad incumbent with >=3 72h losses (even 0 in last 24h)', async () => {
    const catalog = catalogOf(
      entry('日本 02', 'jp02.example.com', 'hysteria2'),
      entry('日本JP-HY2', 'jphy2.example.com', 'hysteria2'),
      entry('新加坡SG-HY2', 'sghy2.example.com', 'hysteria2'),
      entry('新加坡 I3', 'sgi3.example.com', 'trojan'),
      entry('韩国 01', 'kr01.example.com', 'trojan'),
      entry('台湾 01', 'tw01.example.com', 'trojan'),
      entry('美国 02', 'us02.example.com', 'anytls')
    )
    const world = worldOf({
      catalog,
      ranked: ['美国 02'],
      stored: poolOf(['日本 02', '日本JP-HY2', '新加坡 I3', '新加坡SG-HY2', '韩国 01', '台湾 01']),
      livenessProbe: livenessOf({
        '日本 02': true,
        '日本JP-HY2': true,
        '新加坡 I3': true,
        '新加坡SG-HY2': true,
        '韩国 01': true,
        '台湾 01': true
      }),
      evidence: new Map([['日本JP-HY2', evOf(0, 3)]]),
      protectedMembers: new Set(['日本 02', '新加坡 I3', '新加坡SG-HY2', '韩国 01', '台湾 01'])
    })

    const outcome = await run(world)
    assert.equal(outcome.changed, true)
    assert.deepEqual(membersOf(world), [
      '日本 02',
      '美国 02',
      '新加坡 I3',
      '新加坡SG-HY2',
      '韩国 01',
      '台湾 01'
    ])
    assert.ok('日本JP-HY2' in (world.stored?.retiredAtMs ?? {}))
  })

  it('never retires a protected active node, sole alive node, when recheck flips active, or when no replacement passes', async () => {
    const sixCatalog = catalogOf(
      entry('主节点', 'a.example.com'),
      entry('备胎1', 'b1.example.com'),
      entry('备胎2', 'b2.example.com'),
      entry('备胎3', 'b3.example.com'),
      entry('备胎4', 'b4.example.com'),
      entry('备胎5', 'b5.example.com'),
      entry('替补', 'c.example.com')
    )
    const freqEvidence = new Map([['主节点', evOf(4)]])

    // 1) 目标节点活跃流保护：目标节点自身受保护时不淘汰（兄弟节点活跃不影响空闲坏成员退场，因顶层内联副本重载不切断兄弟流）
    const protectedWorld = worldOf({
      catalog: sixCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3', '备胎4', '备胎5']),
      livenessProbe: livenessOf({
        主节点: true,
        备胎1: true,
        备胎2: true,
        备胎3: true,
        备胎4: true,
        备胎5: true
      }),
      evidence: freqEvidence,
      protectedMembers: new Set(['主节点'])
    })
    assert.equal((await run(protectedWorld)).changed, false)
    assert.deepEqual(protectedWorld.applied, [])

    // 2) readProtectedMembers 返回 undefined（控制器连接接口异常）：fail-safe 不淘汰
    const unreadableWorld = worldOf({
      catalog: sixCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3', '备胎4', '备胎5']),
      livenessProbe: livenessOf({
        主节点: true,
        备胎1: true,
        备胎2: true,
        备胎3: true,
        备胎4: true,
        备胎5: true
      }),
      evidence: freqEvidence,
      protectedMembers: undefined
    })
    assert.equal((await run(unreadableWorld)).changed, false)

    // 3) TOCTOU 二次复核：首次目标空闲，探测替补期间目标节点变为活跃 → 放弃提交、零重载
    let checks = 0
    const toctouWorld = worldOf({
      catalog: sixCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3', '备胎4', '备胎5']),
      livenessProbe: livenessOf({
        主节点: true,
        备胎1: true,
        备胎2: true,
        备胎3: true,
        备胎4: true,
        备胎5: true
      }),
      evidence: freqEvidence,
      protectedMembers: () => {
        checks += 1
        return checks === 1 ? new Set(['备胎2']) : new Set(['备胎2', '主节点'])
      }
    })
    assert.equal((await run(toctouWorld)).changed, false)
    assert.equal(checks, 2)
    assert.deepEqual(toctouWorld.applied, [])

    // 4) 唯一存活成员严禁淘汰
    const soleAliveWorld = worldOf({
      catalog: sixCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3', '备胎4', '备胎5']),
      livenessProbe: livenessOf({
        主节点: true,
        备胎1: false,
        备胎2: false,
        备胎3: false,
        备胎4: false,
        备胎5: false
      }),
      evidence: freqEvidence,
      protectedMembers: new Set()
    })
    assert.equal((await run(soleAliveWorld)).changed, false)
    assert.deepEqual(soleAliveWorld.applied, [])

    // 5) 没有合格替补时不淘汰原成员、零重载
    const noReplacementWorld = worldOf({
      catalog: sixCatalog,
      ranked: ['替补'],
      failing: new Set(['替补']),
      stored: markEvictionReload(
        poolOf(['主节点', '备胎1', '备胎2', '备胎3', '备胎4', '备胎5']),
        0
      ),
      livenessProbe: livenessOf({
        主节点: true,
        备胎1: true,
        备胎2: true,
        备胎3: true,
        备胎4: true,
        备胎5: true
      }),
      evidence: freqEvidence,
      protectedMembers: new Set()
    })
    assert.equal((await run(noReplacementWorld)).changed, false)
    assert.deepEqual(membersOf(noReplacementWorld), [
      '主节点',
      '备胎1',
      '备胎2',
      '备胎3',
      '备胎4',
      '备胎5'
    ])
    assert.deepEqual(noReplacementWorld.applied, [])
  })

  it('signals needsLivenessRecheck without reloading on cold-started loaded members, and signals hasPendingDeadCheck on first dead strike', async () => {
    const sixCatalog = catalogOf(
      entry('主节点', 'a.example.com'),
      entry('备胎1', 'b1.example.com'),
      entry('备胎2', 'b2.example.com'),
      entry('备胎3', 'b3.example.com'),
      entry('备胎4', 'b4.example.com'),
      entry('备胎5', 'b5.example.com'),
      entry('替补', 'c.example.com')
    )
    const world = worldOf({
      catalog: sixCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3', '备胎4', '备胎5']),
      livenessProbe: {
        kind: 'ok',
        liveness: {
          loaded: new Set(['主节点', '备胎1', '备胎2', '备胎3', '备胎4', '备胎5']),
          observed: new Map()
        }
      }
    })

    // 冷启动 2s 尚无探测历史：loaded 已对齐，不触发无意义重载，仅要求 15s 后补查判活
    const cold = await run(world)
    assert.equal(cold.changed, false)
    assert.equal(cold.needsLivenessRecheck, true)
    assert.equal(cold.hasPendingDeadCheck, false)
    assert.deepEqual(world.applied, [])

    // 15s 后拿到首次实测，备胎1 判死 → 记第 1 轮死亡并要求 5 分钟复核，不等待 30 分钟
    world.livenessProbe = {
      kind: 'ok',
      liveness: {
        loaded: new Set(['主节点', '备胎1', '备胎2', '备胎3', '备胎4', '备胎5']),
        observed: new Map([
          ['主节点', true],
          ['备胎1', false],
          ['备胎2', true],
          ['备胎3', true],
          ['备胎4', true],
          ['备胎5', true]
        ])
      }
    }
    // 前 DEAD_STRIKES_TO_EVICT - 1 轮均仅记死亡计数并要求 5 分钟快速复核，不草率踢出
    for (let strike = 1; strike < DEAD_STRIKES_TO_EVICT; strike += 1) {
      const pending = await run(world)
      assert.equal(pending.changed, false)
      assert.equal(pending.needsLivenessRecheck, false)
      assert.equal(pending.hasPendingDeadCheck, true)
    }

    // 连续第 DEAD_STRIKES_TO_EVICT 轮仍死 → 确认淘汰并就地补入替补
    const evicted = await run(world)
    assert.equal(evicted.changed, true)
    assert.equal(evicted.hasPendingDeadCheck, false)
    assert.deepEqual(membersOf(world), ['主节点', '替补', '备胎2', '备胎3', '备胎4', '备胎5'])
  })

  it('unifies incumbent retirement strictly with tier=bad, rejects Bucket 3 replacements, and spares spaced veterans and single-loss novices', async () => {
    const catalog = catalogOf(
      entry('日本 02', 'jp02.example.com', 'anytls'),
      entry('新加坡 I3', 'sgi3.example.com', 'trojan'),
      entry('韩国KR-HY2', 'krhy2.example.com', 'hysteria2'),
      entry('新加坡SG-HY2', 'sghy2.example.com', 'trojan'),
      entry('台湾 01', 'tw01.example.com', 'trojan'),
      entry('日本 V0', 'jpv0.example.com', 'trojan'),
      entry('日本 I1', 'jpi1.example.com', 'trojan'),
      entry('日本JP-HY2', 'jphy2.example.com', 'trojan'),
      entry('台湾 02', 'tw02.example.com', 'anytls'),
      entry('美国 02', 'us02.example.com', 'anytls'),
      entry('日本 I2', 'jpi2.example.com', 'trojan')
    )
    const aliveAll = (names: readonly string[]) =>
      livenessOf(Object.fromEntries(names.map((name) => [name, true])))

    const badEv: NodeEvidence = {
      tier: 'bad',
      failureRate: 0.0034,
      upperBound: 0.0058,
      attempts: 3786,
      failureEvents: 4,
      evictions24h: 2,
      evictions72h: 3
    }
    const spacedVeteranEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.0007,
      upperBound: 0.001,
      attempts: 32393,
      failureEvents: 2,
      evictions24h: 1,
      evictions72h: 2
    }
    const thinNoviceEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.0262,
      upperBound: 0.0503,
      attempts: 318,
      failureEvents: 1,
      evictions24h: 0,
      evictions72h: 1
    }
    const bucket3CandidateEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.0031,
      upperBound: 0.0058,
      attempts: 2954,
      failureEvents: 3,
      evictions24h: 0,
      evictions72h: 2
    }

    // 1a) 若池外只有 Bucket 3 劣化候选（美国 02），宁可推迟淘汰、保留原池零重载，杜绝拿烂换烂
    const onlyDegradedRepl = worldOf({
      catalog,
      ranked: ['美国 02'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 01', '日本 V0', '新加坡SG-HY2']),
      livenessProbe: aliveAll([
        '日本 02',
        '新加坡 I3',
        '韩国KR-HY2',
        '台湾 01',
        '日本 V0',
        '新加坡SG-HY2'
      ]),
      evidence: new Map([
        ['日本 02', spacedVeteranEv],
        ['新加坡SG-HY2', badEv],
        ['美国 02', bucket3CandidateEv]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(onlyDegradedRepl)).changed, false)
    assert.deepEqual(onlyDegradedRepl.applied, [])

    // 1b) 存在 Bucket 2 优质候选 日本 I2 时，跳过 Bucket 3 美国 02，精准淘汰 新加坡SG-HY2 并换入 日本 I2
    const retireDegraded = worldOf({
      catalog,
      ranked: ['美国 02', '日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 01', '日本 V0', '新加坡SG-HY2']),
      livenessProbe: aliveAll([
        '日本 02',
        '新加坡 I3',
        '韩国KR-HY2',
        '台湾 01',
        '日本 V0',
        '新加坡SG-HY2'
      ]),
      evidence: new Map([
        ['日本 02', spacedVeteranEv],
        ['新加坡SG-HY2', badEv],
        ['美国 02', bucket3CandidateEv]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(retireDegraded)).changed, true)
    assert.deepEqual(membersOf(retireDegraded), [
      '日本 02',
      '新加坡 I3',
      '韩国KR-HY2',
      '台湾 01',
      '日本 V0',
      '日本 I2'
    ])

    // 2) 长跑偶发劳模 日本 02（72h 仅 2 次且 24h 仅 1 次，非 bad）与单次损失新节点 日本 I1（ev72=1）绝不被误淘汰
    const keepHealthy = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 01', '日本 V0', '日本 I1']),
      livenessProbe: aliveAll([
        '日本 02',
        '新加坡 I3',
        '韩国KR-HY2',
        '台湾 01',
        '日本 V0',
        '日本 I1'
      ]),
      evidence: new Map([
        ['日本 02', spacedVeteranEv],
        ['日本 I1', thinNoviceEv]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(keepHealthy)).changed, false)
    assert.deepEqual(keepHealthy.applied, [])

    // 3) 兄弟节点全部活跃受保护时，空闲 bad 节点仍可独立安全淘汰，不饿死
    const retireBadWhileSiblingsActive = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 01', '日本 V0', '新加坡SG-HY2']),
      livenessProbe: aliveAll([
        '日本 02',
        '新加坡 I3',
        '韩国KR-HY2',
        '台湾 01',
        '日本 V0',
        '新加坡SG-HY2'
      ]),
      evidence: new Map([['新加坡 I3', badEv]]),
      protectedMembers: new Set(['日本 02', '韩国KR-HY2', '新加坡SG-HY2'])
    })
    assert.equal((await run(retireBadWhileSiblingsActive)).changed, true)
    assert.deepEqual(membersOf(retireBadWhileSiblingsActive), [
      '日本 02',
      '日本 I2',
      '韩国KR-HY2',
      '台湾 01',
      '日本 V0',
      '新加坡SG-HY2'
    ])

    // 4) 同轮刚完成 fillSeats 后若池内仍存在超标 UDP，合并在同一次重载内一并收敛
    const coalesceExcessUdp = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('TCP-1', 't1.example.com', 'trojan'),
        entry('TCP-2', 't2.example.com', 'trojan'),
        entry('TCP-3', 't3.example.com', 'trojan'),
        entry('TCP-4', 't4.example.com', 'anytls'),
        entry('TCP-5', 't5.example.com', 'anytls')
      ),
      ranked: ['TCP-4', 'TCP-5'],
      stored: poolOf(['HY2-1', 'HY2-2', 'TCP-1', 'TCP-2', 'TCP-3']),
      livenessProbe: aliveAll(['HY2-1', 'HY2-2', 'TCP-1', 'TCP-2', 'TCP-3']),
      evidence: new Map(),
      protectedMembers: new Set(['HY2-1'])
    })
    const coalesceOutcome = await run(coalesceExcessUdp)
    assert.equal(coalesceOutcome.changed, true)
    assert.equal(coalesceExcessUdp.applied.length, 1, 'fills 5->6 and converges excess UDP in 1 reload')
    assert.deepEqual(membersOf(coalesceExcessUdp), [
      'HY2-1',
      'TCP-4',
      'TCP-1',
      'TCP-2',
      'TCP-3',
      'TCP-5'
    ])

    // 5) splitConfirmedRetirePlans 并发二次复核 UDP 单调性：当原 UDP 淘汰目标临时变活跃被跳过时，拒绝引入额外 UDP 替补
    const udpCatalog = catalogOf(
      entry('U1', 'u1.example.com', 'hysteria2'),
      entry('T1', 't1.example.com', 'trojan'),
      entry('T2', 't2.example.com', 'trojan'),
      entry('T3', 't3.example.com', 'trojan'),
      entry('T4', 't4.example.com', 'trojan'),
      entry('T5', 't5.example.com', 'trojan'),
      entry('T6', 't6.example.com', 'trojan'),
      entry('U2', 'u2.example.com', 'hysteria2')
    )
    const candMap = new Map(udpCatalog.entries.map((item) => [item.candidate.name, item.candidate]))
    const baseState = poolOf(['U1', 'T1', 'T2', 'T3', 'T4', 'T5'])
    const split = splitConfirmedRetirePlans(
      [
        {
          target: { name: 'U1', reason: 'degraded', tier: 'bad', evictions24h: 2, evictions72h: 2, clientDisconnects24h: 0, clientDisconnects72h: 0 },
          replacement: 'T6',
          detail: 'ok'
        },
        {
          target: { name: 'T1', reason: 'degraded', tier: 'bad', evictions24h: 2, evictions72h: 2, clientDisconnects24h: 0, clientDisconnects72h: 0 },
          replacement: 'U2',
          detail: 'ok'
        }
      ],
      new Set(['U1']),
      { state: baseState, candidateByName: candMap }
    )
    assert.deepEqual(split.confirmed, [])
    assert.equal(split.deferred.length, 2)
  })

  it('never leaks extra UDP when >8 TCP candidates fail, when same-domain or slow TCP exists, or when probe budget exhausts with untested TCP remaining', async () => {
    // 1) 复现 2026-12-22 14:14 线上缺陷：池内已有 1 席 UDP，前 10 个 TCP 失败/低速（> 8），第 11 个 TCP 健康，排第 1 位的快速 UDP 绝不得偷渡入池
    const failingTcpNames = Array.from({ length: 10 }, (_, i) => `坏TCP-${i + 1}`)
    const refillEntries = [
      entry('日本JP-HY2', 'u1.example.com', 'hysteria2'),
      entry('新加坡 V2', 't0a.example.com', 'trojan'),
      entry('日本 V1', 't0b.example.com', 'trojan'),
      entry('台湾 01', 't0c.example.com', 'trojan'),
      entry('美国 01', 't0d.example.com', 'anytls'),
      entry('日本 01', 'u2.example.com', 'hysteria2'),
      ...failingTcpNames.map((name, i) => entry(name, `ft${i + 1}.example.com`, 'trojan')),
      entry('台湾 02', 'tw02.example.com', 'anytls')
    ]
    const beyondEightWorld = worldOf({
      catalog: catalogOf(...refillEntries),
      ranked: ['日本 01', ...failingTcpNames, '台湾 02'],
      failing: new Set(failingTcpNames),
      stored: poolOf(['日本JP-HY2', '新加坡 V2', '日本 V1', '台湾 01', '美国 01']),
      livenessProbe: livenessOf({
        '日本JP-HY2': true,
        '新加坡 V2': true,
        '日本 V1': true,
        '台湾 01': true,
        '美国 01': true
      })
    })
    await run(beyondEightWorld)
    assert.deepEqual(membersOf(beyondEightWorld), [
      '日本JP-HY2',
      '新加坡 V2',
      '日本 V1',
      '台湾 01',
      '美国 01',
      '台湾 02'
    ])

    // 2) 异域 TCP 耗尽但存在同域 TCP：放宽同域仍严守 UDP 上限，选同域 TCP 而非第 2 席 UDP
    const sameDomainWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('TCP-1', '203.0.113.1', 'trojan'),
        entry('TCP-同域', '203.0.113.2', 'trojan'),
        entry('TCP-3', '198.51.100.1', 'trojan'),
        entry('TCP-4', '192.0.2.1', 'trojan'),
        entry('TCP-5', '198.19.1.1', 'trojan')
      ),
      ranked: ['HY2-2', 'TCP-同域'],
      stored: poolOf(['HY2-1', 'TCP-1', 'TCP-3', 'TCP-4', 'TCP-5']),
      livenessProbe: livenessOf({
        'HY2-1': true,
        'TCP-1': true,
        'TCP-3': true,
        'TCP-4': true,
        'TCP-5': true
      })
    })
    await run(sameDomainWorld)
    assert.deepEqual(membersOf(sameDomainWorld), ['HY2-1', 'TCP-1', 'TCP-3', 'TCP-4', 'TCP-5', 'TCP-同域'])

    // 3) 慢速 TCP（950ms）必须优先于第 2 席快速 UDP（200ms）
    const slowTcpWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('TCP-慢', 'slow.example.com', 'trojan'),
        entry('TCP-2', 't2.example.com', 'trojan'),
        entry('TCP-3', 't3.example.com', 'trojan'),
        entry('TCP-4', 't4.example.com', 'trojan'),
        entry('TCP-5', 't5.example.com', 'trojan')
      ),
      ranked: ['HY2-2', 'TCP-慢'],
      slowDelays: new Map([['TCP-慢', 950]]),
      stored: poolOf(['HY2-1', 'TCP-2', 'TCP-3', 'TCP-4', 'TCP-5']),
      livenessProbe: livenessOf({
        'HY2-1': true,
        'TCP-2': true,
        'TCP-3': true,
        'TCP-4': true,
        'TCP-5': true
      })
    })
    await run(slowTcpWorld)
    assert.deepEqual(membersOf(slowTcpWorld), ['HY2-1', 'TCP-2', 'TCP-3', 'TCP-4', 'TCP-5', 'TCP-慢'])

    // 4) 断网/预算耗尽保护：目录里有 20 个 TCP，前 16 个耗尽预算且仍有 4 个未测 TCP 时，宁可暂停补位也绝不偷渡第 2 席 UDP
    const twentyTcp = Array.from({ length: 20 }, (_, i) => `TCP-${i + 1}`)
    const budgetCapWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('TCP-A', 'ta.example.com', 'trojan'),
        entry('TCP-B', 'tb.example.com', 'trojan'),
        entry('TCP-C', 'tc.example.com', 'trojan'),
        entry('TCP-D', 'td.example.com', 'trojan'),
        ...twentyTcp.map((name, i) => entry(name, `cap${i + 1}.example.com`, 'trojan'))
      ),
      ranked: ['HY2-2', ...twentyTcp],
      failing: new Set(twentyTcp),
      stored: poolOf(['HY2-1', 'TCP-A', 'TCP-B', 'TCP-C', 'TCP-D']),
      livenessProbe: livenessOf({
        'HY2-1': true,
        'TCP-A': true,
        'TCP-B': true,
        'TCP-C': true,
        'TCP-D': true
      })
    })
    const budgetOutcome = await run(budgetCapWorld)
    assert.equal(membersOf(budgetCapWorld).includes('HY2-2'), false, 'must never admit extra UDP while untested TCP remain')
    assert.equal(membersOf(budgetCapWorld).length, 5)
    assert.ok(budgetOutcome.memory.fillRetryAtMs > START)

    // 5) 少 TCP 订阅真耗尽回退：全目录仅 2 个 TCP 且均已入池，剩余纯 UDP 时正常软回退凑满 6 席（含慢速 UDP 兜底）
    const scarceTcpWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('HY2-3', 'u3.example.com', 'hysteria2'),
        entry('HY2-慢', 'u4.example.com', 'hysteria2'),
        entry('TCP-1', 't1.example.com', 'trojan'),
        entry('TCP-2', 't2.example.com', 'trojan')
      ),
      ranked: ['HY2-1', 'HY2-2', 'HY2-3', 'HY2-慢', 'TCP-1', 'TCP-2'],
      slowDelays: new Map([['HY2-慢', 950]])
    })
    await run(scarceTcpWorld)
    assert.deepEqual(membersOf(scarceTcpWorld), ['TCP-1', 'TCP-2', 'HY2-1', 'HY2-2', 'HY2-3', 'HY2-慢'])
  })

  it('converges legacy excess UDP seats (>1) back to <=1 UDP via verified healthy TCP replacements with 1h cooldown, active protection, and zero churn on UDP-only subscriptions', async () => {
    const aliveAll = (names: readonly string[]) =>
      livenessOf(Object.fromEntries(names.map((name) => [name, true])))

    // 1) 复现 2026-12-22 线上 3 UDP + 3 TCP 池：日本JP-HY2（活跃保护）、韩国KR-HY2（空闲劣化）、日本 01（空闲超标 UDP）
    //    在 1h 紧急冷却到期后，单次重载同步替换 韩国KR-HY2（degraded）+ 日本 01（excess-udp）为健康 TCP，一步收敛至 1 UDP + 5 TCP
    const live3UdpCatalog = catalogOf(
      entry('日本JP-HY2', 'u1.example.com', 'hysteria2'),
      entry('韩国KR-HY2', 'u2.example.com', 'hysteria2'),
      entry('台湾 02', 'tw02.example.com', 'anytls'),
      entry('新加坡 V2', 'sgv2.example.com', 'trojan'),
      entry('日本 01', 'u3.example.com', 'hysteria2'),
      entry('日本 V1', 'jpv1.example.com', 'trojan'),
      entry('新加坡SG-HY2', 'u4.example.com', 'hysteria2'),
      entry('韩国 02', 'kr02.example.com', 'anytls'),
      entry('新加坡 02', 'sg02.example.com', 'anytls')
    )
    const convergeWorld = worldOf({
      catalog: live3UdpCatalog,
      ranked: ['新加坡SG-HY2', '韩国 02', '新加坡 02'],
      stored: markEvictionReload(
        poolOf(['日本JP-HY2', '韩国KR-HY2', '台湾 02', '新加坡 V2', '日本 01', '日本 V1']),
        START
      ),
      nowMs: START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
      livenessProbe: aliveAll(['日本JP-HY2', '韩国KR-HY2', '台湾 02', '新加坡 V2', '日本 01', '日本 V1']),
      evidence: new Map([
        ['新加坡 V2', { tier: 'proven', failureRate: 0, upperBound: 0.001, attempts: 5000 }],
        [
          '日本JP-HY2',
          {
            tier: 'bad',
            failureRate: 0.002,
            upperBound: 0.004,
            attempts: 4000,
            evictions24h: 1,
            evictions72h: 1,
            clientDisconnects24h: 1,
            clientDisconnects72h: 2
          }
        ],
        [
          '韩国KR-HY2',
          {
            tier: 'bad',
            failureRate: 0.002,
            upperBound: 0.004,
            attempts: 4000,
            evictions24h: 1,
            evictions72h: 2,
            clientDisconnects24h: 2,
            clientDisconnects72h: 3
          }
        ]
      ]),
      protectedMembers: new Set(['日本JP-HY2'])
    })

    const convergeOutcome = await run(convergeWorld)
    assert.equal(convergeOutcome.changed, true)
    assert.equal(convergeWorld.applied.length, 1, 'converges both excess UDP seats in a single reload')
    assert.deepEqual(membersOf(convergeWorld), [
      '日本JP-HY2',
      '韩国 02',
      '台湾 02',
      '新加坡 V2',
      '新加坡 02',
      '日本 V1'
    ])
    assert.equal(
      convergeWorld.logs.some((line) => line.includes('retired excess UDP member 日本 01')),
      true
    )

    // 2) 无台账证据（冷启动空 evidence）且所有超标 UDP 均健康时，优先保留金牌/靠前席位并替换靠后空闲超标 UDP
    const coldConvergeWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('TCP-1', 't1.example.com', 'trojan'),
        entry('TCP-2', 't2.example.com', 'trojan'),
        entry('TCP-3', 't3.example.com', 'trojan'),
        entry('TCP-4', 't4.example.com', 'trojan'),
        entry('TCP-5', 't5.example.com', 'anytls')
      ),
      ranked: ['TCP-5'],
      stored: poolOf(['HY2-1', 'HY2-2', 'TCP-1', 'TCP-2', 'TCP-3', 'TCP-4']),
      livenessProbe: aliveAll(['HY2-1', 'HY2-2', 'TCP-1', 'TCP-2', 'TCP-3', 'TCP-4']),
      evidence: new Map(),
      protectedMembers: new Set()
    })
    assert.equal((await run(coldConvergeWorld)).changed, true)
    assert.deepEqual(membersOf(coldConvergeWorld), ['HY2-1', 'TCP-5', 'TCP-1', 'TCP-2', 'TCP-3', 'TCP-4'])

    // 3) 池外唯一 TCP 候选探测失败时，严禁拿另一个 UDP 顶替超标 UDP（0 换装、0 重载）
    const noTcpReplacementWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('HY2-3', 'u3.example.com', 'hysteria2'),
        entry('TCP-1', 't1.example.com', 'trojan'),
        entry('TCP-2', 't2.example.com', 'trojan'),
        entry('TCP-3', 't3.example.com', 'trojan'),
        entry('TCP-4', 't4.example.com', 'trojan'),
        entry('TCP-坏', 'tb.example.com', 'trojan')
      ),
      ranked: ['HY2-3', 'TCP-坏'],
      failing: new Set(['TCP-坏']),
      stored: poolOf(['HY2-1', 'HY2-2', 'TCP-1', 'TCP-2', 'TCP-3', 'TCP-4']),
      livenessProbe: aliveAll(['HY2-1', 'HY2-2', 'TCP-1', 'TCP-2', 'TCP-3', 'TCP-4']),
      evidence: new Map(),
      protectedMembers: new Set()
    })
    assert.equal((await run(noTcpReplacementWorld)).changed, false)
    assert.deepEqual(noTcpReplacementWorld.applied, [])
    assert.equal(
      noTcpReplacementWorld.logs.some((line) => line.includes('deferred retiring excess UDP member HY2-2')),
      true
    )

    // 4) 纯 UDP 订阅（无任何非 UDP 候选）：超标 UDP 收敛零探测、零重载、零日志噪音
    const udpOnlyStable = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('HY2-3', 'u3.example.com', 'hysteria2'),
        entry('HY2-4', 'u4.example.com', 'hysteria2'),
        entry('HY2-5', 'u5.example.com', 'hysteria2'),
        entry('HY2-6', 'u6.example.com', 'hysteria2'),
        entry('HY2-7', 'u7.example.com', 'hysteria2')
      ),
      ranked: ['HY2-7'],
      stored: poolOf(['HY2-1', 'HY2-2', 'HY2-3', 'HY2-4', 'HY2-5', 'HY2-6']),
      livenessProbe: aliveAll(['HY2-1', 'HY2-2', 'HY2-3', 'HY2-4', 'HY2-5', 'HY2-6']),
      evidence: new Map(),
      protectedMembers: new Set()
    })
    assert.equal((await run(udpOnlyStable)).changed, false)
    assert.deepEqual(udpOnlyStable.walkCalls, [])
    assert.deepEqual(udpOnlyStable.applied, [])
    assert.deepEqual(udpOnlyStable.logs, [])

    // 5) TOCTOU 复核：探测替补期间超标 UDP 席位变为活跃 → 放弃收敛、零重载
    let checks = 0
    const toctouExcess = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('TCP-1', 't1.example.com', 'trojan'),
        entry('TCP-2', 't2.example.com', 'trojan'),
        entry('TCP-3', 't3.example.com', 'trojan'),
        entry('TCP-4', 't4.example.com', 'trojan'),
        entry('TCP-5', 't5.example.com', 'anytls')
      ),
      ranked: ['TCP-5'],
      stored: poolOf(['HY2-1', 'HY2-2', 'TCP-1', 'TCP-2', 'TCP-3', 'TCP-4']),
      livenessProbe: aliveAll(['HY2-1', 'HY2-2', 'TCP-1', 'TCP-2', 'TCP-3', 'TCP-4']),
      evidence: new Map(),
      protectedMembers: () => {
        checks += 1
        return checks === 1 ? new Set() : new Set(['HY2-2'])
      }
    })
    assert.equal((await run(toctouExcess)).changed, false)
    assert.equal(checks, 2)
    assert.equal(
      toctouExcess.logs.some((line) => line.includes('deferred retiring excess UDP member HY2-2: became active')),
      true
    )

    // 6) DNS 预解析在 UDP 触顶时优先分配名额给前 24 名非 UDP 候选，避免排在前面的大量 UDP 挤占 TCP 真实 IP 解析额度
    const manyUdp = Array.from({ length: 24 }, (_, i) =>
      entry(`UDP-TOP-${i + 1}`, `ut${i + 1}.example.com`, 'hysteria2')
    )
    const dnsPriorityWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-IN', 'uin.example.com', 'hysteria2'),
        entry('TCP-IN1', 't1.example.com', 'trojan'),
        entry('TCP-IN2', 't2.example.com', 'trojan'),
        entry('TCP-IN3', 't3.example.com', 'trojan'),
        entry('TCP-IN4', 't4.example.com', 'trojan'),
        ...manyUdp,
        entry('TCP-DUP', 'tdup.example.com', 'trojan'),
        entry('TCP-UNIQ', 'tuniq.example.com', 'trojan')
      ),
      ranked: [...manyUdp.map((e) => e.candidate.name), 'TCP-DUP', 'TCP-UNIQ'],
      stored: poolOf(['HY2-IN', 'TCP-IN1', 'TCP-IN2', 'TCP-IN3', 'TCP-IN4']),
      livenessProbe: aliveAll(['HY2-IN', 'TCP-IN1', 'TCP-IN2', 'TCP-IN3', 'TCP-IN4']),
      resolvedDomains: new Map([
        ['t1.example.com', ['203.0.113.0/24']],
        ['tdup.example.com', ['203.0.113.0/24']],
        ['tuniq.example.com', ['198.51.100.0/24']]
      ])
    })
    await run(dnsPriorityWorld)
    assert.deepEqual(membersOf(dnsPriorityWorld), [
      'HY2-IN',
      'TCP-IN1',
      'TCP-IN2',
      'TCP-IN3',
      'TCP-IN4',
      'TCP-UNIQ'
    ])
  })

  it('purifies retiredAtMs cooldown so healthy excess-udp retirement is never penalized while degraded retirement keeps 2h anti-flap cooldown', async () => {
    const aliveAll = (names: readonly string[]) =>
      livenessOf(Object.fromEntries(names.map((name) => [name, true])))
    const catalog = catalogOf(
      entry('HY2-1', 'u1.example.com', 'hysteria2'),
      entry('HY2-EXCESS', 'u2.example.com', 'hysteria2'),
      entry('TCP-BAD', 'tbad.example.com', 'trojan'),
      entry('TCP-2', 't2.example.com', 'trojan'),
      entry('TCP-3', 't3.example.com', 'trojan'),
      entry('TCP-4', 't4.example.com', 'trojan'),
      entry('TCP-5', 't5.example.com', 'anytls'),
      entry('TCP-6', 't6.example.com', 'anytls')
    )
    const world = worldOf({
      catalog,
      ranked: ['TCP-5', 'TCP-6'],
      stored: poolOf(['HY2-1', 'HY2-EXCESS', 'TCP-BAD', 'TCP-2', 'TCP-3', 'TCP-4']),
      livenessProbe: aliveAll(['HY2-1', 'HY2-EXCESS', 'TCP-BAD', 'TCP-2', 'TCP-3', 'TCP-4']),
      evidence: new Map([
        [
          'TCP-BAD',
          {
            tier: 'bad',
            failureRate: 0.02,
            upperBound: 0.03,
            attempts: 500,
            evictions24h: 2,
            evictions72h: 2
          }
        ]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(world)).changed, true)
    assert.ok('TCP-BAD' in (world.stored?.retiredAtMs ?? {}), 'degraded target enters 2h cooldown')
    assert.equal(
      'HY2-EXCESS' in (world.stored?.retiredAtMs ?? {}),
      false,
      'healthy excess-udp convergence must NOT be penalized in retiredAtMs'
    )
  })

  it('skips open-circuit hosts during non-empty admission/replacement while allowing soft fallback only on an empty pool', async () => {
    const catalog = catalogOf(
      entry('TCP-A', 'a.example.com', 'trojan'),
      entry('TCP-B', 'b.example.com', 'trojan'),
      entry('TCP-C', 'c.example.com', 'trojan'),
      entry('TCP-D', 'd.example.com', 'trojan'),
      entry('TCP-E', 'e.example.com', 'trojan'),
      entry('CIRCUIT-1', 'dying.example.com', 'trojan'),
      entry('HEALTHY-F', 'f.example.com', 'trojan')
    )
    // 1) 非空池补位跳过物理入口熔断的 CIRCUIT-1，直接选中 HEALTHY-F
    const nonEmpty = worldOf({
      catalog,
      ranked: ['CIRCUIT-1', 'HEALTHY-F'],
      stored: poolOf(['TCP-A', 'TCP-B', 'TCP-C', 'TCP-D', 'TCP-E']),
      livenessProbe: livenessOf({
        'TCP-A': true,
        'TCP-B': true,
        'TCP-C': true,
        'TCP-D': true,
        'TCP-E': true
      }),
      openCircuitHosts: new Set(['dying.example.com'])
    })
    await run(nonEmpty)
    assert.deepEqual(membersOf(nonEmpty), [
      'TCP-A',
      'TCP-B',
      'TCP-C',
      'TCP-D',
      'TCP-E',
      'HEALTHY-F'
    ])
    assert.equal(
      nonEmpty.walkCalls.flat().includes('CIRCUIT-1'),
      false,
      'must not even probe open-circuit host when healthy candidate exists'
    )

    // 2) 非空池当仅剩熔断主机候选时，绝不硬塞熔断主机入池，且进入 5m 精准冷却（不触发 15s 空转 bootstrap 重试）
    const nonEmptyOnlyCircuit = worldOf({
      catalog: catalogOf(
        entry('TCP-A', 'a.example.com', 'trojan'),
        entry('CIRCUIT-1', 'dying.example.com', 'trojan')
      ),
      ranked: ['CIRCUIT-1'],
      stored: poolOf(['TCP-A']),
      livenessProbe: livenessOf({ 'TCP-A': true }),
      openCircuitHosts: new Set(['dying.example.com'])
    })
    const circuitOutcome = await run(nonEmptyOnlyCircuit)
    assert.deepEqual(membersOf(nonEmptyOnlyCircuit), ['TCP-A'])
    assert.equal(circuitOutcome.memory.fillRetryAtMs, START + HOST_CIRCUIT_OPEN_MS)
    assert.equal(circuitOutcome.needsBootstrapRetry, false)

    // 3) 空池极小单机订阅：全部候选在熔断主机上时软回退兜底，不留 0/6 空池
    const emptyFallback = worldOf({
      catalog: catalogOf(entry('CIRCUIT-1', 'dying.example.com', 'trojan')),
      ranked: ['CIRCUIT-1'],
      openCircuitHosts: new Set(['dying.example.com'])
    })
    await run(emptyFallback)
    assert.deepEqual(membersOf(emptyFallback), ['CIRCUIT-1'])

    // 4) 仅在位老成员位于熔断主机上、已无其它未入池候选时，绝不误判 circuit-blocked
    const memberOnlyCircuit = worldOf({
      catalog: catalogOf(entry('CIRCUIT-1', 'dying.example.com', 'trojan')),
      ranked: ['CIRCUIT-1'],
      stored: poolOf(['CIRCUIT-1']),
      livenessProbe: livenessOf({ 'CIRCUIT-1': true }),
      openCircuitHosts: new Set(['dying.example.com'])
    })
    const memberOnlyOutcome = await run(memberOnlyCircuit)
    assert.equal(memberOnlyOutcome.memory.fillRetryAtMs, 0)
  })

  it('commits Tier-3 UDP fallback retirements when all healthy TCP candidates are exhausted, preserves Invariant 8 on concurrent UDP-reduction skip, reports exact defer reasons, and converges back to TCP once TCP recovers', async () => {
    // 1) 复现 2026-12-29 线上死锁：池内 5 个空闲 bad TCP + 1 个在位健康 UDP（🇲🇽 墨西哥 01），池外唯一 TCP 探活失败，仅剩 5 个健康 UDP 替补
    const badTcpEv: NodeEvidence = {
      tier: 'bad',
      attempts: 500,
      failureRate: 0.05,
      upperBound: 0.07,
      evictions24h: 2,
      evictions72h: 2,
      clientDisconnects24h: 1,
      clientDisconnects72h: 1
    }
    const entries = [
      entry('新加坡-优化-GPT', 't1.example.com', 'vmess'),
      entry('🇸🇬 新加坡 02', 't2.example.com', 'anytls'),
      entry('日本JP-A', 't3.example.com', 'anytls'),
      entry('🇲🇽 墨西哥 01', 'u1.example.com', 'hysteria2'),
      entry('🇯🇵 日本 02', 't4.example.com', 'anytls'),
      entry('日本-优化3', 't5.example.com', 'vmess'),
      entry('🇦🇺 澳大利亚 01', 't6.example.com', 'trojan'),
      entry('🇩🇪 德国 01', 'u2.example.com', 'hysteria2'),
      entry('🇫🇷 法国 01', 'u3.example.com', 'hysteria2'),
      entry('🇬🇧 英国 01', 'u4.example.com', 'hysteria2'),
      entry('🇨🇦 加拿大 01', 'u5.example.com', 'hysteria2'),
      entry('🇳🇱 荷兰 01', 'u6.example.com', 'hysteria2')
    ]
    const evidence = new Map<string, NodeEvidence>([
      ['新加坡-优化-GPT', badTcpEv],
      ['🇸🇬 新加坡 02', badTcpEv],
      ['日本JP-A', badTcpEv],
      ['🇯🇵 日本 02', badTcpEv],
      ['日本-优化3', badTcpEv]
    ])
    const poolStart = markEvictionReload(
      poolOf(['新加坡-优化-GPT', '🇸🇬 新加坡 02', '日本JP-A', '🇲🇽 墨西哥 01', '🇯🇵 日本 02', '日本-优化3']),
      START
    )
    const world = worldOf({
      catalog: catalogOf(...entries),
      ranked: entries.map((e) => e.candidate.name),
      stored: poolStart,
      nowMs: START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS + 1_000,
      livenessProbe: livenessOf(Object.fromEntries(poolStart.members.map((m) => [m.name, true]))),
      evidence,
      protectedMembers: new Set(['🇲🇽 墨西哥 01']),
      failing: new Set(['🇦🇺 澳大利亚 01'])
    })

    const out1 = await run(world)
    assert.equal(out1.changed, true, 'must retire all 5 degraded TCP seats via Tier-3 UDP fallback instead of deadlocking')
    assert.equal(world.applied.length, 1)
    assert.equal(membersOf(world).length, 6)
    assert.ok(membersOf(world).includes('🇲🇽 墨西哥 01'))
    assert.equal(
      membersOf(world).filter((n) => evidence.get(n)?.tier === 'bad').length,
      0,
      '0 bad seats remain after single emergency reload'
    )
    assert.equal(
      world.logs.some((line) => line.includes('became active during replacement probe')),
      false,
      'must not log false became-active reason'
    )

    // 2) 1 小时后健康 TCP（🇦🇺 澳大利亚 01）恢复，excess-udp 紧急收敛自动将其换入并削减冗余 UDP 席位
    world.failing.delete('🇦🇺 澳大利亚 01')
    world.nowMs += INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS + 1_000
    world.livenessProbe = livenessOf(Object.fromEntries(membersOf(world).map((n) => [n, true])))
    const out2 = await run(world)
    assert.equal(out2.changed, true)
    assert.ok(membersOf(world).includes('🇦🇺 澳大利亚 01'), 'excess-udp convergence must reclaim seat for recovered healthy TCP')

    // 3) 混合并发守卫：若同轮「清退 UDP 换入 TCP」因并发变活跃被跳过，即使后续计划标了 usedUdpFallback 也必须拦截并标记 deferReason=udp-cap；excess-udp 永不接受 UDP 替补
    const candMap = new Map(entries.map((e) => [e.candidate.name, e.candidate]))
    const hybridState = poolOf(['🇲🇽 墨西哥 01', '新加坡-优化-GPT', '🇸🇬 新加坡 02', '日本JP-A', '🇯🇵 日本 02', '日本-优化3'])
    const hybrid = splitConfirmedRetirePlans(
      [
        {
          target: { name: '🇲🇽 墨西哥 01', reason: 'degraded', tier: 'bad', evictions24h: 2, evictions72h: 2, clientDisconnects24h: 0, clientDisconnects72h: 0 },
          replacement: '🇦🇺 澳大利亚 01',
          detail: 'tcp'
        },
        {
          target: { name: '日本JP-A', reason: 'degraded', tier: 'bad', evictions24h: 2, evictions72h: 2, clientDisconnects24h: 0, clientDisconnects72h: 0 },
          replacement: '🇩🇪 德国 01',
          detail: 'udp-tier3',
          usedUdpFallback: true
        }
      ],
      new Set(['🇲🇽 墨西哥 01']),
      { state: hybridState, candidateByName: candMap }
    )
    assert.deepEqual(hybrid.confirmed, [])
    assert.equal(hybrid.deferred.length, 2)
    assert.equal(hybrid.deferred.find((d) => d.target.name === '🇲🇽 墨西哥 01')?.deferReason, 'became-active')
    assert.equal(hybrid.deferred.find((d) => d.target.name === '日本JP-A')?.deferReason, 'udp-cap')

    // 4) excess-udp 严禁拿 UDP 顶替（即使误传 usedUdpFallback: true），且正确记录 udp-cap 原因
    const excessReject = splitConfirmedRetirePlans(
      [
        {
          target: { name: '🇲🇽 墨西哥 01', reason: 'excess-udp', tier: 'unknown', evictions24h: 0, evictions72h: 0, clientDisconnects24h: 0, clientDisconnects72h: 0 },
          replacement: '🇩🇪 德国 01',
          detail: 'udp',
          usedUdpFallback: true
        }
      ],
      new Set(),
      { state: hybridState, candidateByName: candMap }
    )
    assert.deepEqual(excessReject.confirmed, [])
    assert.equal(excessReject.deferred[0]?.deferReason, 'udp-cap')

    // 5) 端到端验证：当 U1 在探活期间临时变活跃被跳过，retireFrequentDeadIncumbent 对顺延 UDP 计划准确打印 udp-cap 日志而非误报 became active
    const e2eCatalog = catalogOf(
      entry('U1', 'u1.example.com', 'hysteria2'),
      entry('T1', 't1.example.com', 'trojan'),
      entry('T2', 't2.example.com', 'trojan'),
      entry('T3', 't3.example.com', 'trojan'),
      entry('T4', 't4.example.com', 'trojan'),
      entry('T5', 't5.example.com', 'trojan'),
      entry('T6', 't6.example.com', 'trojan'),
      entry('U2', 'u2.example.com', 'hysteria2')
    )
    let protectReadCount = 0
    const e2eWorld = worldOf({
      catalog: e2eCatalog,
      ranked: ['T6', 'U2'],
      stored: markEvictionReload(poolOf(['T1', 'T2', 'T3', 'T4', 'T5', 'U1']), START),
      nowMs: START + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS + 1_000,
      livenessProbe: livenessOf({ U1: true, T1: true, T2: true, T3: true, T4: true, T5: true }),
      evidence: new Map<string, NodeEvidence>([
        ['U1', badTcpEv],
        ['T1', badTcpEv]
      ]),
      protectedMembers: () => {
        protectReadCount += 1
        return protectReadCount === 1 ? new Set<string>() : new Set<string>(['U1'])
      }
    })
    const e2eOut = await run(e2eWorld)
    assert.equal(e2eOut.changed, false)
    assert.ok(e2eWorld.logs.some((l) => l.includes('U1: became active during replacement probe')))
    assert.ok(e2eWorld.logs.some((l) => l.includes('T1: skipped to respect max UDP seats (1)')))
  })

  it('enforces unified 4-tier SSOT across fillSeats and retirement: clean Bucket-3 TCP beats untested UDP on cold build, non-empty pool rejects degraded Bucket 3, empty pool falls back to Tier 4, and dead/circuit-open TCP never leaks extra UDP or spams convergence', async () => {
    const cleanFallbackEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.02,
      upperBound: 0.04,
      attempts: 500,
      failureEvents: 5,
      evictions72h: 0,
      clientDisconnects72h: 0,
      outages72h: 0
    }
    const degradedOutageEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.01,
      upperBound: 0.02,
      attempts: 500,
      failureEvents: 2,
      outages72h: 1
    }
    const degradedHighRateEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.09,
      upperBound: 0.14,
      attempts: 200,
      failureEvents: 10
    }

    // 1) 冷建池（fillSeats）：即使 0 样本 UDP 排在最前，仍先收完 5 个干净 Bucket-3 TCP 再放 1 个尾部 UDP，且绝不收劣化 Bucket 3
    const coldFillWorld = worldOf({
      catalog: catalogOf(
        entry('UDP-1', 'u1.a.net', 'hysteria2'),
        entry('UDP-2', 'u2.b.net', 'hysteria2'),
        entry('TCP-B3-1', 't1.c.net', 'vmess'),
        entry('TCP-B3-2', 't2.d.net', 'vmess'),
        entry('TCP-B3-3', 't3.e.net', 'vmess'),
        entry('TCP-B3-4', 't4.f.net', 'vmess'),
        entry('TCP-B3-5', 't5.g.net', 'vmess'),
        entry('TCP-OUTAGE', 't6.h.net', 'trojan'),
        entry('TCP-HIGHRATE', 't7.i.net', 'trojan')
      ),
      ranked: [
        'UDP-1',
        'UDP-2',
        'TCP-OUTAGE',
        'TCP-HIGHRATE',
        'TCP-B3-1',
        'TCP-B3-2',
        'TCP-B3-3',
        'TCP-B3-4',
        'TCP-B3-5'
      ],
      evidence: new Map([
        ['TCP-B3-1', cleanFallbackEv],
        ['TCP-B3-2', cleanFallbackEv],
        ['TCP-B3-3', cleanFallbackEv],
        ['TCP-B3-4', cleanFallbackEv],
        ['TCP-B3-5', cleanFallbackEv],
        ['TCP-OUTAGE', degradedOutageEv],
        ['TCP-HIGHRATE', degradedHighRateEv]
      ])
    })
    await run(coldFillWorld)
    assert.deepEqual(membersOf(coldFillWorld), [
      'TCP-B3-1',
      'TCP-B3-2',
      'TCP-B3-3',
      'TCP-B3-4',
      'TCP-B3-5',
      'UDP-1'
    ])

    // 2) 空池全灭兜底 Tier 4（degradedTcp 先于 degradedUdp），而非空池绝不拿劣化 Bucket 3 补空
    const emptyTier4Tcp = worldOf({
      catalog: catalogOf(
        entry('DEG-UDP', 'du.a.net', 'hysteria2'),
        entry('DEG-TCP', 'dt.b.net', 'trojan')
      ),
      ranked: ['DEG-UDP', 'DEG-TCP'],
      evidence: new Map([
        ['DEG-UDP', degradedOutageEv],
        ['DEG-TCP', degradedHighRateEv]
      ])
    })
    await run(emptyTier4Tcp)
    assert.deepEqual(membersOf(emptyTier4Tcp), ['DEG-TCP'], 'empty pool admits Tier 4 TCP once to prevent starvation, then stops once non-empty')

    const emptyTier4UdpOnly = worldOf({
      catalog: catalogOf(entry('DEG-UDP', 'du.a.net', 'hysteria2')),
      ranked: ['DEG-UDP'],
      evidence: new Map([['DEG-UDP', degradedOutageEv]])
    })
    await run(emptyTier4UdpOnly)
    assert.deepEqual(membersOf(emptyTier4UdpOnly), ['DEG-UDP'])

    // 3) fallbackTcp 撞 16 探预算且第 17 个未测时绝不放行 UDP；且 fallbackTcp 遇 blocked（unverified）立即安全中止
    const seventeenFallback = Array.from({ length: 17 }, (_, i) => `FT-${i + 1}`)
    const fallbackBudgetWorld = worldOf({
      catalog: catalogOf(
        entry('U-IN', 'uin.a.net', 'hysteria2'),
        entry('U-NEXT', 'unext.b.net', 'hysteria2'),
        ...seventeenFallback.map((n, i) => entry(n, `ft${i}.c${i}.net`, 'vmess'))
      ),
      ranked: ['U-NEXT', ...seventeenFallback],
      failing: new Set(seventeenFallback),
      stored: poolOf(['U-IN']),
      livenessProbe: livenessOf({ 'U-IN': true }),
      evidence: new Map(seventeenFallback.map((n) => [n, cleanFallbackEv]))
    })
    await run(fallbackBudgetWorld)
    assert.deepEqual(membersOf(fallbackBudgetWorld), ['U-IN'], 'must never leak extra UDP when 17th clean fallback TCP remains untested')

    const blockedFallbackWorld = worldOf({
      catalog: catalogOf(entry('FT-1', 'ft1.a.net', 'vmess'), entry('U-1', 'u1.b.net', 'hysteria2')),
      ranked: ['U-1', 'FT-1'],
      walkMode: 'unverified',
      evidence: new Map([['FT-1', cleanFallbackEv]])
    })
    const blockedOut = await run(blockedFallbackWorld)
    assert.deepEqual(membersOf(blockedFallbackWorld), [])
    assert.equal(blockedOut.memory.fillRetryAtMs, 0)

    // 4) 唯一池外干净 TCP 处于 5m 物理入口短路熔断期时，严禁软破 MAX_UDP_POOL_SEATS 偷渡第 2 席 UDP
    const circuitNoUdpBreakWorld = worldOf({
      catalog: catalogOf(
        entry('U-IN', 'uin.a.net', 'hysteria2'),
        entry('U-EXTRA', 'uex.b.net', 'hysteria2'),
        entry('TCP-CIRCUIT', 'dying.c.net', 'trojan')
      ),
      ranked: ['TCP-CIRCUIT', 'U-EXTRA'],
      stored: poolOf(['U-IN']),
      livenessProbe: livenessOf({ 'U-IN': true }),
      openCircuitHosts: new Set(['dying.c.net'])
    })
    await run(circuitNoUdpBreakWorld)
    assert.deepEqual(
      membersOf(circuitNoUdpBreakWorld),
      ['U-IN'],
      'temporary 5m host circuit breaker on clean TCP must not break MAX_UDP_POOL_SEATS'
    )

    // 5) 池外静态目录仅剩离线无延迟死 TCP（不在 ranked 列表内）时，超标 UDP 收敛零探测、零 deferred 日志噪音
    const deadStaticTcpWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.a.net', 'hysteria2'),
        entry('HY2-2', 'u2.b.net', 'hysteria2'),
        entry('T1', 't1.c.net', 'trojan'),
        entry('T2', 't2.d.net', 'trojan'),
        entry('T3', 't3.e.net', 'trojan'),
        entry('T4', 't4.f.net', 'trojan'),
        entry('DEAD-NO-DELAY-TCP', 'dead.g.net', 'trojan')
      ),
      ranked: [],
      stored: poolOf(['HY2-1', 'HY2-2', 'T1', 'T2', 'T3', 'T4']),
      livenessProbe: livenessOf({ 'HY2-1': true, 'HY2-2': true, T1: true, T2: true, T3: true, T4: true }),
      evidence: new Map(),
      protectedMembers: new Set()
    })
    assert.equal((await run(deadStaticTcpWorld)).changed, false)
    assert.deepEqual(deadStaticTcpWorld.walkCalls, [])
    assert.deepEqual(deadStaticTcpWorld.logs, [])
  })
})
