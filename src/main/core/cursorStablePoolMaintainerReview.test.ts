import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  livenessOf,
  membersOf,
  PROFILE,
  poolOf,
  run,
  START,
  worldOf,
  type World
} from './cursorStablePoolMaintainerRig'
import { REVIEW_INTERVAL_MS, type ThroughputReading } from './sparkleNodeQualityCore'

describe('maintainCursorStablePool: reviewing the active node', () => {
  const healthy = (): World =>
    worldOf({
      stored: poolOf(['jp-a', 'jp-c', 'jp-d']),
      liveness: livenessOf({ 'jp-a': true, 'jp-c': true, 'jp-d': true }, 'jp-a')
    })
  const measured = (kbps: number): ThroughputReading => ({ kind: 'measured', kbps })

  it('starts the review clock without spending traffic on a node that was just admitted', async () => {
    const world = healthy()

    const outcome = await run(world)

    assert.deepEqual(world.measured, [])
    assert.equal(outcome.memory.review?.node, 'jp-a')
    assert.equal(outcome.memory.review?.dueAtMs, START + REVIEW_INTERVAL_MS)
  })

  it('keeps a node whose throughput is fine and schedules the next review', async () => {
    const world = healthy()
    const first = await run(world)
    world.nowMs += REVIEW_INTERVAL_MS
    world.readings = [measured(800)]

    const second = await run(world, first.memory)

    assert.deepEqual(world.measured, ['jp-a'])
    assert.equal(second.changed, false)
    assert.equal(second.memory.review?.dueAtMs, world.nowMs + REVIEW_INTERVAL_MS)
  })

  it('evicts the active node only after a second reading confirms the degradation, and fills the seat', async () => {
    const world = healthy()
    const first = await run(world)
    world.nowMs += REVIEW_INTERVAL_MS
    world.readings = [measured(20), { kind: 'failed' }]

    const second = await run(world, first.memory)

    assert.deepEqual(world.measured, ['jp-a', 'jp-a'])
    assert.equal(world.sleeps.length, 1)
    assert.ok(
      world.sleeps[0] >= 45_000 && world.sleeps[0] <= 5 * 60 * 1000,
      'inside the confirmation window'
    )
    assert.equal(second.changed, true)
    assert.deepEqual(membersOf(world), ['jp-c', 'jp-d', 'jp-b'])
    assert.equal(second.memory.review, undefined)
    assert.deepEqual(world.applied, [PROFILE])
  })

  it('keeps the node when the confirmation reading recovers', async () => {
    const world = healthy()
    const first = await run(world)
    world.nowMs += REVIEW_INTERVAL_MS
    world.readings = [measured(20), measured(600)]

    const second = await run(world, first.memory)

    assert.equal(second.changed, false)
    assert.deepEqual(membersOf(world), ['jp-a', 'jp-c', 'jp-d'])
    assert.equal(second.memory.review?.firstDegradedAtMs, 0)
  })

  it('does not judge the node while the measuring facility is unavailable', async () => {
    const world = healthy()
    const first = await run(world)
    world.nowMs += REVIEW_INTERVAL_MS
    world.readings = [{ kind: 'unavailable' }]

    const second = await run(world, first.memory)

    assert.equal(second.changed, false)
    assert.deepEqual(world.sleeps, [])
    assert.deepEqual(membersOf(world), ['jp-a', 'jp-c', 'jp-d'])
  })

  it('restarts the review when a different member became the active one', async () => {
    const world = healthy()
    const first = await run(world)
    world.liveness = livenessOf({ 'jp-a': false, 'jp-c': true, 'jp-d': true }, 'jp-c')

    const second = await run(world, first.memory)

    assert.equal(second.memory.review?.node, 'jp-c')
    assert.deepEqual(world.measured, [])
  })
})
