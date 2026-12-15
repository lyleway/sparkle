import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CURSOR_STABLE_POOL_SIZE } from './cursorStablePoolCore'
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
import { DEAD_STRIKES_TO_EVICT, RETIRE_TTL_MS, type PoolState } from './cursorStablePoolState'

describe('maintainCursorStablePool: building the pool', () => {
  it('fills every seat strictly by stability rank and failure-domain diversity without region bias', async () => {
    const world = worldOf()

    const outcome = await run(world)

    assert.deepEqual(membersOf(world), ['台湾-a', '台湾-c', '韩国-d'])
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

    assert.deepEqual(membersOf(world), ['台湾-b', '台湾-c', '韩国-d'])
    const probedA = world.walkCalls.filter((call) => call.includes('台湾-a')).length
    assert.equal(probedA, 1, '台湾-a must not be re-probed when filling later seats')
  })

  it('defers high-latency candidates without re-probing them when faster nodes can fill all seats', async () => {
    const world = worldOf({ slowDelays: new Map([['台湾-a', 950]]) })

    await run(world)

    assert.deepEqual(membersOf(world), ['台湾-b', '台湾-c', '韩国-d'])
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
    assert.deepEqual(membersOf(world), ['台湾-a', '台湾-c', '韩国-d'])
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
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d']),
      livenessProbe: livenessOf({ '台湾-a': true, '台湾-c': false, '韩国-d': true })
    })

    for (let round = 1; round < DEAD_STRIKES_TO_EVICT; round += 1) {
      const outcome = await run(world)
      assert.equal(outcome.changed, false)
      assert.deepEqual(world.applied, [], 'a first sighting is only recorded')
      assert.equal(world.stored?.members[1].deadStrikes, round)
    }

    const outcome = await run(world)

    assert.equal(outcome.changed, true)
    assert.deepEqual(membersOf(world), ['台湾-a', '韩国-d', '新加坡-e'])
    assert.ok('台湾-c' in (world.stored?.retiredAtMs ?? {}), 'the evicted node cools down')
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('does not take the evicted node back while it cools down, and does after the cooldown', async () => {
    const cooling = (): PoolState =>
      poolOf(['台湾-a', '韩国-d'], { retiredAtMs: { '台湾-c': START } })
    const world = worldOf({
      stored: cooling(),
      livenessProbe: livenessOf({ '台湾-a': true, '韩国-d': true }),
      ranked: ['台湾-c', '台湾-a', '韩国-d', '新加坡-e']
    })

    await run(world)
    assert.deepEqual(
      membersOf(world),
      ['台湾-a', '韩国-d', '新加坡-e'],
      '台湾-c is still cooling down'
    )

    world.stored = cooling()
    world.nowMs = START + RETIRE_TTL_MS
    await run(world)
    assert.deepEqual(membersOf(world), ['台湾-a', '韩国-d', '台湾-c'])
  })

  it('treats every member being dead at once as a local outage and keeps the pool', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d']),
      livenessProbe: livenessOf({ '台湾-a': false, '台湾-c': false, '韩国-d': false })
    })

    for (let round = 0; round <= DEAD_STRIKES_TO_EVICT; round += 1) {
      await run(world)
    }

    assert.deepEqual(membersOf(world), ['台湾-a', '台湾-c', '韩国-d'])
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
  })

  it('drops members that left the subscription without a cooldown and fills their seats', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', 'renamed-node', '韩国-d']),
      livenessProbe: livenessOf({ '台湾-a': true, '韩国-d': true })
    })

    await run(world)

    assert.deepEqual(membersOf(world), ['台湾-a', '韩国-d', '台湾-c'])
    assert.deepEqual(world.stored?.retiredAtMs, {})
  })

  it('re-applies the config when the kernel runs a different pool than the state says', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d']),
      livenessProbe: livenessOf({ '台湾-a': true, '台湾-c': true })
    })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('applies a pool when the controller is reachable but the pool group is missing', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d']),
      livenessProbe: { kind: 'missing' }
    })

    await run(world)

    assert.deepEqual(world.applied, [PROFILE])
  })

  it('leaves a healthy, complete, consistent pool alone without throughput eviction', async () => {
    const world = worldOf({
      stored: poolOf(['台湾-a', '台湾-c', '韩国-d']),
      livenessProbe: livenessOf({ '台湾-a': true, '台湾-c': true, '韩国-d': true })
    })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
    assert.deepEqual(world.walkCalls, [])
  })
})
