import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { CURSOR_STABLE_POOL_SIZE } from './cursorStablePoolCore'
import {
  INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD,
  INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RETIRE_THRESHOLD,
  INCUMBENT_SHORT_LIVED_DISRUPTION_RETIRE_THRESHOLD
} from './cursorStablePoolMaintainer'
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
  const evOf = (
    shortLivedEvictions24h: number,
    evictions24h = shortLivedEvictions24h
  ): NodeEvidence => ({
    tier:
      shortLivedEvictions24h >= INCUMBENT_EVICTION_RETIRE_THRESHOLD ||
      evictions24h >= INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD
        ? 'bad'
        : 'unknown',
    failureRate: 0,
    upperBound: 0.01,
    attempts: 100,
    evictions24h,
    shortLivedEvictions24h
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
      ['日本 HY2-1', '台湾 TCP-1', '新加坡 TCP-2', '美国 TCP-3', '欧洲 TCP-4', '澳洲 TCP-5'],
      'admits at most 1 UDP/QUIC seat and guarantees 5 independent TCP seats'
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

  it('retires an idle standby incumbent with >=3 24h evictions, replaces it atomically, and enforces 6h reload cooldown when >=3 healthy seats remain', async () => {
    const catalog = catalogOf(
      entry('台湾 02', 'tw02.example.com', 'anytls'),
      entry('日本 HY2', 'jp-hy2.example.com', 'hysteria2'),
      entry('美国 01', 'us01.example.com', 'anytls'),
      entry('欧洲备', 'eu-ok.example.com', 'trojan'),
      entry('澳洲备', 'au-ok.example.com', 'trojan'),
      entry('加拿大备', 'ca-ok.example.com', 'trojan'),
      entry('韩国 TCP', 'kr-tcp.example.com', 'anytls'),
      entry('新加坡 TCP', 'sg-tcp.example.com', 'trojan')
    )
    const world = worldOf({
      catalog,
      ranked: ['韩国 TCP', '新加坡 TCP'],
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
        ['日本 HY2', evOf(INCUMBENT_EVICTION_RETIRE_THRESHOLD)],
        ['美国 01', evOf(INCUMBENT_EVICTION_RETIRE_THRESHOLD)]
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
      '日本 HY2',
      '韩国 TCP'
    ])
    assert.equal(world.stored?.lastEvictionReloadAtMs, START)
    assert.ok('美国 01' in (world.stored?.retiredAtMs ?? {}))
    assert.deepEqual(world.applied, [PROFILE])

    // 池内已有 ≥ 3 个健康席位时，6 小时冷却期内另一个频死节点不得再次触发整配置重载
    world.nowMs = START + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS - 60_000
    world.livenessProbe = livenessOf({
      '台湾 02': true,
      欧洲备: true,
      澳洲备: true,
      加拿大备: true,
      '日本 HY2': true,
      '韩国 TCP': true
    })
    const duringCooldown = await run(world)
    assert.equal(duringCooldown.changed, false)
    assert.equal(world.applied.length, 1)

    // 满 6 小时后才允许淘汰下一个频死成员
    world.nowMs = START + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
    const afterCooldown = await run(world)
    assert.equal(afterCooldown.changed, true)
    assert.deepEqual(membersOf(world), [
      '台湾 02',
      '欧洲备',
      '澳洲备',
      '加拿大备',
      '新加坡 TCP',
      '韩国 TCP'
    ])
    assert.equal(world.applied.length, 2)
  })

  it('uses 1h emergency cooldown and replaces all idle bad seats in one reload when healthy seats drop below 3', async () => {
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
        [
          '日本 02',
          {
            tier: 'unknown',
            failureRate: 0.004,
            upperBound: 0.008,
            attempts: 2_000,
            evictions72h: 4
          }
        ],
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
        [
          '日本 02',
          {
            tier: 'unknown',
            failureRate: 0.004,
            upperBound: 0.008,
            attempts: 2_000,
            evictions72h: 4
          }
        ],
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

  it('also retires an idle chronic-failing incumbent with >=4 total 24h evictions even when none were short-lived', async () => {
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
      evidence: new Map([['日本JP-HY2', evOf(0, INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD)]]),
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

  it('retires bad, 72h-chronic (>3), and short-lived+2nd-disruption (>=2) incumbents regardless of short-conn upperBound while sparing healthy veterans, thin novices, and rejecting Bucket 3 replacements', async () => {
    assert.equal(INCUMBENT_SHORT_LIVED_DISRUPTION_RETIRE_THRESHOLD, 2)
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

    // 1) SG-HY2 (ev24=3, short=1, ub=0.58%) 被淘汰并替换为 Bucket 2 优质候选 日本 I2；
    //    无短命且 72h 仅 2 次非短命强换的健康劳模 日本 02（ub=0.10%）与仅 1 次强换的薄样本新节点 日本 I1 均不被误淘汰
    const degradedEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.0034,
      upperBound: 0.0058,
      attempts: 3786,
      failureEvents: 4,
      evictions24h: 3,
      shortLivedEvictions24h: 1,
      evictions72h: 3
    }
    const veteranEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.0007,
      upperBound: 0.001,
      attempts: 32393,
      failureEvents: 4,
      evictions24h: 2,
      shortLivedEvictions24h: 0,
      evictions72h: 2
    }
    const thinNoviceEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.0262,
      upperBound: 0.0503,
      attempts: 318,
      failureEvents: 1,
      evictions24h: 0,
      shortLivedEvictions24h: 0,
      evictions72h: 1
    }
    const bucket3CandidateEv: NodeEvidence = {
      tier: 'unknown',
      failureRate: 0.0031,
      upperBound: 0.0058,
      attempts: 2954,
      failureEvents: 3,
      evictions24h: 0,
      shortLivedEvictions24h: 0,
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
        ['日本 02', veteranEv],
        ['新加坡SG-HY2', degradedEv],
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
        ['日本 02', veteranEv],
        ['新加坡SG-HY2', degradedEv],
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

    // 2) 非短命低事故健康劳模 日本 02（ev24=2, short=0, ub=0.10%）与薄样本新节点 日本 I1（ev72=1）绝不被误淘汰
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
        ['日本 02', veteranEv],
        ['日本 I1', thinNoviceEv]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(keepHealthy)).changed, false)
    assert.deepEqual(keepHealthy.applied, [])

    // 3) 无论上界是否被万级短连接分母稀释，72h 慢性频死（ev72=6, ub=0.17% 韩国KR-HY2 模型）、
    //    24h 短命 + 第 2 次实损（short=1, ev24=1, disc24=1, ub=0.40% 日本JP-HY2 模型）以及跨天统计 bad 节点（台湾 02）均可安全淘汰
    const lowUbChronic72h = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 01', '日本 V0', '日本JP-HY2']),
      livenessProbe: aliveAll([
        '日本 02',
        '新加坡 I3',
        '韩国KR-HY2',
        '台湾 01',
        '日本 V0',
        '日本JP-HY2'
      ]),
      evidence: new Map([
        [
          '日本JP-HY2',
          {
            tier: 'unknown',
            failureRate: 0.0012,
            upperBound: 0.0017,
            attempts: 20126,
            failureEvents: 8,
            evictions24h: 1,
            shortLivedEvictions24h: 0,
            evictions72h: 6
          }
        ]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(lowUbChronic72h)).changed, true)
    assert.deepEqual(membersOf(lowUbChronic72h), [
      '日本 02',
      '新加坡 I3',
      '韩国KR-HY2',
      '台湾 01',
      '日本 V0',
      '日本 I2'
    ])

    const lowUbShortLivedPlusDisc = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 01', '日本 V0', '日本JP-HY2']),
      livenessProbe: aliveAll([
        '日本 02',
        '新加坡 I3',
        '韩国KR-HY2',
        '台湾 01',
        '日本 V0',
        '日本JP-HY2'
      ]),
      evidence: new Map([
        [
          '日本JP-HY2',
          {
            tier: 'unknown',
            failureRate: 0.0027,
            upperBound: 0.004,
            attempts: 8446,
            failureEvents: 8,
            evictions24h: 1,
            shortLivedEvictions24h: 1,
            evictions72h: 1,
            clientDisconnects24h: 1,
            clientDisconnects72h: 2
          }
        ]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(lowUbShortLivedPlusDisc)).changed, true)
    assert.deepEqual(membersOf(lowUbShortLivedPlusDisc), [
      '日本 02',
      '新加坡 I3',
      '韩国KR-HY2',
      '台湾 01',
      '日本 V0',
      '日本 I2'
    ])

    const crossDayBad = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 01', '日本 V0', '台湾 02']),
      livenessProbe: aliveAll([
        '日本 02',
        '新加坡 I3',
        '韩国KR-HY2',
        '台湾 01',
        '日本 V0',
        '台湾 02'
      ]),
      evidence: new Map([
        [
          '台湾 02',
          {
            tier: 'bad',
            failureRate: 0.0113,
            upperBound: 0.0166,
            attempts: 2233,
            failureEvents: 6,
            evictions24h: 0,
            shortLivedEvictions24h: 0,
            evictions72h: 2
          }
        ]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(crossDayBad)).changed, true)
    assert.deepEqual(membersOf(crossDayBad), [
      '日本 02',
      '新加坡 I3',
      '韩国KR-HY2',
      '台湾 01',
      '日本 V0',
      '日本 I2'
    ])

    // 4) 单节点孤立真实断连与联合事故：
    //    - 仅单次偶发断连（ev24=0, disc24=1）、纯探针 2 次抖动无断连（ev24=2, disc24=0, short=0）或低上界劳模（ub<=0.5%）均保留；
    //    - 存在真实断连且 24h 联合事故>=2 同时 ub>0.5%（如新加坡 I3: ev24=2, disc24=1, ub=1.23%，即使兄弟节点全部活跃也不饿死）或 72h 联合事故>3 自动淘汰
    const keepSingleOrProbeOrVeteran = worldOf({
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
      evidence: new Map([
        [
          '新加坡 I3',
          {
            tier: 'unknown',
            failureRate: 0.0016,
            upperBound: 0.007,
            attempts: 1842,
            failureEvents: 1,
            evictions24h: 0,
            shortLivedEvictions24h: 0,
            evictions72h: 0,
            clientDisconnects24h: 1,
            clientDisconnects72h: 1
          }
        ],
        [
          '新加坡SG-HY2',
          {
            tier: 'unknown',
            failureRate: 0.004,
            upperBound: 0.012,
            attempts: 1500,
            failureEvents: 2,
            evictions24h: 2,
            shortLivedEvictions24h: 0,
            evictions72h: 2,
            clientDisconnects24h: 0,
            clientDisconnects72h: 0
          }
        ],
        [
          '日本 02',
          {
            tier: 'unknown',
            failureRate: 0.0002,
            upperBound: 0.0004,
            attempts: 37930,
            failureEvents: 6,
            evictions24h: 1,
            shortLivedEvictions24h: 0,
            evictions72h: 1,
            clientDisconnects24h: 2,
            clientDisconnects72h: 2
          }
        ]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(keepSingleOrProbeOrVeteran)).changed, false)

    const retireI3SplitCounterWhileSiblingsActive = worldOf({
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
      evidence: new Map([
        [
          '新加坡 I3',
          {
            tier: 'unknown',
            failureRate: 0.0074,
            upperBound: 0.0123,
            attempts: 1903,
            failureEvents: 5,
            evictions24h: 2,
            shortLivedEvictions24h: 0,
            evictions72h: 2,
            clientDisconnects24h: 1,
            clientDisconnects72h: 1
          }
        ]
      ]),
      protectedMembers: new Set(['日本 02', '韩国KR-HY2', '新加坡SG-HY2'])
    })
    assert.equal((await run(retireI3SplitCounterWhileSiblingsActive)).changed, true)
    assert.deepEqual(membersOf(retireI3SplitCounterWhileSiblingsActive), [
      '日本 02',
      '日本 I2',
      '韩国KR-HY2',
      '台湾 01',
      '日本 V0',
      '新加坡SG-HY2'
    ])

    const retireChronicJoint72h = worldOf({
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
      evidence: new Map([
        [
          '新加坡SG-HY2',
          {
            tier: 'unknown',
            failureRate: 0.0062,
            upperBound: 0.0094,
            attempts: 4079,
            failureEvents: 4,
            evictions24h: 0,
            shortLivedEvictions24h: 0,
            evictions72h: 2,
            clientDisconnects24h: 0,
            clientDisconnects72h: 2
          }
        ]
      ]),
      protectedMembers: new Set(['日本 02', '新加坡 I3', '韩国KR-HY2'])
    })
    assert.equal((await run(retireChronicJoint72h)).changed, true)
    assert.deepEqual(membersOf(retireChronicJoint72h), [
      '日本 02',
      '新加坡 I3',
      '韩国KR-HY2',
      '台湾 01',
      '日本 V0',
      '日本 I2'
    ])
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
    assert.deepEqual(membersOf(scarceTcpWorld), ['HY2-1', 'TCP-1', 'TCP-2', 'HY2-2', 'HY2-3', 'HY2-慢'])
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
            tier: 'unknown',
            failureRate: 0.002,
            upperBound: 0.004,
            attempts: 4000,
            shortLivedEvictions24h: 1,
            evictions24h: 1,
            evictions72h: 1,
            clientDisconnects24h: 1,
            clientDisconnects72h: 2
          }
        ],
        [
          '韩国KR-HY2',
          {
            tier: 'unknown',
            failureRate: 0.002,
            upperBound: 0.004,
            attempts: 4000,
            shortLivedEvictions24h: 1,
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
})
