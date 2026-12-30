import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as nextMacrotask } from 'node:timers/promises'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { originalNodeNameOf, poolNodeNameOf } from './cursorStablePoolCore'
import type * as PinRuntime from './cursorStablePoolPinRuntime'
import { evaluateProbeHistoryQuality, type ProbeQualitySummary } from './proxyProbeQualityCore'
import { resetSystemPowerGuardForTests, setSystemPowerGuardForTests } from './systemPowerGuard'
import { createSystemPowerGuard } from './systemPowerGuardCore'

const A = poolNodeNameOf('日本 02')
const B = poolNodeNameOf('台湾 01')
const C = poolNodeNameOf('新加坡 01')
const D = poolNodeNameOf('新加坡 02')
const ALL_NODES = [A, B, C, D]

interface Group {
  type: 'Selector'
  now: string
  all: string[]
}

const world = {
  groups: {} as Record<string, Group>,
  alive: new Set<string>(),
  unavailable: new Set<string>(),
  quarantined: new Set<string>(),
  degraded: new Set<string>(),
  evidence: new Map<string, NodeEvidence>(),
  probeQuality: new Map<string, ProbeQualitySummary>(),
  warmCalls: 0,
  healthSwitchListener: undefined as ((group: string, toNode: string) => void) | undefined,
  evidenceRefreshListener: undefined as (() => void) | undefined,
  activeSince: new Map<string, { node: string; sinceMs: number }>(),
  changeResult: true,
  changeError: undefined as Error | undefined,
  detailError: undefined as Error | undefined,
  detailCalls: 0,
  probeHook: undefined as ((node: string) => Promise<void> | void) | undefined,
  calls: [] as string[],
  failoverCalls: [] as Array<{ group: string; failedNode: string }>,
  logs: [] as string[]
}

function resetWorld(): void {
  world.groups = Object.fromEntries(
    CURSOR_DEDICATED_GROUP_NAMES.map((name, i) => [
      name,
      { type: 'Selector', now: ALL_NODES[i], all: [...ALL_NODES] } as Group
    ])
  )
  world.alive = new Set(ALL_NODES)
  world.unavailable = new Set()
  world.quarantined = new Set()
  world.degraded = new Set()
  world.evidence = new Map()
  world.probeQuality = new Map()
  world.warmCalls = 0
  world.activeSince = new Map()
  world.detailError = undefined
  world.changeResult = true
  world.changeError = undefined
  world.detailCalls = 0
  world.probeHook = undefined
  world.calls = []
  world.failoverCalls = []
  world.logs = []
}

function installMocks(): void {
  mock.module('./cursorStablePoolHealthRuntime', {
    exports: {
      LOST_PIN_REPROBE_DELAY_MS: 3000,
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
      isCursorNodeQuarantined: (node: string): boolean => world.quarantined.has(node),
      getCursorEvidenceMap: (): ReadonlyMap<string, NodeEvidence> => {
        const merged = new Map<string, NodeEvidence>(world.evidence)
        for (const node of world.degraded) {
          const key = originalNodeNameOf(node) ?? node
          merged.set(key, {
            tier: 'bad',
            failureRate: 0.02,
            upperBound: 0.03,
            attempts: 500
          })
        }
        return merged
      },
      getCachedPoolProbeQuality: (): ReadonlyMap<string, ProbeQualitySummary> => world.probeQuality,
      warmCursorEvidenceCache: async (): Promise<void> => {
        world.warmCalls += 1
      },
      registerCursorHealthSwitchListener: (
        listener: ((group: string, toNode: string) => void) | undefined
      ): void => {
        world.healthSwitchListener = listener
      },
      registerCursorEvidenceRefreshListener: (listener: (() => void) | undefined): void => {
        world.evidenceRefreshListener = listener
      },
      resetCursorHealthTracker: (group?: string): void => {
        if (group) world.activeSince.delete(group)
        else world.activeSince.clear()
      },
      probePoolNodeOnce: async (node: string): Promise<'alive' | 'failed' | 'unavailable'> => {
        world.calls.push(`probeOnce:${node}`)
        await world.probeHook?.(node)
        if (world.unavailable.has(node)) return 'unavailable'
        return world.alive.has(node) ? 'alive' : 'failed'
      },
      probePoolNodeTwoRounds: async (node: string): Promise<'alive' | 'failed' | 'unavailable'> => {
        world.calls.push(`probeTwo:${node}`)
        if (world.unavailable.has(node)) return 'unavailable'
        return world.alive.has(node) ? 'alive' : 'failed'
      },
      failoverCursorGroup: async (group: string, failedNode: string): Promise<boolean> => {
        world.failoverCalls.push({ group, failedNode })
        const replacement = world.groups[group].all.find(
          (n) => n !== failedNode && world.alive.has(n) && !world.degraded.has(n)
        )
        if (!replacement) {
          return false
        }
        world.groups[group].now = replacement
        world.healthSwitchListener?.(group, replacement)
        return true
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
        const g = world.groups[name]
        return { type: g.type, now: g.now, all: [...g.all] }
      },
      mihomoChangeProxy: async (
        group: string,
        node: string,
        opts?: { source?: string }
      ): Promise<boolean> => {
        if (world.changeError) {
          throw world.changeError
        }
        world.calls.push(`select:${group}:${node}:${opts?.source ?? 'auto'}`)
        if (!world.changeResult) {
          return false
        }
        world.groups[group].now = node
        return true
      }
    }
  })
}

async function flush(): Promise<void> {
  await nextMacrotask()
  await nextMacrotask()
}

describe('cursorStablePoolPinRuntime (select single-arbitrator)', () => {
  let runtime: typeof PinRuntime

  before(() => {
    installMocks()
    delete require.cache[require.resolve('./cursorStablePoolPinRuntime')]
    runtime = require('./cursorStablePoolPinRuntime') as typeof PinRuntime
  })

  beforeEach(() => {
    resetWorld()
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it('repairs orphan selection immediately on pollStablePoolPinNow without probing healthy seats', async () => {
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = poolNodeNameOf('已移出节点')
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = B
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = C
    world.degraded.add(A)

    await runtime.pollStablePoolPinNow()

    // 跳过劣化的 A，选中健康未占用的 D
    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].now, D)
    assert.ok(world.calls.includes(`select:${CURSOR_DEDICATED_GROUP_NAME}:${D}:stable-pool-pin`))
    assert.equal(world.failoverCalls.length, 0)
  })

  it('rebalances shared select seats by probing only the candidate standby on-demand and skipping degraded/dead standbys', async () => {
    // 主与 Latest 撞在 A，3 占 B；C 为死节点、D 存活 → 应把较新的 Latest 散开到 D
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = B
    world.activeSince.set(CURSOR_DEDICATED_GROUP_NAME, { node: A, sinceMs: 1_000 })
    world.activeSince.set(CURSOR_LATEST_DEDICATED_GROUP_NAME, { node: A, sinceMs: 5_000 })
    world.alive.delete(C)

    await runtime.pollStablePoolPinNow()

    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].now, A)
    assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now, D)
    assert.ok(world.calls.includes(`probeOnce:${C}`))
    assert.ok(world.calls.includes(`probeOnce:${D}`))
    assert.match(world.logs.join('\n'), /rebalanced 日本 02 -> 新加坡 02 \(avoid shared node\)/)
  })

  it('aligns locally every 60s without ever probing, switching, or quarantining active seats absent real business failures', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_700_000_000_000 })
    runtime.startCursorStablePoolPin()
    await flush()
    assert.equal(world.calls.filter((c) => c.startsWith('probe')).length, 0)

    // 即使模拟探针目标对 A 不通，无真实 Cursor 业务拨号失败时绝不探活、绝不切走、绝不打 confirmed dead
    world.alive.delete(A)
    world.calls = []
    mock.timers.tick(runtime.PIN_ALIGN_INTERVAL_MS)
    await flush()
    mock.timers.tick(runtime.PIN_ALIGN_INTERVAL_MS)
    await flush()

    assert.equal(world.calls.filter((c) => c.startsWith('probe')).length, 0)
    assert.equal(world.failoverCalls.length, 0)
    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].now, A)
    assert.equal(world.logs.length, 0)
  })

  it('skips on-demand candidate probe in rebalanceSharedPins during dark-wake settling', async () => {
    let wallMs = 1_700_000_000_000
    const guard = createSystemPowerGuard({
      nowWallMs: () => wallMs,
      nowMonoMs: () => 10_000,
      isOnline: () => true,
      getIdleTimeSec: () => 3600
    })
    setSystemPowerGuardForTests(guard)
    try {
      wallMs += 3600_000
      world.groups[CURSOR_DEDICATED_GROUP_NAME].now = A
      world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = A
      world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = B
      world.activeSince.set(CURSOR_DEDICATED_GROUP_NAME, { node: A, sinceMs: 1_000 })
      world.activeSince.set(CURSOR_LATEST_DEDICATED_GROUP_NAME, { node: A, sinceMs: 5_000 })

      await runtime.pollStablePoolPinNow()

      assert.equal(world.calls.filter((c) => c.startsWith('probe')).length, 0)
      assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now, A)
    } finally {
      resetSystemPowerGuardForTests()
    }
  })

  it('aborts shared-seat rebalance without blacklisting standbys when probe facility is unavailable', async () => {
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = B
    world.activeSince.set(CURSOR_DEDICATED_GROUP_NAME, { node: A, sinceMs: 1_000 })
    world.activeSince.set(CURSOR_LATEST_DEDICATED_GROUP_NAME, { node: A, sinceMs: 5_000 })
    world.unavailable.add(C)

    await runtime.pollStablePoolPinNow()

    assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now, A)
    assert.deepEqual(world.calls, [`probeOnce:${C}`])
  })

  it('handles controller errors gracefully and resets only target group on notifyStablePoolUnfixed', async () => {
    world.activeSince.set(CURSOR_DEDICATED_GROUP_NAME, { node: A, sinceMs: 1_000 })
    world.activeSince.set(CURSOR_LATEST_DEDICATED_GROUP_NAME, { node: B, sinceMs: 2_000 })
    runtime.notifyStablePoolUnfixed('自动选择')
    assert.equal(world.activeSince.size, 2)

    runtime.notifyStablePoolUnfixed(CURSOR_DEDICATED_GROUP_NAME)
    assert.equal(world.activeSince.has(CURSOR_DEDICATED_GROUP_NAME), false)
    assert.equal(world.activeSince.has(CURSOR_LATEST_DEDICATED_GROUP_NAME), true)

    world.detailError = new Error('timeout')
    await runtime.pollStablePoolPinNow()
    assert.equal(world.failoverCalls.length, 0)
  })

  it('rebalances colliding groups to the highest-evidence idle seat instead of static all order', async () => {
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = B
    world.activeSince.set(CURSOR_DEDICATED_GROUP_NAME, { node: A, sinceMs: 5_000 })
    world.activeSince.set(CURSOR_LATEST_DEDICATED_GROUP_NAME, { node: A, sinceMs: 1_000 })
    // C sits ahead of D in all, but C had 2 losses in 72h (Bucket 3) whereas D is solid (Bucket 1).
    world.evidence.set(originalNodeNameOf(C) ?? C, {
      tier: 'unknown',
      failureRate: 0.00462,
      upperBound: 0.00848,
      attempts: 2165,
      evictions24h: 1,
      evictions72h: 2
    })
    world.evidence.set(originalNodeNameOf(D) ?? D, {
      tier: 'unknown',
      failureRate: 0.0008,
      upperBound: 0.00122,
      attempts: 26509,
      evictions24h: 0,
      evictions72h: 1
    })

    await runtime.pollStablePoolPinNow()

    assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now, A)
    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].now, D)
    assert.ok(!world.calls.includes(`probeOnce:${C}`))
    assert.ok(world.calls.includes(`probeOnce:${D}`))
  })

  it('losslessly evacuates groups off degraded seats on align and evidence refresh, warming cache on startup', async () => {
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = B
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = C
    world.degraded.add(A)

    await runtime.pollStablePoolPinNow()
    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].now, D)
    assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now, B)
    assert.equal(world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now, C)
    assert.match(world.logs.join('\n'), /rebalanced 日本 02 -> 新加坡 02 \(evacuate degraded node\)/)

    // 切后 65s 证据补刷回调唤醒：C 新晋劣化且无空闲健康席位时，兜底疏散到健康存活席位
    world.degraded.add(C)
    world.evidenceRefreshListener?.()
    await flush()
    assert.notEqual(world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now, C)
    assert.ok([B, D].includes(world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now))
  })

  it('losslessly evacuates an active seat immediately when its cached real-time probe quality degrades to poorForIncumbent', async () => {
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = B
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = D
    world.activeSince.set(CURSOR_DEDICATED_GROUP_NAME, { node: A, sinceMs: 1_000 })
    world.activeSince.set(CURSOR_LATEST_DEDICATED_GROUP_NAME, { node: B, sinceMs: 2_000 })
    world.activeSince.set(CURSOR_3_DEDICATED_GROUP_NAME, { node: D, sinceMs: 3_000 })
    world.probeQuality.set(
      '新加坡 02',
      evaluateProbeHistoryQuality([
        {
          alive: true,
          history: [
            { time: '2026-12-30T00:00:00Z', delay: 0 },
            { time: '2026-12-30T00:05:00Z', delay: 0 },
            { time: '2026-12-30T00:10:00Z', delay: 120 },
            { time: '2026-12-30T00:15:00Z', delay: 130 },
            { time: '2026-12-30T00:20:00Z', delay: 140 }
          ]
        }
      ])
    )

    await runtime.pollStablePoolPinNow()
    await flush()

    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].now, A)
    assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now, B)
    assert.equal(world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now, C)
    assert.match(world.logs.join('\n'), /rebalanced 新加坡 02 -> 新加坡 01 \(evacuate degraded node\)/)
  })

  it('covers initial-seat fallbacks, rebalance write failure, health switch listener, and start idempotency', async () => {
    // 1. All candidates degraded or quarantined -> falls back to unoccupied then first pool member
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = ''
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = B
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = C
    for (const n of ALL_NODES) {
      world.quarantined.add(n)
    }
    await runtime.pollStablePoolPinNow()
    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].now, A)
    world.quarantined.clear()

    // 1b. All healthy seats occupied -> picks healthy occupied seat over degraded free seat
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = ''
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = B
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = C
    world.degraded.add(A)
    world.degraded.add(D)
    await runtime.pollStablePoolPinNow()
    assert.ok([B, C].includes(world.groups[CURSOR_DEDICATED_GROUP_NAME].now))
    world.degraded.clear()

    // 1c. Concurrent pollStablePoolPinNow calls ignore overlapping groups safely
    const p1 = runtime.pollStablePoolPinNow()
    const p2 = runtime.pollStablePoolPinNow()
    await Promise.all([p1, p2])

    // 2. Rebalance when mihomoChangeProxy returns false or throws keeps previous pin cleanly
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now = A
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = B
    world.activeSince.set(CURSOR_DEDICATED_GROUP_NAME, { node: A, sinceMs: 1_000 })
    world.activeSince.set(CURSOR_LATEST_DEDICATED_GROUP_NAME, { node: A, sinceMs: 5_000 })
    world.changeResult = false
    await runtime.pollStablePoolPinNow()
    assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now, A)

    world.changeResult = true
    world.changeError = new Error('transient switch error')
    await runtime.pollStablePoolPinNow()
    assert.equal(world.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME].now, A)
    world.changeError = undefined

    // 3. Health switch listener updates roundSnapshots without throwing
    world.healthSwitchListener?.(CURSOR_LATEST_DEDICATED_GROUP_NAME, D)

    // 4. startCursorStablePoolPin is idempotent and skips interval tick during dark wake
    let wallMs = 1_700_000_000_000
    const guard = createSystemPowerGuard({
      nowWallMs: () => wallMs,
      nowMonoMs: () => 10_000,
      isOnline: () => true,
      getIdleTimeSec: () => 3600
    })
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: wallMs })
    setSystemPowerGuardForTests(guard)
    try {
      runtime.startCursorStablePoolPin()
      runtime.startCursorStablePoolPin()
      await flush()
      wallMs += 3600_000
      world.detailCalls = 0
      mock.timers.tick(runtime.PIN_ALIGN_INTERVAL_MS)
      await flush()
      assert.equal(world.detailCalls, 0)
    } finally {
      resetSystemPowerGuardForTests()
    }
  })
})
