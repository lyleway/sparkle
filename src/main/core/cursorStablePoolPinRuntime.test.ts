import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as nextMacrotask } from 'node:timers/promises'
import { CURSOR_DEDICATED_GROUP_NAME, CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { POOL_HEALTH_CHECK, poolNodeNameOf } from './cursorStablePoolCore'
import type * as PinRuntime from './cursorStablePoolPinRuntime'

const A = poolNodeNameOf('日本 02')
const B = poolNodeNameOf('台湾 01')
const POLL_INTERVAL_MS = 3000

interface Group {
  type: 'Fallback'
  now: string
  fixed: string
  all: string[]
}

const world = {
  group: { type: 'Fallback', now: A, fixed: '', all: [A, B] } as Group,
  alive: new Set<string>(),
  probed: new Set<string>(),
  detailError: undefined as Error | undefined,
  detailCalls: 0,
  calls: [] as string[],
  logs: [] as string[]
}

function resetWorld(): void {
  world.group = { type: 'Fallback', now: A, fixed: '', all: [A, B] }
  world.alive = new Set([A, B])
  world.probed = new Set([A, B])
  world.detailError = undefined
  world.detailCalls = 0
  world.calls = []
  world.logs = []
}

function installMocks(): void {
  mock.module('./cursorStablePoolHealthRuntime', {
    exports: {
      observeCursorActiveNode: (): void => undefined,
      resetCursorHealthTracker: (): void => undefined
    }
  })
  mock.module('../utils/log', {
    exports: {
      appendAppLog: async (line: string): Promise<void> => {
        world.logs.push(line)
      }
    }
  })
  mock.module('./mihomoApi', {
    exports: {
      mihomoGroupDetail: async (name: string): Promise<Group> => {
        world.detailCalls += 1
        if (world.detailError) {
          throw world.detailError
        }
        world.calls.push(`detail:${name}`)
        return { ...world.group, all: [...world.group.all] }
      },
      mihomoProxies: async (): Promise<{
        proxies: Record<string, { alive: boolean; history: Array<{ time: string; delay: number }> }>
      }> => ({
        proxies: Object.fromEntries(
          world.group.all.map((name) => [
            name,
            {
              alive: world.alive.has(name),
              history: world.probed.has(name)
                ? [{ time: '2026-12-14T00:00:00Z', delay: world.alive.has(name) ? 80 : 0 }]
                : []
            }
          ])
        )
      }),
      mihomoChangeProxy: async (
        group: string,
        node: string,
        options?: { source?: string }
      ): Promise<boolean> => {
        world.calls.push(`change:${group}:${node}:${options?.source ?? 'auto'}`)
        world.group.fixed = node
        world.group.now = node
        return true
      },
      mihomoUnfixedProxy: async (group: string): Promise<void> => {
        world.calls.push(`unfix:${group}`)
        world.group.fixed = ''
      },
      mihomoProxyDelay: async (
        node: string,
        url: string,
        options: { timeoutMs: number }
      ): Promise<{ delay: number }> => {
        world.calls.push(`delay:${node}:${url}:${options.timeoutMs}`)
        return { delay: world.alive.has(node) ? 120 : 0 }
      }
    }
  })
}

async function tick(times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    mock.timers.tick(POLL_INTERVAL_MS)
    // 让一轮异步轮询跑完：全部是微任务，setImmediate 回调执行时它们已清空
    await nextMacrotask()
  }
}

describe('cursorStablePoolPinRuntime', () => {
  let runtime: typeof PinRuntime

  before(installMocks)
  beforeEach(() => {
    resetWorld()
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_700_000_000_000 })
    delete require.cache[require.resolve('./cursorStablePoolPinRuntime')]
    runtime = require('./cursorStablePoolPinRuntime') as typeof PinRuntime
  })
  afterEach(() => {
    mock.timers.reset()
  })

  it('pins the pool exit through the controller after two stable polls', async () => {
    runtime.startCursorStablePoolPin()

    await tick()
    assert.ok(!world.calls.some((call) => call.startsWith('change:')))
    await tick()

    assert.ok(world.calls.includes(`change:${CURSOR_DEDICATED_GROUP_NAME}:${A}:stable-pool-pin`))
    assert.deepEqual(world.logs, ['[CursorStablePool]: pinned 日本 02\n'])
  })

  it('starts one timer no matter how often it is called', async () => {
    runtime.startCursorStablePoolPin()
    runtime.startCursorStablePoolPin()

    await tick()

    assert.equal(world.detailCalls, 1)
  })

  it('stays silent while the pool group does not exist, then pins once it appears', async () => {
    world.detailError = new Error('Proxy not found')
    runtime.startCursorStablePoolPin()
    await tick(3)
    assert.deepEqual(world.logs, [])
    assert.equal(world.detailCalls, 3, 'it keeps polling')

    world.detailError = undefined
    await tick(2)

    assert.ok(world.calls.includes(`change:${CURSOR_DEDICATED_GROUP_NAME}:${A}:stable-pool-pin`))
  })

  it('never pins a member the kernel reports dead', async () => {
    world.alive.clear()
    runtime.startCursorStablePoolPin()

    await tick(4)

    assert.ok(!world.calls.some((call) => call.startsWith('change:')))
  })

  it('retests a lost pin with the Cursor probe target and the pool timeout', async () => {
    runtime.startCursorStablePoolPin()
    await tick(2)
    world.calls = []

    world.group.fixed = ''
    world.group.now = B
    await tick()

    assert.deepEqual(world.calls.slice(0, 2), [
      `detail:${CURSOR_DEDICATED_GROUP_NAME}`,
      `delay:${A}:${CURSOR_DELAY_TEST_URL}:${POOL_HEALTH_CHECK.timeout}`
    ])
    assert.ok(world.calls.includes(`change:${CURSOR_DEDICATED_GROUP_NAME}:${A}:stable-pool-pin`))
  })

  it('forgets the pin when the pool group is unfixed on purpose, but not for other groups', async () => {
    runtime.startCursorStablePoolPin()
    await tick(2)
    world.calls = []

    world.group.fixed = ''
    runtime.notifyStablePoolUnfixed('自动选择')
    await tick()
    assert.ok(
      world.calls.some((call) => call.startsWith('delay:')),
      'another group says nothing about this pin, so the lost pin is retested'
    )

    world.group.fixed = A
    await tick()
    world.calls = []
    world.group.fixed = ''
    runtime.notifyStablePoolUnfixed(CURSOR_DEDICATED_GROUP_NAME)
    await tick()

    assert.ok(
      !world.calls.some((call) => call.startsWith('delay:')),
      'a deliberate unfix is not a loss'
    )
  })

  it('never pins a member that has no probe history yet (cold reload default alive=true)', async () => {
    world.probed.clear()
    runtime.startCursorStablePoolPin()

    await tick(4)

    assert.ok(!world.calls.some((call) => call.startsWith('change:')))
  })

  it('releases an orphan pin immediately when pollStablePoolPinNow is triggered', async () => {
    world.group.fixed = poolNodeNameOf('已移除节点')

    await runtime.pollStablePoolPinNow()

    assert.ok(world.calls.includes(`unfix:${CURSOR_DEDICATED_GROUP_NAME}`))
  })

  it('releases an orphan pin through the controller API', async () => {
    world.group.fixed = poolNodeNameOf('已移除节点')
    runtime.startCursorStablePoolPin()

    await tick()

    assert.ok(world.calls.includes(`unfix:${CURSOR_DEDICATED_GROUP_NAME}`))
  })
})
