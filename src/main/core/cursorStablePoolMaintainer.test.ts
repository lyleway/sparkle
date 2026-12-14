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
  it('fills every seat with the best qualified nodes, preferring new failure domains and transports', async () => {
    const world = worldOf()

    const outcome = await run(world)

    assert.deepEqual(membersOf(world), ['jp-a', 'jp-d', 'jp-c'])
    assert.equal(membersOf(world).length, CURSOR_STABLE_POOL_SIZE)
    assert.equal(outcome.changed, true)
    assert.deepEqual(world.applied, [PROFILE], 'one reload for the whole pool, not one per seat')
  })

  it('skips candidates that fail the gate and sinks them once a qualified node is found', async () => {
    const world = worldOf({ failing: new Set(['jp-a']) })

    await run(world)

    assert.equal(membersOf(world)[0], 'jp-b')
    assert.deepEqual(world.sunk[0], ['jp-a'])
  })

  it('accepts a node from a failure domain already in the pool when nothing else qualifies', async () => {
    const world = worldOf({
      catalog: catalogOf(
        entry('x1', 'x1.same.com'),
        entry('x2', 'x2.same.com'),
        entry('x3', 'x3.same.com')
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
      const world = worldOf({ catalog, stored: poolOf(['jp-a']) })

      const outcome = await run(world)

      assert.equal(outcome.changed, false)
      assert.deepEqual(world.saved, [])
      assert.deepEqual(world.applied, [])
    }
  })

  it('discards a pool that belongs to another subscription and starts over', async () => {
    const world = worldOf({ stored: poolOf(['jp-a', 'jp-c'], { profileId: 'old' }) })

    await run(world)

    assert.equal(world.stored?.profileId, PROFILE)
    assert.deepEqual(membersOf(world), ['jp-a', 'jp-d', 'jp-c'])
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

  it('pauses filling after a whole round of rejects, then resumes once the pause is over', async () => {
    const world = worldOf({ failing: new Set(CATALOG.entries.map((item) => item.candidate.name)) })

    const first = await run(world)
    assert.equal(first.memory.fillRetryAtMs, START + 2 * 60 * 60 * 1000)
    assert.deepEqual(world.sunk, [], 'with no qualified node there is no comparison, so no sinking')

    const callsAfterFirst = world.walkCalls.length
    world.nowMs += 30 * 60 * 1000
    await run(world, first.memory)
    assert.equal(world.walkCalls.length, callsAfterFirst, 'still paused')

    world.nowMs = first.memory.fillRetryAtMs
    world.failing.clear()
    await run(world, first.memory)
    assert.equal(membersOf(world).length, CURSOR_STABLE_POOL_SIZE)
  })

  it('does not wait out a pause when there was simply nothing to test', async () => {
    const world = worldOf({ ranked: [] })

    const outcome = await run(world)

    assert.equal(outcome.memory.fillRetryAtMs, 0)
    assert.deepEqual(world.walkCalls, [])
  })
})

describe('maintainCursorStablePool: members that stop working', () => {
  it('evicts a member only after it was seen dead in consecutive rounds, then fills the seat', async () => {
    const world = worldOf({
      stored: poolOf(['jp-a', 'jp-c', 'jp-d']),
      liveness: livenessOf({ 'jp-a': true, 'jp-c': false, 'jp-d': true }, 'jp-a')
    })

    for (let round = 1; round < DEAD_STRIKES_TO_EVICT; round += 1) {
      const outcome = await run(world)
      assert.equal(outcome.changed, false)
      assert.deepEqual(world.applied, [], 'a first sighting is only recorded')
      assert.equal(world.stored?.members[1].deadStrikes, round)
    }

    const outcome = await run(world)

    assert.equal(outcome.changed, true)
    assert.deepEqual(membersOf(world), ['jp-a', 'jp-d', 'sg-e'])
    assert.ok('jp-c' in (world.stored?.retiredAtMs ?? {}), 'the evicted node cools down')
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('does not take the evicted node back while it cools down, and does after the cooldown', async () => {
    const cooling = (): PoolState => poolOf(['jp-a', 'jp-d'], { retiredAtMs: { 'jp-c': START } })
    const world = worldOf({
      stored: cooling(),
      liveness: livenessOf({ 'jp-a': true, 'jp-d': true }),
      ranked: ['jp-c', 'jp-a', 'jp-d', 'sg-e']
    })

    await run(world)
    assert.deepEqual(membersOf(world), ['jp-a', 'jp-d', 'sg-e'], 'jp-c is still cooling down')

    world.stored = cooling()
    world.nowMs = START + RETIRE_TTL_MS
    await run(world)
    assert.deepEqual(membersOf(world), ['jp-a', 'jp-d', 'jp-c'])
  })

  it('treats every member being dead at once as a local outage and keeps the pool', async () => {
    const world = worldOf({
      stored: poolOf(['jp-a', 'jp-c', 'jp-d']),
      liveness: livenessOf({ 'jp-a': false, 'jp-c': false, 'jp-d': false })
    })

    for (let round = 0; round <= DEAD_STRIKES_TO_EVICT; round += 1) {
      await run(world)
    }

    assert.deepEqual(membersOf(world), ['jp-a', 'jp-c', 'jp-d'])
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
  })

  it('drops members that left the subscription without a cooldown and fills their seats', async () => {
    const world = worldOf({
      stored: poolOf(['jp-a', 'renamed-node', 'jp-d']),
      liveness: livenessOf({ 'jp-a': true, 'jp-d': true })
    })

    await run(world)

    assert.deepEqual(membersOf(world), ['jp-a', 'jp-d', 'jp-c'])
    assert.deepEqual(world.stored?.retiredAtMs, {})
  })

  it('re-applies the config when the kernel runs a different pool than the state says', async () => {
    const world = worldOf({
      stored: poolOf(['jp-a', 'jp-c', 'jp-d']),
      liveness: livenessOf({ 'jp-a': true, 'jp-c': true })
    })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('applies a pool the kernel does not have at all', async () => {
    const world = worldOf({ stored: poolOf(['jp-a', 'jp-c', 'jp-d']), liveness: undefined })

    await run(world)

    assert.deepEqual(world.applied, [PROFILE])
  })

  it('leaves a healthy, complete, consistent pool alone', async () => {
    const world = worldOf({
      stored: poolOf(['jp-a', 'jp-c', 'jp-d']),
      liveness: livenessOf({ 'jp-a': true, 'jp-c': true, 'jp-d': true }, 'jp-a')
    })

    const outcome = await run(world)

    assert.equal(outcome.changed, false)
    assert.deepEqual(world.saved, [])
    assert.deepEqual(world.applied, [])
    assert.deepEqual(world.walkCalls, [])
  })
})
