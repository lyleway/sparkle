import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { CURSOR_STABLE_POOL_SIZE } from './cursorStablePoolCore'
import {
  INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD,
  INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RETIRE_THRESHOLD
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

    assert.deepEqual(membersOf(world), ['台湾-a', '台湾-c', '韩国-d', '新加坡-e'])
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

    assert.deepEqual(membersOf(world), ['台湾-b', '台湾-c', '韩国-d', '新加坡-e'])
    const probedA = world.walkCalls.filter((call) => call.includes('台湾-a')).length
    assert.equal(probedA, 1, '台湾-a must not be re-probed when filling later seats')
  })

  it('defers high-latency candidates without re-probing them when faster nodes can fill all seats', async () => {
    const world = worldOf({ slowDelays: new Map([['台湾-a', 950]]) })

    await run(world)

    assert.deepEqual(membersOf(world), ['台湾-b', '台湾-c', '韩国-d', '新加坡-e'])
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
    assert.deepEqual(membersOf(world), ['台湾-a', '台湾-c', '韩国-d', '新加坡-e'])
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
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e']),
      livenessProbe: livenessOf({
        '台湾-a': true,
        '台湾-c': false,
        '韩国-d': true,
        '新加坡-e': true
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
    assert.deepEqual(membersOf(world), ['台湾-a', '日本-f', '韩国-d', '新加坡-e'])
    assert.ok('台湾-c' in (world.stored?.retiredAtMs ?? {}), 'the evicted node cools down')
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('does not take the evicted node back while it cools down, and does after the cooldown', async () => {
    const cooling = (): PoolState =>
      poolOf(['台湾-a', '韩国-d', '日本-f'], { retiredAtMs: { '台湾-c': START } })
    const world = worldOf({
      stored: cooling(),
      livenessProbe: livenessOf({ '台湾-a': true, '韩国-d': true, '日本-f': true }),
      ranked: ['台湾-c', '台湾-a', '韩国-d', '日本-f', '新加坡-e']
    })

    await run(world)
    assert.deepEqual(
      membersOf(world),
      ['台湾-a', '韩国-d', '日本-f', '新加坡-e'],
      '台湾-c is still cooling down'
    )

    world.stored = cooling()
    world.nowMs = START + RETIRE_TTL_MS
    await run(world)
    assert.deepEqual(membersOf(world), ['台湾-a', '韩国-d', '日本-f', '台湾-c'])
  })

  it('treats every member being dead at once as a local outage and keeps the pool', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e']),
      livenessProbe: livenessOf({
        '台湾-a': false,
        '台湾-c': false,
        '韩国-d': false,
        '新加坡-e': false
      })
    })

    for (let round = 0; round <= DEAD_STRIKES_TO_EVICT; round += 1) {
      await run(world)
    }

    assert.deepEqual(membersOf(world), ['台湾-a', '台湾-c', '韩国-d', '新加坡-e'])
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
  })

  it('drops members that left the subscription without a cooldown and fills their seats', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', 'renamed-node', '韩国-d', '新加坡-e']),
      livenessProbe: livenessOf({ '台湾-a': true, '韩国-d': true, '新加坡-e': true })
    })

    await run(world)

    assert.deepEqual(membersOf(world), ['台湾-a', '台湾-c', '韩国-d', '新加坡-e'])
    assert.deepEqual(world.stored?.retiredAtMs, {})
  })

  it('re-applies the config when the kernel runs a different pool than the state says', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e']),
      livenessProbe: livenessOf({ '台湾-a': true, '台湾-c': true, '韩国-d': true })
    })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('applies a pool when the controller is reachable but the pool group is missing', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e']),
      livenessProbe: { kind: 'missing' }
    })

    await run(world)

    assert.deepEqual(world.applied, [PROFILE])
  })

  it('leaves a healthy, complete, consistent pool alone without throughput eviction', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d', '新加坡-e']),
      livenessProbe: livenessOf({
        '台湾-a': true,
        '台湾-c': true,
        '韩国-d': true,
        '新加坡-e': true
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
        entry('美国 01', 'us01.example.com')
      ),
      ranked: ['台湾 02', '日本 02', '韩国 01', '新加坡 01', '美国 01'],
      resolvedDomains: new Map([
        ['tw02.example.com', ['203.0.113.0/24']],
        ['jp02.example.com', ['203.0.113.0/24']],
        ['kr01.example.com', ['198.51.100.0/24']],
        ['sg01.example.com', ['192.0.2.0/24']],
        ['us01.example.com', ['198.19.1.0/24']]
      ])
    })

    await run(world)

    assert.deepEqual(membersOf(world), ['台湾 02', '韩国 01', '新加坡 01', '美国 01'])
  })

  it('ranks TCP and hysteria2/UDP strictly by stability and latency with zero protocol bias across distinct domains', async () => {
    const world = worldOf({
      catalog: catalogOf(
        entry('日本 HY2-1', 'u1.example.com', 'hysteria2'),
        entry('台湾 TCP-1', 't1.example.com', 'trojan'),
        entry('韩国 HY2-2', 'u2.example.com', 'hysteria2'),
        entry('新加坡 TCP-2', 't2.example.com', 'vless'),
        entry('美国 TCP-3', 't3.example.com', 'vless')
      ),
      ranked: ['日本 HY2-1', '台湾 TCP-1', '韩国 HY2-2', '新加坡 TCP-2', '美国 TCP-3']
    })

    await run(world)
    assert.deepEqual(
      membersOf(world),
      ['日本 HY2-1', '台湾 TCP-1', '韩国 HY2-2', '新加坡 TCP-2'],
      'strictly honors stability/latency rank without protocol bias'
    )
  })

  it('retires an idle standby incumbent with >=3 24h evictions, replaces it atomically, and enforces 6h reload cooldown', async () => {
    const catalog = catalogOf(
      entry('台湾 02', 'tw02.example.com', 'hysteria2'),
      entry('日本 HY2', 'jp-hy2.example.com', 'hysteria2'),
      entry('美国 01', 'us01.example.com', 'hysteria2'),
      entry('欧洲备', 'eu-ok.example.com', 'trojan'),
      entry('韩国 TCP', 'kr-tcp.example.com', 'anytls'),
      entry('新加坡 TCP', 'sg-tcp.example.com', 'trojan')
    )
    const world = worldOf({
      catalog,
      ranked: ['韩国 TCP', '新加坡 TCP'],
      stored: poolOf(['台湾 02', '欧洲备', '日本 HY2', '美国 01']),
      livenessProbe: livenessOf({
        '台湾 02': true,
        欧洲备: true,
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
    assert.deepEqual(membersOf(world), ['台湾 02', '欧洲备', '日本 HY2', '韩国 TCP'])
    assert.equal(world.stored?.lastEvictionReloadAtMs, START)
    assert.ok('美国 01' in (world.stored?.retiredAtMs ?? {}))
    assert.deepEqual(world.applied, [PROFILE])

    // 6 小时冷却期内，另一个频死节点不得再次触发整配置重载
    world.nowMs = START + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS - 60_000
    world.livenessProbe = livenessOf({
      '台湾 02': true,
      欧洲备: true,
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
    assert.deepEqual(membersOf(world), ['台湾 02', '欧洲备', '新加坡 TCP', '韩国 TCP'])
    assert.equal(world.applied.length, 2)
  })

  it('also retires an idle chronic-failing incumbent with >=4 total 24h evictions even when none were short-lived', async () => {
    const catalog = catalogOf(
      entry('日本 02', 'jp02.example.com', 'hysteria2'),
      entry('日本JP-HY2', 'jphy2.example.com', 'hysteria2'),
      entry('新加坡SG-HY2', 'sghy2.example.com', 'hysteria2'),
      entry('新加坡 I3', 'sgi3.example.com', 'trojan'),
      entry('美国 02', 'us02.example.com', 'hysteria2')
    )
    const world = worldOf({
      catalog,
      ranked: ['美国 02'],
      stored: poolOf(['日本 02', '日本JP-HY2', '新加坡 I3', '新加坡SG-HY2']),
      livenessProbe: livenessOf({
        '日本 02': true,
        '日本JP-HY2': true,
        '新加坡 I3': true,
        '新加坡SG-HY2': true
      }),
      evidence: new Map([['日本JP-HY2', evOf(0, INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD)]]),
      protectedMembers: new Set(['日本 02', '新加坡 I3', '新加坡SG-HY2'])
    })

    const outcome = await run(world)
    assert.equal(outcome.changed, true)
    assert.deepEqual(membersOf(world), ['日本 02', '美国 02', '新加坡 I3', '新加坡SG-HY2'])
    assert.ok('日本JP-HY2' in (world.stored?.retiredAtMs ?? {}))
  })

  it('never retires a protected active node, sole alive node, when recheck flips active, or when no replacement passes', async () => {
    const fourCatalog = catalogOf(
      entry('主节点', 'a.example.com'),
      entry('备胎1', 'b1.example.com'),
      entry('备胎2', 'b2.example.com'),
      entry('备胎3', 'b3.example.com'),
      entry('替补', 'c.example.com')
    )
    const freqEvidence = new Map([['主节点', evOf(4)]])

    // 1) 目标节点活跃流保护：目标节点自身受保护时不淘汰（兄弟节点活跃不影响空闲坏成员退场，因顶层内联副本重载不切断兄弟流）
    const protectedWorld = worldOf({
      catalog: fourCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3']),
      livenessProbe: livenessOf({ 主节点: true, 备胎1: true, 备胎2: true, 备胎3: true }),
      evidence: freqEvidence,
      protectedMembers: new Set(['主节点'])
    })
    assert.equal((await run(protectedWorld)).changed, false)
    assert.deepEqual(protectedWorld.applied, [])

    // 2) readProtectedMembers 返回 undefined（控制器连接接口异常）：fail-safe 不淘汰
    const unreadableWorld = worldOf({
      catalog: fourCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3']),
      livenessProbe: livenessOf({ 主节点: true, 备胎1: true, 备胎2: true, 备胎3: true }),
      evidence: freqEvidence,
      protectedMembers: undefined
    })
    assert.equal((await run(unreadableWorld)).changed, false)

    // 3) TOCTOU 二次复核：首次目标空闲，探测替补期间目标节点变为活跃 → 放弃提交、零重载
    let checks = 0
    const toctouWorld = worldOf({
      catalog: fourCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3']),
      livenessProbe: livenessOf({ 主节点: true, 备胎1: true, 备胎2: true, 备胎3: true }),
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
      catalog: fourCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3']),
      livenessProbe: livenessOf({ 主节点: true, 备胎1: false, 备胎2: false, 备胎3: false }),
      evidence: freqEvidence,
      protectedMembers: new Set()
    })
    assert.equal((await run(soleAliveWorld)).changed, false)
    assert.deepEqual(soleAliveWorld.applied, [])

    // 5) 没有合格替补时不淘汰原成员、零重载
    const noReplacementWorld = worldOf({
      catalog: fourCatalog,
      ranked: ['替补'],
      failing: new Set(['替补']),
      stored: markEvictionReload(poolOf(['主节点', '备胎1', '备胎2', '备胎3']), 0),
      livenessProbe: livenessOf({ 主节点: true, 备胎1: true, 备胎2: true, 备胎3: true }),
      evidence: freqEvidence,
      protectedMembers: new Set()
    })
    assert.equal((await run(noReplacementWorld)).changed, false)
    assert.deepEqual(membersOf(noReplacementWorld), ['主节点', '备胎1', '备胎2', '备胎3'])
    assert.deepEqual(noReplacementWorld.applied, [])
  })

  it('signals needsLivenessRecheck without reloading on cold-started loaded members, and signals hasPendingDeadCheck on first dead strike', async () => {
    const fourCatalog = catalogOf(
      entry('主节点', 'a.example.com'),
      entry('备胎1', 'b1.example.com'),
      entry('备胎2', 'b2.example.com'),
      entry('备胎3', 'b3.example.com'),
      entry('替补', 'c.example.com')
    )
    const world = worldOf({
      catalog: fourCatalog,
      ranked: ['替补'],
      stored: poolOf(['主节点', '备胎1', '备胎2', '备胎3']),
      livenessProbe: {
        kind: 'ok',
        liveness: {
          loaded: new Set(['主节点', '备胎1', '备胎2', '备胎3']),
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
        loaded: new Set(['主节点', '备胎1', '备胎2', '备胎3']),
        observed: new Map([
          ['主节点', true],
          ['备胎1', false],
          ['备胎2', true],
          ['备胎3', true]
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
    assert.deepEqual(membersOf(world), ['主节点', '替补', '备胎2', '备胎3'])
  })

  it('retires bad, 72h-chronic (>3), and degraded 24h (ev24>=3, short>=1, ub>0.5%) incumbents while sparing low-ub veterans, thin novices, and rejecting Bucket 3 replacements', async () => {
    const catalog = catalogOf(
      entry('日本 02', 'jp02.example.com', 'hysteria2'),
      entry('新加坡 I3', 'sgi3.example.com', 'trojan'),
      entry('韩国KR-HY2', 'krhy2.example.com', 'hysteria2'),
      entry('新加坡SG-HY2', 'sghy2.example.com', 'hysteria2'),
      entry('日本 I1', 'jpi1.example.com', 'trojan'),
      entry('日本JP-HY2', 'jphy2.example.com', 'hysteria2'),
      entry('台湾 02', 'tw02.example.com', 'hysteria2'),
      entry('美国 02', 'us02.example.com', 'hysteria2'),
      entry('日本 I2', 'jpi2.example.com', 'trojan')
    )
    const aliveAll = (names: readonly string[]) =>
      livenessOf(Object.fromEntries(names.map((name) => [name, true])))

    // 1) SG-HY2 (ev24=3, short=1, ub=0.58%) 被淘汰并替换为 Bucket 2 优质候选 日本 I2；
    //    同为 ev24=3, short=1 但 ub=0.10% 的高流量劳模 日本 02 与仅 1 次强换的薄样本新节点 日本 I1 均不被误淘汰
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
      failureEvents: 6,
      evictions24h: 3,
      shortLivedEvictions24h: 1,
      evictions72h: 3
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
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
      livenessProbe: aliveAll(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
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
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
      livenessProbe: aliveAll(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
      evidence: new Map([
        ['日本 02', veteranEv],
        ['新加坡SG-HY2', degradedEv],
        ['美国 02', bucket3CandidateEv]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(retireDegraded)).changed, true)
    assert.deepEqual(membersOf(retireDegraded), ['日本 02', '新加坡 I3', '韩国KR-HY2', '日本 I2'])

    // 2) 高流量劳模 日本 02（ev24=3, short=1, ub=0.10%）与薄样本新节点 日本 I1（ev72=1）绝不被误淘汰
    const keepHealthy = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '日本 I1']),
      livenessProbe: aliveAll(['日本 02', '新加坡 I3', '韩国KR-HY2', '日本 I1']),
      evidence: new Map([
        ['日本 02', veteranEv],
        ['日本 I1', thinNoviceEv]
      ]),
      protectedMembers: new Set()
    })
    assert.equal((await run(keepHealthy)).changed, false)
    assert.deepEqual(keepHealthy.applied, [])

    // 3) 72h 慢性频死老节点（日本JP-HY2: ev72=6, ev24=1, short=0）与跨天统计 bad 节点（台湾 02: tier=bad, ev24=0）均可安全淘汰
    const chronic72h = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '日本JP-HY2']),
      livenessProbe: aliveAll(['日本 02', '新加坡 I3', '韩国KR-HY2', '日本JP-HY2']),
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
    assert.equal((await run(chronic72h)).changed, true)
    assert.deepEqual(membersOf(chronic72h), ['日本 02', '新加坡 I3', '韩国KR-HY2', '日本 I2'])

    const crossDayBad = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 02']),
      livenessProbe: aliveAll(['日本 02', '新加坡 I3', '韩国KR-HY2', '台湾 02']),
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
    assert.deepEqual(membersOf(crossDayBad), ['日本 02', '新加坡 I3', '韩国KR-HY2', '日本 I2'])

    // 4) 单节点孤立真实断连与联合事故：
    //    - 仅单次偶发断连（ev24=0, disc24=1）、纯探针 2 次抖动无断连（ev24=2, disc24=0, short=0）或低上界劳模（ub<=0.5%）均保留；
    //    - 存在真实断连且 24h 联合事故>=2 同时 ub>0.5%（如新加坡 I3: ev24=2, disc24=1, ub=1.23%，即使兄弟节点全部活跃也不饿死）或 72h 联合事故>3 自动淘汰
    const keepSingleOrProbeOrVeteran = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
      livenessProbe: aliveAll(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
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
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
      livenessProbe: aliveAll(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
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
      '新加坡SG-HY2'
    ])

    const retireChronicJoint72h = worldOf({
      catalog,
      ranked: ['日本 I2'],
      stored: poolOf(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
      livenessProbe: aliveAll(['日本 02', '新加坡 I3', '韩国KR-HY2', '新加坡SG-HY2']),
      evidence: new Map([
        [
          '新加坡SG-HY2',
          {
            tier: 'unknown',
            failureRate: 0.0008,
            upperBound: 0.0021,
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
      '日本 I2'
    ])
  })
})
