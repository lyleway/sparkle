import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setImmediate as nextMacrotask } from 'node:timers/promises'
import {
  STICKY_PIN_RESTORE_COOLDOWN_MS,
  type StickyPinGroupSnapshot
} from './autoSelectStickyPinCore'
import { poolNodeNameOf } from './cursorStablePoolCore'
import { createStablePoolPin, type StablePoolPin } from './cursorStablePoolPin'
import { createCursorPoolHealthTracker } from './cursorStablePoolHealthCore'

const A = poolNodeNameOf('日本 02')
const B = poolNodeNameOf('台湾 01')
const C = poolNodeNameOf('美国 03')

/** 把内核 fallback 的语义建成可操作的小世界：固定且存活就用固定；固定节点一死，内核自己清固定并改走首个存活成员。 */
class World {
  readonly members = [A, B, C]
  readonly alive = new Set<string>([A, B, C])
  fixed = ''
  now = A
  clock = 1_700_000_000_000
  readonly calls: string[] = []
  readonly logs: string[] = []
  readonly quarantined: string[] = []
  readonly activeReports: string[] = []
  /** 依次在每次 loadGroup 返回前执行：模拟等待期间有人改了内核。 */
  loadHooks: Array<() => void> = []
  /** 卡住探测：模拟独立探测还在途中。 */
  gate: Promise<void> | undefined

  settle(): void {
    if (this.fixed && !this.alive.has(this.fixed)) {
      this.fixed = ''
    }
    this.now = this.fixed || this.members.find((m) => this.alive.has(m)) || this.members[0]
  }

  kill(node: string): void {
    this.alive.delete(node)
    this.settle()
  }

  revive(node: string): void {
    this.alive.add(node)
    this.settle()
  }

  /** 全组并发体检的偶发误报：节点其实健康，内核却清掉了它的固定并改走别的成员。 */
  blip(node: string): void {
    if (this.fixed === node) {
      this.fixed = ''
    }
    this.now = this.members.find((m) => m !== node && this.alive.has(m)) ?? node
  }

  snapshot(): StickyPinGroupSnapshot {
    return { type: 'Fallback', now: this.now, fixed: this.fixed, all: [...this.members] }
  }

  pinCalls(): string[] {
    return this.calls.filter((call) => call.startsWith('pin:'))
  }

  clearHistory(): void {
    this.calls.length = 0
    this.logs.length = 0
    this.quarantined.length = 0
    this.activeReports.length = 0
  }
}

function createRig(world: World): StablePoolPin {
  return createStablePoolPin({
    loadGroup: async () => {
      world.loadHooks.shift()?.()
      return world.snapshot()
    },
    isAlive: async (node) => world.alive.has(node),
    probe: async (node) => {
      world.calls.push(`probe:${node}`)
      await world.gate
      return world.alive.has(node)
    },
    pin: async (node) => {
      world.calls.push(`pin:${node}`)
      world.fixed = node
      world.settle()
    },
    unpin: async () => {
      world.calls.push('unpin')
      world.fixed = ''
      world.settle()
    },
    quarantine: (node) => {
      world.quarantined.push(node)
    },
    onActiveNode: (node) => {
      world.activeReports.push(node)
    },
    now: () => world.clock,
    log: async (message) => {
      world.logs.push(message)
    }
  })
}

async function poll(pin: StablePoolPin, world: World, times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    world.clock += 3000
    await pin.pollOnce()
  }
}

describe('cursorStablePoolPin', () => {
  it('pins the member the kernel picked once it has stayed first for two polls', async () => {
    const world = new World()
    const pin = createRig(world)

    await poll(pin, world)
    assert.deepEqual(world.pinCalls(), [], 'one observation is not enough')

    await poll(pin, world)
    assert.deepEqual(world.pinCalls(), [`pin:${A}`])
    assert.deepEqual(world.logs, ['pinned 日本 02'])
  })

  it('never pins a member the kernel reports dead, even when every member is dead', async () => {
    const world = new World()
    world.alive.clear()
    world.settle()
    const pin = createRig(world)

    await poll(pin, world, 4)

    assert.deepEqual(world.pinCalls(), [])
  })

  it('keeps the pinned member when an earlier member recovers', async () => {
    const world = new World()
    world.kill(A)
    const pin = createRig(world)
    await poll(pin, world, 2)
    assert.deepEqual(world.pinCalls(), [`pin:${B}`])

    world.revive(A)
    await poll(pin, world, 5)

    assert.equal(world.now, B, 'fallback alone would flip back to the first member')
    assert.deepEqual(world.pinCalls(), [`pin:${B}`])
  })

  it('hands the pin to the next live member only after the pinned one is confirmed dead', async () => {
    const world = new World()
    const pin = createRig(world)
    await poll(pin, world, 2)
    world.clearHistory()

    world.kill(A)
    await poll(pin, world)
    assert.deepEqual(world.calls, [`probe:${A}`], 'a single-point retest comes first')
    assert.deepEqual(world.quarantined, [A], 'confirmed dead node is immediately quarantined')
    assert.deepEqual(world.logs, [
      "pin lost on 日本 02, confirmed dead; following the pool's fallback"
    ])

    await poll(pin, world, 2)
    assert.deepEqual(world.pinCalls(), [`pin:${B}`])
    assert.equal(world.logs.at(-1), 'pinned 台湾 01 (left 日本 02)')
  })

  it('restores the pin after a probe blip, and replaces a member that blips again within the cooldown', async () => {
    const world = new World()
    const pin = createRig(world)
    await poll(pin, world, 2)
    world.clearHistory()

    world.blip(A)
    await poll(pin, world)
    assert.deepEqual(world.calls, [`probe:${A}`, `pin:${A}`])
    assert.deepEqual(world.logs, ['restored pin on 日本 02 after a single probe blip'])

    await poll(pin, world)
    assert.deepEqual(
      world.calls,
      [`probe:${A}`, `pin:${A}`],
      'a quiet poll leaves the restored pin alone'
    )

    world.clearHistory()
    world.clock += STICKY_PIN_RESTORE_COOLDOWN_MS / 2
    world.blip(A)
    await poll(pin, world, 3)

    assert.deepEqual(world.pinCalls(), [`pin:${B}`])
    assert.ok(!world.calls.includes(`probe:${A}`), 'no second restore attempt inside the cooldown')
    assert.deepEqual(
      world.quarantined,
      [A],
      'abandoned cooldown member is also quarantined to prevent ping-pong'
    )
  })

  it('releases an orphan pin that points outside the pool so fallback can fail over again', async () => {
    const world = new World()
    world.fixed = poolNodeNameOf('已移除节点')
    const pin = createRig(world)

    await poll(pin, world)

    assert.deepEqual(world.calls, ['unpin'])
    assert.deepEqual(world.logs, ['released orphan pin 已移除节点'])
  })

  it('leaves a pin that was already in place alone', async () => {
    const world = new World()
    world.fixed = C
    world.settle()
    const pin = createRig(world)

    await poll(pin, world, 5)

    assert.deepEqual(world.calls, [])
    assert.deepEqual(world.quarantined, [])
    assert.equal(world.now, C)
  })

  it('does not treat a user unfix as a lost pin', async () => {
    const world = new World()
    const pin = createRig(world)
    await poll(pin, world, 2)
    world.clearHistory()

    world.fixed = ''
    pin.reset()
    await poll(pin, world)
    assert.deepEqual(world.calls, [], 'nothing to restore')

    await poll(pin, world)
    assert.deepEqual(world.pinCalls(), [`pin:${A}`], 'a fresh observation pins the live member')
  })

  it('drops a restore that a reset overtook while the probe was running', async () => {
    const world = new World()
    const pin = createRig(world)
    await poll(pin, world, 2)
    world.clearHistory()

    world.blip(A)
    let release!: () => void
    world.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const inFlight = poll(pin, world)
    await nextMacrotask()
    assert.deepEqual(world.calls, [`probe:${A}`], 'the poll is parked inside the probe')

    pin.reset()
    release()
    await inFlight

    assert.deepEqual(world.calls, [`probe:${A}`], 'the stale verdict must not touch the kernel')
  })

  it('drops a pin decision when someone else pinned while the member was being checked', async () => {
    const world = new World()
    const pin = createRig(world)
    await poll(pin, world)

    world.loadHooks = [
      () => undefined,
      () => {
        world.fixed = B
        world.settle()
      }
    ]
    await poll(pin, world)

    assert.deepEqual(world.pinCalls(), [])
    assert.equal(world.fixed, B)
  })

  it('does not pin again when the same member got pinned while it was being checked', async () => {
    const world = new World()
    const pin = createRig(world)
    await poll(pin, world)

    world.loadHooks = [
      () => undefined,
      () => {
        world.fixed = A
        world.settle()
      }
    ]
    await poll(pin, world)

    assert.deepEqual(world.pinCalls(), [])
    assert.deepEqual(world.logs, [])
  })

  it('drops a pin decision that a reset overtook while the member was being checked', async () => {
    const world = new World()
    const pin = createRig(world)
    await poll(pin, world)

    world.loadHooks = [() => undefined, () => pin.reset()]
    await poll(pin, world)

    assert.deepEqual(world.pinCalls(), [])
  })

  it('surfaces controller failures to the caller', async () => {
    const pin = createStablePoolPin({
      loadGroup: async () => {
        throw new Error('controller down')
      },
      isAlive: async () => true,
      probe: async () => true,
      pin: async () => undefined,
      unpin: async () => undefined,
      now: () => 0,
      log: async () => undefined
    })

    await assert.rejects(pin.pollOnce(), /controller down/)
  })

  it('preserves continuous active uptime across a single probe blip and only resets once a new exit is pinned', async () => {
    const world = new World()
    const tracker = createCursorPoolHealthTracker()
    const pin = createStablePoolPin({
      loadGroup: async () => world.snapshot(),
      isAlive: async (node) => world.alive.has(node),
      probe: async (node) => world.alive.has(node),
      pin: async (node) => {
        world.fixed = node
        world.settle()
      },
      unpin: async () => {
        world.fixed = ''
        world.settle()
      },
      onActiveNode: (node) => {
        tracker.observeActive(node, world.clock)
      },
      now: () => world.clock,
      log: async (message) => {
        world.logs.push(message)
      }
    })

    await poll(pin, world, 2)
    const originalSinceMs = tracker.snapshot().sinceMs
    assert.equal(tracker.snapshot().activeNode, A)
    assert.ok(originalSinceMs > 0)

    // 3.5 小时后并发体检单次抖动：内核临时切到 B，但单点复测秒级救回 A，连续时长必须分毫不差
    world.clock += 3.5 * 60 * 60_000
    world.blip(A)
    await poll(pin, world, 2)
    assert.equal(tracker.snapshot().activeNode, A)
    assert.equal(tracker.snapshot().sinceMs, originalSinceMs)

    // 真正死亡并换到 B 钉住后，连续计时才切到 B 重新起算
    world.clock += 60_000
    world.kill(A)
    await poll(pin, world, 3)
    assert.equal(tracker.snapshot().activeNode, B)
    assert.ok(tracker.snapshot().sinceMs > originalSinceMs)
  })

  it('syncs internal pinned memory on adoptPin so an immediate drop verifies the adopted node rather than the stale shared node', async () => {
    const world = new World()
    const pin = createRig(world)
    await poll(pin, world, 2)
    assert.equal(world.fixed, A)

    // 外部防撞散开把本组从 A 平滑改钉到 B，同步 adoptPin(B)
    world.fixed = B
    world.settle()
    pin.adoptPin(B)
    world.calls.length = 0

    // 紧接着 B 丢固定：应单点复测 B，绝不能误把旧冲突节点 A 救回来
    world.blip(B)
    await poll(pin, world)
    assert.ok(world.calls.includes(`probe:${B}`))
    assert.ok(!world.calls.includes(`probe:${A}`))
    assert.equal(world.fixed, B)
  })
})
