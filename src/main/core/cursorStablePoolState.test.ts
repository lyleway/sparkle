import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  admitMember,
  DEAD_STRIKES_TO_EVICT,
  emptyPoolState,
  evictMembers,
  markEvictionReload,
  parsePoolState,
  POOL_STATE_VERSION,
  poolMemberNames,
  preserveMemberSlots,
  pruneRetired,
  recordLiveness,
  removeMembers,
  RETIRE_TTL_MS,
  type PoolState
} from './cursorStablePoolState'

const NOW = 1_700_000_000_000

const poolOf = (names: string[], extra: Partial<PoolState> = {}): PoolState => ({
  version: POOL_STATE_VERSION,
  profileId: 'p1',
  members: names.map((name) => ({ name, deadStrikes: 0 })),
  retiredAtMs: {},
  ...extra
})

const observe = (entries: Record<string, boolean>): ReadonlyMap<string, boolean> =>
  new Map(Object.entries(entries))

describe('parsePoolState', () => {
  it('round-trips what the store writes (including optional lastEvictionReloadAtMs)', () => {
    const state = poolOf(['a', 'b'], { retiredAtMs: { c: NOW } })
    assert.deepEqual(parsePoolState(JSON.parse(JSON.stringify(state))), state)

    const withReload = markEvictionReload(state, NOW + 5000)
    assert.deepEqual(parsePoolState(JSON.parse(JSON.stringify(withReload))), withReload)
    assert.equal(
      parsePoolState({ ...state, lastEvictionReloadAtMs: -1 }),
      undefined,
      'negative lastEvictionReloadAtMs is rejected'
    )
  })

  it('rejects anything that is not exactly the expected shape', () => {
    const broken: unknown[] = [
      undefined,
      null,
      'text',
      [],
      { members: [], retiredAtMs: {} },
      { profileId: 'p1', members: [], retiredAtMs: {} },
      { version: 1, profileId: 'p1', members: [], retiredAtMs: {} },
      { version: POOL_STATE_VERSION, profileId: '', members: [], retiredAtMs: {} },
      { version: POOL_STATE_VERSION, profileId: 'p1', members: {}, retiredAtMs: {} },
      { version: POOL_STATE_VERSION, profileId: 'p1', members: [], retiredAtMs: [] },
      {
        version: POOL_STATE_VERSION,
        profileId: 'p1',
        members: [],
        retiredAtMs: { a: 'yesterday' }
      },
      {
        version: POOL_STATE_VERSION,
        profileId: 'p1',
        members: [],
        retiredAtMs: { a: Number.NaN }
      },
      {
        version: POOL_STATE_VERSION,
        profileId: 'p1',
        members: [{ name: '', deadStrikes: 0 }],
        retiredAtMs: {}
      },
      {
        version: POOL_STATE_VERSION,
        profileId: 'p1',
        members: [{ name: 'a', deadStrikes: -1 }],
        retiredAtMs: {}
      },
      {
        version: POOL_STATE_VERSION,
        profileId: 'p1',
        members: [{ name: 'a', deadStrikes: 1.5 }],
        retiredAtMs: {}
      },
      {
        version: POOL_STATE_VERSION,
        profileId: 'p1',
        members: [{ name: 'a' }],
        retiredAtMs: {}
      },
      { version: POOL_STATE_VERSION, profileId: 'p1', members: [null], retiredAtMs: {} }
    ]
    for (const raw of broken) {
      assert.equal(parsePoolState(raw), undefined, JSON.stringify(raw))
    }
  })

  it('keeps one entry per member name', () => {
    const parsed = parsePoolState({
      version: POOL_STATE_VERSION,
      profileId: 'p1',
      members: [
        { name: 'a', deadStrikes: 0 },
        { name: 'a', deadStrikes: 1 }
      ],
      retiredAtMs: {}
    })

    assert.deepEqual(parsed && poolMemberNames(parsed), ['a'])
  })
})

describe('pruneRetired', () => {
  it('forgets cooldowns after the TTL and keeps the state object when nothing expired', () => {
    const state = poolOf([], { retiredAtMs: { fresh: NOW - 1000, stale: NOW - RETIRE_TTL_MS } })

    const pruned = pruneRetired(state, NOW)

    assert.deepEqual(Object.keys(pruned.retiredAtMs), ['fresh'])
    assert.equal(pruneRetired(pruned, NOW), pruned)
  })

  it('also forgets cooldowns stamped in the future by a wrong clock', () => {
    const state = poolOf([], { retiredAtMs: { skewed: NOW + RETIRE_TTL_MS, soon: NOW + 5 } })

    assert.deepEqual(Object.keys(pruneRetired(state, NOW).retiredAtMs), ['soon'])
  })
})

describe('recordLiveness', () => {
  it('counts consecutive dead observations, resets on a live one, and evicts at the threshold', () => {
    let state = poolOf(['a', 'b'])

    for (let round = 1; round <= DEAD_STRIKES_TO_EVICT; round += 1) {
      const update = recordLiveness(state, observe({ a: true, b: false }))
      state = update.state
      assert.equal(state.members[1].deadStrikes, round)
      assert.deepEqual(update.evict, round >= DEAD_STRIKES_TO_EVICT ? ['b'] : [])
    }

    const revived = recordLiveness(state, observe({ a: true, b: true }))
    assert.equal(revived.state.members[1].deadStrikes, 0)
    assert.deepEqual(revived.evict, [])
  })

  it('returns the same state object while everyone stays healthy, so nothing is rewritten', () => {
    const state = poolOf(['a', 'b'])

    assert.equal(recordLiveness(state, observe({ a: true, b: true })).state, state)
  })

  it('treats everyone being dead at once as a local outage and records nothing', () => {
    const state = poolOf(['a', 'b'])

    const result = recordLiveness(state, observe({ a: false, b: false }))

    assert.equal(result.state, state)
    assert.deepEqual(result.evict, [])
  })

  it('leaves members the kernel does not know yet untouched', () => {
    const state = poolOf(['a', 'fresh'])

    const result = recordLiveness(state, observe({ a: true }))

    assert.deepEqual(result.state.members, state.members)
    assert.deepEqual(result.evict, [])
  })
})

describe('membership transitions', () => {
  it('evicts with a cooldown, also for names that never made it into the pool', () => {
    const state = evictMembers(poolOf(['a', 'b']), ['a', 'ghost'], NOW)

    assert.deepEqual(poolMemberNames(state), ['b'])
    assert.deepEqual(state.retiredAtMs, { a: NOW, ghost: NOW })
  })

  it('removes members without any cooldown', () => {
    const state = removeMembers(poolOf(['a', 'b']), ['a'])

    assert.deepEqual(poolMemberNames(state), ['b'])
    assert.deepEqual(state.retiredAtMs, {})
  })

  it('appends new members at the back as standbys and ignores duplicates', () => {
    const state = admitMember(poolOf(['a']), 'b')

    assert.deepEqual(poolMemberNames(state), ['a', 'b'])
    assert.equal(admitMember(state, 'a'), state)
  })

  it('returns the same state for empty eviction and removal lists', () => {
    const state = emptyPoolState('p1')

    assert.equal(evictMembers(state, [], NOW), state)
    assert.equal(removeMembers(state, []), state)
  })

  it('fills vacated slots in place without shifting surviving incumbents left', () => {
    const prev = poolOf(['A', 'B', 'C', 'D'])
    const replaced = preserveMemberSlots(
      prev.members,
      admitMember(evictMembers(prev, ['A'], NOW), 'E')
    )
    assert.deepEqual(poolMemberNames(replaced), ['E', 'B', 'C', 'D'])

    // 仅扩池（3 席 -> 4 席）时老成员原位不动，新成员落在队尾
    const grown = preserveMemberSlots(
      poolOf(['A', 'B', 'C']).members,
      admitMember(poolOf(['A', 'B', 'C']), 'D')
    )
    assert.deepEqual(poolMemberNames(grown), ['A', 'B', 'C', 'D'])
  })
})
