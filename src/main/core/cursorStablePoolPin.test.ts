import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { poolNodeNameOf } from './cursorStablePoolCore'
import {
  createStablePoolPin,
  type StablePoolGroupSnapshot,
  type StablePoolPin,
  type StablePoolPinDeps
} from './cursorStablePoolPin'

const A = poolNodeNameOf('日本 02')
const B = poolNodeNameOf('韩国 01')
const C = poolNodeNameOf('日本 M1')

interface FakeWorld {
  now: string
  all: string[]
  selected: string[]
  activeReported: string[]
  logs: string[]
}

function makeHarness(initial?: Partial<FakeWorld>): {
  world: FakeWorld
  pin: StablePoolPin
} {
  const world: FakeWorld = {
    now: A,
    all: [A, B, C],
    selected: [],
    activeReported: [],
    logs: [],
    ...initial
  }
  const deps: StablePoolPinDeps = {
    loadGroup: async (): Promise<StablePoolGroupSnapshot> => ({
      now: world.now,
      all: [...world.all]
    }),
    select: async (node): Promise<void> => {
      world.selected.push(node)
      world.now = node
    },
    onActiveNode: (node) => {
      world.activeReported.push(node)
    },
    log: async (msg) => {
      world.logs.push(msg)
    }
  }
  return { world, pin: createStablePoolPin(deps) }
}

describe('cursorStablePoolPin (select single-arbitrator alignment controller)', () => {
  it('aligns active node without switching and respects valid pool or manual selections', async () => {
    const { world, pin } = makeHarness({ now: B })
    await pin.pollOnce()
    assert.deepEqual(world.activeReported, [B])
    assert.equal(world.selected.length, 0)
    assert.equal(world.logs.length, 0)

    world.now = '用户手选节点'
    world.all = [A, B, '用户手选节点']
    await pin.pollOnce()
    assert.deepEqual(world.activeReported, [B, '用户手选节点'])
    assert.equal(world.selected.length, 0)
  })

  it('repairs orphan or empty selection immediately using pickInitial or first pool member', async () => {
    const { world, pin } = makeHarness({ now: poolNodeNameOf('已淘汰节点'), all: [A, B] })
    await pin.pollOnce()

    assert.deepEqual(world.selected, [A])
    assert.equal(world.now, A)
    assert.deepEqual(world.activeReported, [A])
    assert.deepEqual(world.logs, ['pinned 日本 02'])
  })

  it('skips orphan repair write when adoptPin or reset supersedes an in-flight loadGroup', async () => {
    let releaseLoad = (): void => undefined
    const selected: string[] = []
    const slowPin = createStablePoolPin({
      loadGroup: async () => {
        await new Promise<void>((r) => {
          releaseLoad = r
        })
        return { now: '', all: [A, B] }
      },
      select: async (node) => {
        selected.push(node)
      },
      log: async () => undefined
    })
    const inflight = slowPin.pollOnce()
    await Promise.resolve()
    slowPin.adoptPin('')
    slowPin.adoptPin(B)
    releaseLoad()
    await inflight
    assert.equal(selected.length, 0)
  })

  it('handles empty group, orphan without pool members, pickInitial, and reset cleanly', async () => {
    const empty = makeHarness({ now: '', all: [] })
    await empty.pin.pollOnce()
    assert.equal(empty.world.selected.length, 0)
    assert.equal(empty.world.activeReported.length, 0)

    const noPool = makeHarness({ now: 'missing', all: ['非池节点'] })
    await noPool.pin.pollOnce()
    assert.equal(noPool.world.selected.length, 0)

    const picked = createStablePoolPin({
      loadGroup: async () => ({ now: '', all: [A, B] }),
      pickInitial: () => B,
      select: async (node) => {
        empty.world.selected.push(node)
      },
      log: async () => undefined
    })
    await picked.pollOnce()
    assert.deepEqual(empty.world.selected, [B])

    let releaseLoad = (): void => undefined
    const resetPin = createStablePoolPin({
      loadGroup: async () => {
        await new Promise<void>((r) => {
          releaseLoad = r
        })
        return { now: '', all: [A] }
      },
      select: async (node) => {
        noPool.world.selected.push(node)
      },
      log: async () => undefined
    })
    const inflight = resetPin.pollOnce()
    await Promise.resolve()
    resetPin.reset()
    releaseLoad()
    await inflight
    assert.equal(noPool.world.selected.length, 0)
  })
})
