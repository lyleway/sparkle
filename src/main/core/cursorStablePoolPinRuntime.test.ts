import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as nextMacrotask } from 'node:timers/promises'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_DELAY_TEST_URL,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { POOL_HEALTH_CHECK, poolNodeNameOf } from './cursorStablePoolCore'
import type * as PinRuntime from './cursorStablePoolPinRuntime'

const A = poolNodeNameOf('日本 02')
const B = poolNodeNameOf('台湾 01')
const C = poolNodeNameOf('新加坡 01')
const D = poolNodeNameOf('新加坡 02')
const ALL_NODES = [A, B, C, D]
const POLL_INTERVAL_MS = 3000

interface Group {
  type: 'Fallback'
  now: string
  fixed: string
  all: string[]
}

const world = {
  groups: {} as Record<string, Group>,
  alive: new Set<string>(),
  probed: new Set<string>(),
  quarantined: new Set<string>(),
  degraded: new Set<string>(),
  healthSwitchListener: undefined as ((group: string, toNode: string) => void) | undefined,
  activeSince: new Map<string, { node: string; sinceMs: number }>(),
  detailError: undefined as Error | undefined,
  detailCalls: 0,
  proxiesCalls: 0,
  calls: [] as string[],
  logs: [] as string[]
}

function resetWorld(): void {
  world.groups = Object.fromEntries(
    CURSOR_DEDICATED_GROUP_NAMES.map((name) => [
      name,
      { type: 'Fallback', now: A, fixed: '', all: [A, B] } as Group
    ])
  )
  world.alive = new Set([A, B])
  world.probed = new Set([A, B])
  world.quarantined = new Set()
  world.degraded = new Set()
  world.activeSince = new Map()
  world.detailError = undefined
  world.detailCalls = 0
  world.proxiesCalls = 0
  world.calls = []
  world.logs = []
}

function installMocks(): void {
  mock.module('./cursorStablePoolHealthRuntime', {
    exports: {
      observeCursorActiveNode: (group: string, node: string, nowMs = Date.now()): void => {
        const prev = world.activeSince.get(group)
        if (!prev || prev.node !== node) {
          world.activeSince.set(group, { node, sinceMs: nowMs })
        }
      },
      getCursorActiveSinceMs: (group: string, node: string): number => {
        const cur = world.activeSince.get(group)
        return cur && cur.node === node ? cur.sinceMs : 0
      },
      quarantineCursorNode: (): void => undefined,
      isCursorNodeQuarantined: (node: string): boolean => world.quarantined.has(node),
      isCursorNodeEvidenceDegraded: (node: string): boolean => world.degraded.has(node),
      registerCursorHealthSwitchListener: (
        listener: ((group: string, toNode: string) => void) | undefined
      ): void => {
        world.healthSwitchListener = listener
      },
      resetCursorHealthTracker: (group?: string): void => {
        if (group) world.activeSince.delete(group)
        else world.activeSince.clear()
      }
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
        const g = world.groups[name]
        return { ...g, all: [...g.all] }
      },
      mihomoProxies: async (): Promise<{
        proxies: Record<string, { alive: boolean; history: Array<{ time: string; delay: number }> }>
      }> => {
        world.proxiesCalls += 1
        return {
          proxies: Object.fromEntries(
            ALL_NODES.map((name) => [
              name,
              {
                alive: world.alive.has(name),
                history: world.probed.has(name)
                  ? [{ time: '2026-12-14T00:00:00Z', delay: world.alive.has(name) ? 80 : 0 }]
                  : []
              }
            ])
          )
        }
      },
      mihomoChangeProxy: async (
        group: string,
        node: string,
        options?: { source?: string }
      ): Promise<boolean> => {
        world.calls.push(`change:${group}:${node}:${options?.source ?? 'auto'}`)
        world.groups[group].fixed = node
        world.groups[group].now = node
        return true
      },
      mihomoUnfixedProxy: async (group: string): Promise<void> => {
        world.calls.push(`unfix:${group}`)
        world.groups[group].fixed = ''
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
    mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_700_000_000_000 })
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

    for (const groupName of CURSOR_DEDICATED_GROUP_NAMES) {
      assert.ok(world.calls.includes(`change:${groupName}:${A}:stable-pool-pin`))
      assert.ok(world.logs.includes(`[CursorStablePool]: [${groupName}] pinned 日本 02\n`))
    }
  })

  it('starts one timer no matter how often it is called', async () => {
    runtime.startCursorStablePoolPin()
    runtime.startCursorStablePoolPin()

    await tick()

    assert.equal(world.detailCalls, CURSOR_DEDICATED_GROUP_NAMES.length)
  })

  it('stays silent while the pool group does not exist, then pins once it appears', async () => {
    world.detailError = new Error('Proxy not found')
    runtime.startCursorStablePoolPin()
    await tick(3)
    assert.deepEqual(world.logs, [])
    assert.equal(world.detailCalls, 3 * CURSOR_DEDICATED_GROUP_NAMES.length, 'it keeps polling')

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

    world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed = ''
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = B
    await tick()

    assert.ok(world.calls.includes(`detail:${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(
      world.calls.includes(`delay:${A}:${CURSOR_DELAY_TEST_URL}:${POOL_HEALTH_CHECK.timeout}`)
    )
    assert.ok(world.calls.includes(`change:${CURSOR_DEDICATED_GROUP_NAME}:${A}:stable-pool-pin`))
  })

  it('forgets the pin when the pool group is unfixed on purpose, but not for other groups', async () => {
    runtime.startCursorStablePoolPin()
    await tick(2)
    world.calls = []

    world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed = ''
    runtime.notifyStablePoolUnfixed('自动选择')
    await tick()
    assert.ok(
      world.calls.some((call) => call.startsWith('delay:')),
      'another group says nothing about this pin, so the lost pin is retested'
    )

    world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed = A
    await tick()
    world.calls = []
    world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed = ''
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
    world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed = poolNodeNameOf('已移除节点')

    await runtime.pollStablePoolPinNow()

    assert.ok(world.calls.includes(`unfix:${CURSOR_DEDICATED_GROUP_NAME}`))
  })

  it('releases an orphan pin through the controller API', async () => {
    world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed = poolNodeNameOf('已移除节点')
    runtime.startCursorStablePoolPin()

    await tick()

    assert.ok(world.calls.includes(`unfix:${CURSOR_DEDICATED_GROUP_NAME}`))
  })

  it('fetches /proxies at most once when pinning all 3 groups and zero times once pinned in steady state', async () => {
    runtime.startCursorStablePoolPin()

    await tick()
    assert.equal(world.proxiesCalls, 0, 'first tick only observes unstable candidate')

    await tick()
    assert.equal(world.proxiesCalls, 1, 'all 3 groups share a single /proxies fetch when pinning')

    await tick(3)
    assert.equal(world.proxiesCalls, 1, 'steady-state pinned ticks never call /proxies')
  })

  it('rebalances colliding pinned groups onto an unoccupied alive seat while skipping quarantined nodes', async () => {
    world.groups = {
      [CURSOR_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: B, fixed: B, all: [A, D, B, C] },
      [CURSOR_LATEST_DEDICATED_GROUP_NAME]: {
        type: 'Fallback',
        now: B,
        fixed: B,
        all: [B, D, C, A]
      },
      [CURSOR_3_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: C, fixed: C, all: [C, D, A, B] }
    }
    world.alive = new Set([A, B, C, D])
    world.probed = new Set([A, B, C, D])
    world.quarantined = new Set([A, D])
    runtime.startCursorStablePoolPin()

    // 所有空闲席位均处于隔离期：不拉取 /proxies，不触发改钉
    await tick()
    assert.equal(world.proxiesCalls, 0)
    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed, B)

    // 热备 D 脱离隔离期：保留首位归属 B 的 Latest，将冲突的主组平滑改钉到空闲热备 D
    world.quarantined = new Set([A])
    await tick()
    assert.equal(world.proxiesCalls, 1)
    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed, D)
    assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].fixed, B)
    assert.equal(world.groups[CURSOR_3_DEDICATED_GROUP_NAME].fixed, C)
    assert.ok(
      world.logs.includes(
        `[CursorStablePool]: [${CURSOR_DEDICATED_GROUP_NAME}] rebalanced 台湾 01 -> 新加坡 02 (avoid shared node)\n`
      )
    )

    // 散开后稳态 3 组各占不同节点：后续轮询 0 次拉取 /proxies
    await tick(3)
    assert.equal(world.proxiesCalls, 1)
  })

  it('retries lost-pin probe once after 3s to filter transient blips without blocking sibling groups', async () => {
    world.groups = {
      [CURSOR_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: A, fixed: A, all: [A, B, C] },
      [CURSOR_LATEST_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: B, fixed: B, all: [B, C, A] },
      [CURSOR_3_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: C, fixed: C, all: [C, A, B] }
    }
    world.alive = new Set([A, B, C])
    world.probed = new Set([A, B, C])
    runtime.startCursorStablePoolPin()
    await tick()
    world.calls = []
    world.logs = []

    // Latest 丢钉且第 1 次复测遇到短暂抖动失败（alive 暂缺 B）
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].fixed = ''
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = C
    world.alive.delete(B)
    await tick()

    // 第 1 次复测已发出，尚未判死（正等待 3 秒补测）
    assert.equal(
      world.calls.filter((c) => c.startsWith(`delay:${B}:`)).length,
      1,
      'first probe attempt fired immediately'
    )
    assert.ok(
      !world.logs.some((l) => l.includes('confirmed dead')),
      'must not declare confirmed dead before second attempt'
    )

    // 在 3 秒等待期间，B 恢复存活；下一轮 3 秒 tick 到来时：
    // 1) 主组与 Cursor 3 组不被 Latest 的复测等待阻塞，照常轮询；
    // 2) Latest 第 2 次复测通过并成功恢复原钉，零误杀
    world.alive.add(B)
    world.calls = []
    await tick()

    assert.ok(
      world.calls.includes(`detail:${CURSOR_DEDICATED_GROUP_NAME}`),
      'sibling main group continues polling while Latest is reprobing'
    )
    assert.ok(
      world.calls.includes(`detail:${CURSOR_3_DEDICATED_GROUP_NAME}`),
      'sibling cursor3 group continues polling while Latest is reprobing'
    )
    assert.equal(
      world.calls.filter((c) => c.startsWith(`delay:${B}:`)).length,
      1,
      'second probe attempt fired after 3s delay'
    )
    assert.ok(
      world.calls.includes(`change:${CURSOR_LATEST_DEDICATED_GROUP_NAME}:${B}:stable-pool-pin`),
      'pin restored after transient blip recovered on attempt 2'
    )
    assert.ok(
      world.logs.includes(
        `[CursorStablePool]: [${CURSOR_LATEST_DEDICATED_GROUP_NAME}] restored pin on 台湾 01 after a single probe blip\n`
      )
    )
    assert.ok(!world.logs.some((l) => l.includes('confirmed dead')))
  })

  it('confirms dead only when both 3s-spaced probe attempts fail, and aborts pending retry on deliberate unfix', async () => {
    world.groups = {
      [CURSOR_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: A, fixed: A, all: [A, B] },
      [CURSOR_LATEST_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: B, fixed: B, all: [B, A] },
      [CURSOR_3_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: B, fixed: B, all: [B, A] }
    }
    world.alive = new Set([A, B])
    world.probed = new Set([A, B])
    runtime.startCursorStablePoolPin()
    await tick()
    world.calls = []
    world.logs = []

    // 场景 1：两次复测全失败才 confirmed dead
    world.groups[CURSOR_DEDICATED_GROUP_NAME].fixed = ''
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = B
    world.alive.delete(A)
    await tick()
    assert.ok(!world.logs.some((l) => l.includes('confirmed dead')))

    await tick()
    assert.equal(world.calls.filter((c) => c.startsWith(`delay:${A}:`)).length, 2)
    assert.ok(
      world.logs.includes(
        `[CursorStablePool]: [${CURSOR_DEDICATED_GROUP_NAME}] pin lost on 日本 02, confirmed dead; following the pool's fallback\n`
      )
    )

    // 场景 2：等待 3 秒期间主动解钉，直接中止第 2 次补测
    world.calls = []
    world.logs = []
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].fixed = ''
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = A
    world.alive.delete(B)
    await tick()
    assert.equal(world.calls.filter((c) => c.startsWith(`delay:${B}:`)).length, 1)

    runtime.notifyStablePoolUnfixed(CURSOR_LATEST_DEDICATED_GROUP_NAME)
    await tick()
    assert.equal(
      world.calls.filter((c) => c.startsWith(`delay:${B}:`)).length,
      1,
      'aborted second attempt after deliberate unfix'
    )
    assert.ok(!world.logs.some((l) => l.includes('confirmed dead')))
  })

  it('never rebalances a shared healthy pin onto an evidence-degraded free seat and adopts health switches immediately', async () => {
    world.groups = {
      [CURSOR_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: A, fixed: A, all: [A, D, B, C] },
      [CURSOR_LATEST_DEDICATED_GROUP_NAME]: {
        type: 'Fallback',
        now: B,
        fixed: B,
        all: [B, D, C, A]
      },
      [CURSOR_3_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: A, fixed: A, all: [C, D, A, B] }
    }
    world.alive = new Set([A, B, C, D])
    world.probed = new Set([A, B, C, D])
    // 空闲席位 C 和 D 都在离线台账中标为劣化：共钉健康节点 A 的 Cursor 3 绝不可被推入劣化席位，且零多余 /proxies 拉取
    world.degraded = new Set([C, D])
    world.activeSince.set(CURSOR_DEDICATED_GROUP_NAME, { node: A, sinceMs: 1_000 })
    world.activeSince.set(CURSOR_3_DEDICATED_GROUP_NAME, { node: A, sinceMs: 2_000 })

    runtime.startCursorStablePoolPin()
    await tick()

    assert.equal(world.groups[CURSOR_3_DEDICATED_GROUP_NAME].fixed, A)
    assert.equal(
      world.proxiesCalls,
      0,
      'skips /proxies fetch when all unoccupied seats are degraded'
    )
    assert.ok(!world.logs.some((l) => l.includes('rebalanced')))

    // 数据面自愈切走 A -> B 后立刻经监听器同步 adoptPin：0-3 秒内 B 丢钉时只复测 B，绝不救回刚被换下的 A
    world.calls = []
    world.logs = []
    world.healthSwitchListener?.(CURSOR_3_DEDICATED_GROUP_NAME, B)
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].fixed = ''
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = A
    await tick()

    assert.equal(
      world.calls.some((c) => c.startsWith(`delay:${B}:`)),
      true
    )
    assert.equal(
      world.calls.some((c) => c.startsWith(`delay:${A}:`)),
      false
    )
    assert.equal(world.groups[CURSOR_3_DEDICATED_GROUP_NAME].fixed, B)
  })
})
