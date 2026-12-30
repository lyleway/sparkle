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

  it('admits top-quality candidates equally across TCP and UDP/QUIC without protocol quotas and supports seamless 5->6 upgrades', async () => {
    // 1) 质量靠前的 HY2/TUIC 与 TCP 同等按排位竞争凑满 6 席（零人为协议配额）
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
      ['日本 HY2-1', '韩国 HY2-2', '新加坡 HY2-3', '美国 TUIC-4', '台湾 TCP-1', '新加坡 TCP-2'],
      'admits strictly top 6 ranked candidates regardless of TCP/UDP protocol'
    )

    // 2) 纯 UDP 订阅同样无缝凑满 6 席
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

    // 3) 线上旧 5 席池平滑升级到 6 席：按最高质量排位补齐第 6 席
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
      'JP-HY2'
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
      '韩国 TCP',
      '新加坡 TCP'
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
      '韩国 TCP',
      '新加坡 TCP'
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

    // 4) 同轮刚完成 fillSeats 后若池内仍存在空闲劣化席位，合并在同一次重载内一并清退
    const coalesceRetire = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('BAD-2', 'u2.example.com', 'trojan'),
        entry('TCP-1', 't1.example.com', 'trojan'),
        entry('TCP-2', 't2.example.com', 'trojan'),
        entry('TCP-3', 't3.example.com', 'trojan'),
        entry('TCP-4', 't4.example.com', 'anytls'),
        entry('HY2-5', 'u5.example.com', 'hysteria2')
      ),
      ranked: ['TCP-4', 'HY2-5'],
      stored: poolOf(['HY2-1', 'BAD-2', 'TCP-1', 'TCP-2', 'TCP-3']),
      livenessProbe: aliveAll(['HY2-1', 'BAD-2', 'TCP-1', 'TCP-2', 'TCP-3']),
      evidence: new Map([['BAD-2', badEv]]),
      protectedMembers: new Set(['HY2-1'])
    })
    const coalesceOutcome = await run(coalesceRetire)
    assert.equal(coalesceOutcome.changed, true)
    assert.equal(coalesceRetire.applied.length, 1, 'fills 5->6 and retires BAD-2 in 1 reload')
    assert.deepEqual(membersOf(coalesceRetire), [
      'HY2-1',
      'TCP-4',
      'TCP-1',
      'TCP-2',
      'TCP-3',
      'HY2-5'
    ])

    // 5) splitConfirmedRetirePlans 并发二次复核：临时变活跃目标被延后为 became-active，空闲劣化目标正常提交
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
      new Set(['U1'])
    )
    assert.equal(split.confirmed.length, 1)
    assert.equal(split.confirmed[0].target.name, 'T1')
    assert.equal(split.deferred.length, 1)
    assert.equal(split.deferred[0].target.name, 'U1')
    assert.equal(split.deferred[0].deferReason, 'became-active')
  })

  it('enforces pure quality-first admission across TCP and UDP: skips failing/poor-probe/high-headTimeout candidates beyond 8 probes and enforces probe budget cap', async () => {
    // 1) 前 10 个候选失效（> 8），第 11 个优质候选无论协议仍正常补齐，不受旧 8-probe 单批截断限制
    const failingNames = Array.from({ length: 10 }, (_, i) => `坏节点-${i + 1}`)
    const beyondEightWorld = worldOf({
      catalog: catalogOf(
        entry('日本JP-HY2', 'u1.example.com', 'hysteria2'),
        entry('新加坡 V2', 't0a.example.com', 'trojan'),
        entry('日本 V1', 't0b.example.com', 'trojan'),
        entry('台湾 01', 't0c.example.com', 'trojan'),
        entry('美国 01', 't0d.example.com', 'anytls'),
        ...failingNames.map((name, i) => entry(name, `ft${i + 1}.example.com`, 'trojan')),
        entry('台湾 02', 'tw02.example.com', 'anytls')
      ),
      ranked: [...failingNames, '台湾 02'],
      failing: new Set(failingNames),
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

    // 2) 优质 HY2 与 TCP 同等按质量竞争，且同域严格去重直至异域耗尽才放宽
    const equalQualityWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-1', 'u1.example.com', 'hysteria2'),
        entry('HY2-2', 'u2.example.com', 'hysteria2'),
        entry('TCP-1', '203.0.113.1', 'trojan'),
        entry('TCP-同域', '203.0.113.2', 'trojan'),
        entry('TCP-3', '198.51.100.1', 'trojan'),
        entry('TCP-4', '192.0.2.1', 'trojan'),
        entry('TCP-5', '198.19.1.1', 'trojan')
      ),
      ranked: ['TCP-同域', 'HY2-2'],
      stored: poolOf(['HY2-1', 'TCP-1', 'TCP-3', 'TCP-4', 'TCP-5']),
      livenessProbe: livenessOf({
        'HY2-1': true,
        'TCP-1': true,
        'TCP-3': true,
        'TCP-4': true,
        'TCP-5': true
      })
    })
    await run(equalQualityWorld)
    assert.deepEqual(membersOf(equalQualityWorld), ['HY2-1', 'TCP-1', 'TCP-3', 'TCP-4', 'TCP-5', 'HY2-2'])

    // 3) 预算耗尽保护：目录里有 20 个失效候选，单席最多探 16 个后暂停补位并进入冷却
    const twentyBad = Array.from({ length: 20 }, (_, i) => `N-${i + 1}`)
    const budgetCapWorld = worldOf({
      catalog: catalogOf(
        entry('A', 'a.example.com', 'hysteria2'),
        entry('B', 'b.example.com', 'trojan'),
        entry('C', 'c.example.com', 'trojan'),
        entry('D', 'd.example.com', 'trojan'),
        entry('E', 'e.example.com', 'trojan'),
        ...twentyBad.map((name, i) => entry(name, `cap${i + 1}.example.com`, 'trojan'))
      ),
      ranked: twentyBad,
      failing: new Set(twentyBad),
      stored: poolOf(['A', 'B', 'C', 'D', 'E']),
      livenessProbe: livenessOf({ A: true, B: true, C: true, D: true, E: true })
    })
    const budgetOutcome = await run(budgetCapWorld)
    assert.equal(membersOf(budgetCapWorld).length, 5)
    assert.ok(budgetOutcome.memory.fillRetryAtMs > START)
  })

  it('enforces admission-only probe quality gate (lazy-loaded with 0 calls in steady state), never retires healthy incumbents on probe noise, and retires bad seats with TOCTOU guard', async () => {
    const aliveAll = (names: readonly string[]) =>
      livenessOf(Object.fromEntries(names.map((name) => [name, true])))
    const poorAdmissionProbe = {
      samples: 5,
      timeouts: 2,
      timeoutRate: 0.4,
      maxDelayMs: 320,
      latestFailed: false,
      alive: true,
      severeSpikes: 0,
      poorForAdmission: true
    }
    const catalog = catalogOf(
      entry('韩国KR-HY2', 'u1.example.com', 'hysteria2'),
      entry('德国-优化', 'de.example.com', 'vmess'),
      entry('零损在位席', 'inc.example.com', 'anytls'),
      entry('单次事故席', 'solo.example.com', 'vmess'),
      entry('新加坡 V2', 'sgv2.example.com', 'trojan'),
      entry('日本 V1', 'jpv1.example.com', 'trojan'),
      entry('垃圾探活替补', 'trash.example.com', 'trojan'),
      entry('日本JP-HY2', 'u2.example.com', 'hysteria2'),
      entry('印度-优化', 'in.example.com', 'vmess')
    )

    // 1) 稳态 6/6 全健康池（即使某在位席有 poorForAdmission 探活历史、或仅有单次事故）：0 淘汰、0 重载、且零调用 loadProbeQuality
    const steadyWorld = worldOf({
      catalog,
      ranked: ['垃圾探活替补', '日本JP-HY2'],
      stored: poolOf(['韩国KR-HY2', '零损在位席', '单次事故席', '新加坡 V2', '日本 V1', '印度-优化']),
      livenessProbe: aliveAll(['韩国KR-HY2', '零损在位席', '单次事故席', '新加坡 V2', '日本 V1', '印度-优化']),
      evidence: new Map([
        ['韩国KR-HY2', { tier: 'proven', failureRate: 0.0003, upperBound: 0.001, attempts: 9000 }],
        ['单次事故席', { tier: 'unknown', failureRate: 0.01, upperBound: 0.03, attempts: 500, evictions72h: 1, outages72h: 1 }]
      ]),
      probeQuality: new Map([
        ['零损在位席', poorAdmissionProbe],
        ['垃圾探活替补', poorAdmissionProbe]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(steadyWorld)).changed, false)
    assert.deepEqual(steadyWorld.applied, [])
    assert.equal(steadyWorld.probeQualityLoads, 0, 'steady-state healthy pool must never waste controller IO loading probe quality')

    // 2) 真实业务 bad 席位淘汰时，按需加载一次探活质量并严格拦截 垃圾探活替补，换入健康 日本JP-HY2，且记 2h retiredAtMs
    const retireWorld = worldOf({
      catalog,
      ranked: ['垃圾探活替补', '日本JP-HY2'],
      stored: markEvictionReload(
        poolOf(['韩国KR-HY2', '德国-优化', '零损在位席', '单次事故席', '新加坡 V2', '日本 V1']),
        START
      ),
      nowMs: START + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS,
      livenessProbe: aliveAll(['韩国KR-HY2', '德国-优化', '零损在位席', '单次事故席', '新加坡 V2', '日本 V1']),
      evidence: new Map([
        ['韩国KR-HY2', { tier: 'proven', failureRate: 0.0003, upperBound: 0.001, attempts: 9000 }],
        ['德国-优化', { tier: 'bad', failureRate: 0.128, upperBound: 0.22, attempts: 78, evictions72h: 1 }],
        ['单次事故席', { tier: 'unknown', failureRate: 0.01, upperBound: 0.03, attempts: 500, evictions72h: 1, outages72h: 1 }]
      ]),
      probeQuality: new Map([
        ['零损在位席', poorAdmissionProbe],
        ['垃圾探活替补', poorAdmissionProbe]
      ]),
      protectedMembers: new Set(['韩国KR-HY2'])
    })

    const out = await run(retireWorld)
    assert.equal(out.changed, true)
    assert.equal(retireWorld.applied.length, 1)
    assert.equal(retireWorld.probeQualityLoads, 1)
    assert.deepEqual(membersOf(retireWorld), [
      '韩国KR-HY2',
      '日本JP-HY2',
      '零损在位席',
      '单次事故席',
      '新加坡 V2',
      '日本 V1'
    ])
    assert.equal(membersOf(retireWorld).includes('垃圾探活替补'), false)
    assert.ok('德国-优化' in (retireWorld.stored?.retiredAtMs ?? {}))

    // 3) TOCTOU 复核：探测替补期间 bad 席位变为活跃 → 放弃淘汰、零重载
    let checks = 0
    const toctouWorld = worldOf({
      catalog: catalogOf(
        entry('A', 'a.example.com', 'trojan'),
        entry('BAD-REAL', 'bf.example.com', 'trojan'),
        entry('B', 'b.example.com', 'trojan'),
        entry('C', 'c.example.com', 'trojan'),
        entry('D', 'd.example.com', 'trojan'),
        entry('E', 'e.example.com', 'trojan'),
        entry('GOOD-NEW', 'gn.example.com', 'anytls')
      ),
      ranked: ['GOOD-NEW'],
      stored: poolOf(['A', 'BAD-REAL', 'B', 'C', 'D', 'E']),
      livenessProbe: aliveAll(['A', 'BAD-REAL', 'B', 'C', 'D', 'E']),
      evidence: new Map([
        ['BAD-REAL', { tier: 'bad', failureRate: 0.15, upperBound: 0.25, attempts: 80, evictions24h: 2, evictions72h: 2 }]
      ]),
      protectedMembers: () => {
        checks += 1
        return checks === 1 ? new Set() : new Set(['BAD-REAL'])
      }
    })
    assert.equal((await run(toctouWorld)).changed, false)
    assert.equal(checks, 2)
    assert.equal(
      toctouWorld.logs.some((line) => line.includes('deferred retiring degraded member BAD-REAL: became active')),
      true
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

    // 2) 非空池当仅剩熔断主机候选时，绝不硬塞熔断主机入池，且进入 5m 精准冷却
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

  it('enforces unified 3-tier pure quality-first SSOT across fillSeats and retirement: clean fallback beats degraded, non-empty rejects degraded, and empty pool falls back once to prevent starvation', async () => {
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

    // 1) 冷建池：Tier 1（HY2/TCP 优质）→ Tier 2（干净老牌）→ 绝不收 Tier 3 劣化候选
    const coldFillWorld = worldOf({
      catalog: catalogOf(
        entry('HY2-PRI', 'u1.a.net', 'hysteria2'),
        entry('TCP-PRI', 't0.b.net', 'anytls'),
        entry('FB-1', 't1.c.net', 'vmess'),
        entry('FB-2', 't2.d.net', 'vmess'),
        entry('FB-3', 't3.e.net', 'vmess'),
        entry('FB-4', 't4.f.net', 'hysteria2'),
        entry('DEG-OUTAGE', 't6.h.net', 'trojan'),
        entry('DEG-HIGHRATE', 't7.i.net', 'trojan')
      ),
      ranked: [
        'DEG-OUTAGE',
        'DEG-HIGHRATE',
        'FB-1',
        'HY2-PRI',
        'FB-2',
        'TCP-PRI',
        'FB-3',
        'FB-4'
      ],
      evidence: new Map([
        ['FB-1', cleanFallbackEv],
        ['FB-2', cleanFallbackEv],
        ['FB-3', cleanFallbackEv],
        ['FB-4', cleanFallbackEv],
        ['DEG-OUTAGE', degradedOutageEv],
        ['DEG-HIGHRATE', degradedHighRateEv]
      ])
    })
    await run(coldFillWorld)
    assert.deepEqual(membersOf(coldFillWorld), [
      'HY2-PRI',
      'TCP-PRI',
      'FB-1',
      'FB-2',
      'FB-3',
      'FB-4'
    ])

    // 2) 空池全灭兜底 Tier 3 一次防饿死，一旦非空立即停止绝不拿劣化候选填满其余 5 席
    const emptyTier3 = worldOf({
      catalog: catalogOf(
        entry('DEG-1', 'd1.a.net', 'hysteria2'),
        entry('DEG-2', 'd2.b.net', 'trojan')
      ),
      ranked: ['DEG-1', 'DEG-2'],
      evidence: new Map([
        ['DEG-1', degradedOutageEv],
        ['DEG-2', degradedHighRateEv]
      ])
    })
    await run(emptyTier3)
    assert.deepEqual(membersOf(emptyTier3), ['DEG-1'])

    // 3) fallback 遇 blocked（unverified）立即安全中止且不设长冷却
    const blockedWorld = worldOf({
      catalog: catalogOf(entry('FT-1', 'ft1.a.net', 'vmess')),
      ranked: ['FT-1'],
      walkMode: 'unverified',
      evidence: new Map([['FT-1', cleanFallbackEv]])
    })
    const blockedOut = await run(blockedWorld)
    assert.deepEqual(membersOf(blockedWorld), [])
    assert.equal(blockedOut.memory.fillRetryAtMs, 0)
  })

  it('prefetches DNS for targets[0] during incumbent retirement so a deferred target retains resolved IP /24 protection', async () => {
    const badEv: NodeEvidence = {
      tier: 'bad',
      failureRate: 0.2,
      upperBound: 0.3,
      attempts: 100,
      evictions24h: 2,
      evictions72h: 2
    }
    const world = worldOf({
      catalog: catalogOf(
        entry('BAD-0', 'bad0.edge.net'),
        entry('BAD-1', 'bad1.edge.net'),
        entry('OK-2', 'ok2.edge.net'),
        entry('OK-3', 'ok3.edge.net'),
        entry('OK-4', 'ok4.edge.net'),
        entry('OK-5', 'ok5.edge.net'),
        entry('CAND-COLLIDE-BAD0', 'same-ip-as-bad0.edge.net'),
        entry('CAND-FRESH', 'fresh.edge.net')
      ),
      stored: poolOf(['BAD-0', 'BAD-1', 'OK-2', 'OK-3', 'OK-4', 'OK-5']),
      livenessProbe: livenessOf({
        'BAD-0': true,
        'BAD-1': true,
        'OK-2': true,
        'OK-3': true,
        'OK-4': true,
        'OK-5': true
      }),
      ranked: ['CAND-COLLIDE-BAD0', 'CAND-FRESH'],
      evidence: new Map([
        ['BAD-0', badEv],
        ['BAD-1', badEv]
      ]),
      resolvedDomains: new Map([
        ['bad0.edge.net', ['198.51.100.10']],
        ['same-ip-as-bad0.edge.net', ['198.51.100.20']],
        ['bad1.edge.net', ['203.0.113.10']],
        ['fresh.edge.net', ['192.0.2.50']]
      ])
    })
    await run(world)
    assert.equal(
      world.resolveDomainCalls.flat().includes('bad0.edge.net'),
      true,
      'targets[0] server must be included in DNS prefetch during retirement'
    )
  })
})
