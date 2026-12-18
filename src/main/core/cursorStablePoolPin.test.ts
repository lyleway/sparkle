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
  alive: Set<string>
  selected: string[]
  probed: string[]
  failovers: string[]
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
    alive: new Set([A, B, C]),
    selected: [],
    probed: [],
    failovers: [],
    activeReported: [],
    logs: [],
    ...initial
  }
  const deps: StablePoolPinDeps = {
    loadGroup: async (): Promise<StablePoolGroupSnapshot> => ({
      now: world.now,
      all: [...world.all]
    }),
    probe: async (node): Promise<boolean> => {
      world.probed.push(node)
      return world.alive.has(node)
    },
    select: async (node): Promise<void> => {
      world.selected.push(node)
      world.now = node
    },
    failover: async (failedNode): Promise<boolean> => {
      world.failovers.push(failedNode)
      const replacement = world.all.find((n) => n !== failedNode && world.alive.has(n))
      if (!replacement) {
        return false
      }
      world.now = replacement
      return true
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

describe('cursorStablePoolPin (select single-arbitrator controller)', () => {
  it('aligns active node without probing during startup/reload checks and respects valid selection', async () => {
    const { world, pin } = makeHarness({ now: B })
    await pin.pollOnce({ probeActive: false })

    assert.deepEqual(world.activeReported, [B])
    assert.equal(world.probed.length, 0)
    assert.equal(world.selected.length, 0)
    assert.equal(world.failovers.length, 0)
  })

  it('repairs orphan or empty selection immediately using pickInitial or first pool member', async () => {
    const { world, pin } = makeHarness({ now: poolNodeNameOf('已淘汰节点'), all: [A, B] })
    await pin.pollOnce({ probeActive: false })

    assert.deepEqual(world.selected, [A])
    assert.equal(world.now, A)
    assert.deepEqual(world.activeReported, [A])
    assert.deepEqual(world.logs, ['pinned 日本 02'])
  })

  it('absorbs healthy or transient-blip active nodes silently with zero switches during 60s probe', async () => {
    const { world, pin } = makeHarness({ now: A, alive: new Set([A, B]) })
    await pin.pollOnce({ probeActive: true })
    await pin.pollOnce({ probeActive: true })

    assert.deepEqual(world.probed, [A, A])
    assert.equal(world.failovers.length, 0)
    assert.equal(world.now, A)
    assert.equal(world.logs.length, 0)
  })

  it('triggers evidence-aware failover only when 2-round probe confirms active pool node dead', async () => {
    const { world, pin } = makeHarness({ now: A, alive: new Set([B, C]) })
    await pin.pollOnce({ probeActive: true })

    assert.deepEqual(world.probed, [A])
    assert.deepEqual(world.failovers, [A])
    assert.equal(world.now, B)
  })

  it('skips probing non-pool manual selections and ignores stale in-flight probes after adoptPin or reset', async () => {
    const { world, pin } = makeHarness({ now: '用户手选节点', all: [A, B, '用户手选节点'] })
    await pin.pollOnce({ probeActive: true })
    assert.equal(world.probed.length, 0)
    assert.deepEqual(world.activeReported, ['用户手选节点'])

    // In-flight probe superseded by adoptPin does not failover
    let releaseProbe = (): void => undefined
    const failovers: string[] = []
    const slowPin = createStablePoolPin({
      loadGroup: async () => ({ now: A, all: [A, B] }),
      probe: async () => {
        await new Promise<void>((r) => {
          releaseProbe = r
        })
        return false
      },
      select: async () => undefined,
      failover: async (node) => {
        failovers.push(node)
        return true
      },
      log: async () => undefined
    })
    const inflight = slowPin.pollOnce({ probeActive: true })
    await Promise.resolve()
    slowPin.adoptPin(B)
    releaseProbe()
    await inflight
    assert.equal(failovers.length, 0)
  })
})
