import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as nextMacrotask } from 'node:timers/promises'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_DELAY_TEST_URL,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { POOL_HEALTH_CHECK, poolNodeNameOf } from './cursorStablePoolCore'
import {
  CURSOR_HEALTH_DIAL_BURST_THRESHOLD,
  CURSOR_HEALTH_DIAL_BURST_WINDOW_MS,
  CURSOR_HEALTH_JITTER_QUARANTINE_MS,
  CURSOR_HEALTH_QUARANTINE_MS,
  CURSOR_HEALTH_SETTLE_MS
} from './cursorStablePoolHealthCore'
import type { ClientDisconnectGuardDeps } from './cursorStablePoolHealthDisconnect'
import type * as HealthRuntime from './cursorStablePoolHealthRuntime'
import { ServiceAPIError } from '../service/serviceErrors'
import { resetSystemPowerGuardForTests, setSystemPowerGuardForTests } from './systemPowerGuard'
import { createSystemPowerGuard } from './systemPowerGuardCore'
import { LOCAL_NETWORK_GRACE_MS } from './tcpDialFailureCore'

const JP = poolNodeNameOf('日本 02')
const KR = poolNodeNameOf('韩国KR-HY2')
const SG_BAD = poolNodeNameOf('新加坡 I3')
const US = poolNodeNameOf('美国 02')

interface GroupDetail {
  type: string
  now: string
  all: string[]
}

const world = {
  cursorBidiOptimize: true,
  evidence: new Map<string, NodeEvidence>(),
  nodeLosses: {} as Record<string, CursorPoolNodeLossSummary>,
  cachedLastSwitchAtMs: new Map<string, number>(),
  refreshCalls: 0,
  groups: {} as Record<string, GroupDetail>,
  delays: new Map<string, number | Error>(),
  changeResult: true,
  changeError: undefined as Error | undefined,
  detailError: undefined as Error | undefined,
  subscribeCalls: 0,
  alertHandler: undefined as ((entry: { type: string; payload: string }) => void) | undefined,
  disconnectDeps: undefined as ClientDisconnectGuardDeps | undefined,
  disconnectClearedGroups: [] as string[],
  disconnectCorroborations: [] as Array<{ group: string; node: string; atMs: number; kind: string }>,
  disconnectResetCalls: 0,
  probed: [] as string[],
  switched: [] as Array<{ group: string; target: string; source?: string }>,
  logs: [] as string[],
  holdChange: undefined as { promise: Promise<void>; release: () => void } | undefined
}

function resetWorld(): void {
  world.cursorBidiOptimize = true
  world.evidence = new Map()
  world.nodeLosses = {}
  world.cachedLastSwitchAtMs = new Map()
  world.refreshCalls = 0
  world.groups = {
    [CURSOR_DEDICATED_GROUP_NAME]: { type: 'Selector', now: JP, all: [JP, KR, US, SG_BAD] },
    [CURSOR_LATEST_DEDICATED_GROUP_NAME]: { type: 'Selector', now: KR, all: [KR, US, SG_BAD, JP] },
    [CURSOR_3_DEDICATED_GROUP_NAME]: { type: 'Selector', now: US, all: [US, SG_BAD, JP, KR] }
  }
  world.delays = new Map([
    [JP, 45],
    [KR, 55],
    [US, 90],
    [SG_BAD, 60]
  ])
  world.changeResult = true
  world.changeError = undefined
  world.detailError = undefined
  world.probed = []
  world.switched = []
  world.logs = []
  world.disconnectClearedGroups = []
  world.disconnectCorroborations = []
  world.disconnectResetCalls = 0
  world.holdChange = undefined
}

function dialAlert(
  group: string,
  detail = 'i/o timeout',
  target = 'api2.cursor.sh:443'
): { type: string; payload: string } {
  return {
    type: 'warning',
    payload: `[TCP] dial ${group} (match ProcessPath/Cursor) 127.0.0.1:1234 --> ${target} error: ${detail}`
  }
}

async function flushAsync(): Promise<void> {
  await nextMacrotask()
  await nextMacrotask()
}

describe('cursorStablePoolHealthRuntime', () => {
  let runtime: typeof HealthRuntime

  before(() => {
    resetWorld()
    mock.module('../config', {
      exports: {
        getAppConfig: async () => ({ cursorBidiOptimize: world.cursorBidiOptimize })
      }
    })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string): Promise<void> => {
          world.logs.push(line)
        }
      }
    })
    mock.module('./cursorStablePoolHealthDisconnect', {
      exports: {
        startClientDisconnectGuard: (deps: ClientDisconnectGuardDeps): void => {
          world.disconnectDeps = deps
        },
        clearClientDisconnectGroup: (group: string): void => {
          world.disconnectClearedGroups.push(group)
        },
        ingestClientDisconnectCorroboration: (signal: {
          group: string
          node: string
          atMs: number
          kind: string
        }): void => {
          world.disconnectCorroborations.push(signal)
        },
        resetClientDisconnectGuard: (): void => {
          world.disconnectResetCalls += 1
        }
      }
    })
    mock.module('./cursorNodeEvidenceStore', {
      exports: {
        warmCursorNodeEvidenceCache: async (): Promise<void> => undefined,
        getCachedCursorNodeEvidence: (): ReadonlyMap<string, NodeEvidence> => world.evidence,
        getCachedCursorNodeLosses: (): Record<string, CursorPoolNodeLossSummary> =>
          world.nodeLosses,
        getCachedGroupLastSwitchAtMs: (group: string, activeOriginalName: string): number =>
          world.cachedLastSwitchAtMs.get(`${group}::${activeOriginalName}`) ?? 0,
        refreshCursorNodeEvidence: async (): Promise<ReadonlyMap<string, NodeEvidence>> => {
          world.refreshCalls += 1
          return world.evidence
        },
        listCursorClientLogs: async () => [],
        readLogFileTailInit: async () => undefined,
        scanLogFile: async (_source: unknown, known: unknown) => ({ position: known, events: [] })
      }
    })
    mock.module('./mihomoApi', {
      exports: {
        subscribeMihomoAlerts: (
          handler: (entry: { type: string; payload: string }) => void
        ): void => {
          world.subscribeCalls += 1
          world.alertHandler = handler
        },
        mihomoGroupDetail: async (group: string): Promise<GroupDetail> => {
          if (world.detailError) {
            throw world.detailError
          }
          const detail = world.groups[group]
          return { ...detail, all: [...detail.all] }
        },
        mihomoProxyDelay: async (
          name: string,
          url?: string,
          options?: { timeoutMs?: number }
        ): Promise<{ delay: number }> => {
          assert.equal(url, CURSOR_DELAY_TEST_URL)
          assert.equal(options?.timeoutMs, POOL_HEALTH_CHECK.timeout)
          world.probed.push(name)
          const value = world.delays.get(name)
          if (value instanceof Error) {
            throw value
          }
          return { delay: value ?? 0 }
        },
        mihomoChangeProxy: async (
          group: string,
          target: string,
          options?: { source?: string }
        ): Promise<boolean> => {
          if (world.holdChange) {
            await world.holdChange.promise
          }
          if (world.changeError) {
            throw world.changeError
          }
          if (!world.changeResult) {
            return false
          }
          world.switched.push({ group, target, source: options?.source })
          world.groups[group].now = target
          return true
        }
      }
    })

    delete require.cache[require.resolve('./cursorStablePoolHealthRuntime')]
    runtime = require('./cursorStablePoolHealthRuntime') as typeof HealthRuntime
    runtime.startCursorStablePoolHealthGuard()
    runtime.startCursorStablePoolHealthGuard()
  })

  beforeEach(() => {
    resetWorld()
    runtime.resetCursorHealthTracker()
    runtime.cancelPostFailoverEvidenceRefresh()
  })

  afterEach(() => {
    runtime.cancelPostFailoverEvidenceRefresh()
    mock.timers.reset()
  })

  it('registers the mihomo alert subscription idempotently and exposes uptime, quarantine, and status snapshots', () => {
    assert.equal(world.subscribeCalls, 1)
    const now = Date.now()
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, ''), 0)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, JP), 0)

    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, now - 120_000)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, now - 60_000)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, JP), now - 120_000)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, KR), 0)

    world.evidence.set('日本 02', {
      tier: 'proven',
      failureRate: 0.001,
      upperBound: 0.0015,
      attempts: 1000,
      evictions24h: 0,
      clientDisconnects24h: 1
    })
    world.nodeLosses = {
      '韩国KR-HY2': {
        tier: 'bad',
        solid: false,
        degraded: true,
        count24h: 2,
        count72h: 3,
        recentLosses: [{ atMs: now - 30_000, kind: 'eviction' }]
      }
    }
    const status = runtime.getCursorPoolStatus(now)
    assert.deepEqual(status.groups[CURSOR_DEDICATED_GROUP_NAME], {
      activeNode: JP,
      originalName: '日本 02',
      sinceMs: now - 120_000,
      attempts: 1000,
      failures: 1,
      failureRate: 0.001,
      tier: 'proven',
      evictions24h: 0,
      clientDisconnects24h: 1
    })
    assert.deepEqual(status.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME], {
      activeNode: KR,
      originalName: '韩国KR-HY2',
      sinceMs: now - 60_000
    })
    assert.deepEqual(status.groups[CURSOR_3_DEDICATED_GROUP_NAME], {
      activeNode: '',
      originalName: '',
      sinceMs: 0
    })
    assert.deepEqual(status.nodes, world.nodeLosses)

    runtime.resetCursorHealthTracker(CURSOR_LATEST_DEDICATED_GROUP_NAME)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR), 0)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, JP), now - 120_000)

    const qNode = poolNodeNameOf('临时测试节点')
    assert.equal(runtime.isCursorNodeQuarantined(qNode, now), false)
    runtime.quarantineCursorNode(CURSOR_DEDICATED_GROUP_NAME, qNode, now)
    assert.equal(runtime.isCursorNodeQuarantined(qNode, now + 60_000), true)
    assert.equal(
      runtime.isCursorNodeQuarantined(qNode, now + CURSOR_HEALTH_QUARANTINE_MS + 1),
      false
    )

    assert.equal(runtime.isCursorNodeEvidenceDegraded('非池节点', now), false)
    assert.equal(runtime.isCursorNodeEvidenceDegraded(JP, now), false)
    world.evidence.set('新加坡 I3', {
      tier: 'bad',
      failureRate: 0.02,
      upperBound: 0.03,
      attempts: 500
    })
    assert.equal(runtime.isCursorNodeEvidenceDegraded(SG_BAD, now), true)
    assert.equal(runtime.getCursorEvidenceMap(now).get('日本 02')?.tier, 'proven')
  })

  it('absorbs transient 2-3s dial bursts when fast reprobe passes, and switches only when 2-round reprobe confirms dead', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 })
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, settledAt)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, settledAt)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, settledAt)

    // 1. 瞬抖突发 4 条：第 2 条触发快速复测，JP 仍存活 → 原地不动、0 切换、0 隔离
    world.delays.set(JP, 45)
    for (let i = 0; i < 4; i += 1) {
      world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    }
    await flushAsync()
    assert.deepEqual(world.probed, [JP])
    assert.equal(world.switched.length, 0)
    assert.equal(runtime.isCursorNodeQuarantined(JP), false)

    // 2. 下一个 15s 窗内 JP 真挂透（两轮复测双挂），跳过 bad 席位直接切到健康替补
    mock.timers.tick(CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000)
    world.probed = []
    world.delays.set(JP, new Error('timeout'))
    world.evidence.set('新加坡 I3', {
      tier: 'bad',
      failureRate: 0.02,
      upperBound: 0.03,
      attempts: 500
    })
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    await flushAsync()
    // 隔 3 秒补测第 2 次仍失败 → 触发 dial-burst 切换（如实记录触发源，绝不写 confirmed dead）
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    await flushAsync()

    assert.deepEqual(world.probed, [JP, JP, KR])
    assert.deepEqual(world.switched, [
      { group: CURSOR_DEDICATED_GROUP_NAME, target: KR, source: 'stable-pool-pin' }
    ])
    assert.equal(runtime.isCursorNodeQuarantined(JP), true)
    assert.match(
      world.logs.join('\n'),
      /\[🎯 Cursor 主专用\] dial-burst switch 日本 02 -> 韩国KR-HY2 \(dial-burst, count=2\)/
    )
    assert.equal(world.logs.join('\n').includes('confirmed dead'), false)
  })

  it('stays put without switching or quarantining when all replacements fail (local Wi-Fi outage)', async () => {
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, settledAt)
    for (const node of [JP, KR, US, SG_BAD]) {
      world.delays.set(node, new Error('timeout'))
    }
    const switched = await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
      kind: 'dial-burst',
      count: 2
    })
    assert.equal(switched, false)
    assert.equal(world.switched.length, 0)
    assert.equal(runtime.isCursorNodeQuarantined(JP), false)
    assert.equal(world.logs.length, 0)
  })

  it('switches on 3 distinct dial-failure burst windows within 120s while skipping degraded free seats', async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    const badSeat = poolNodeNameOf('新加坡 I3')
    const failingSeat = poolNodeNameOf('美国 02')
    const healthyA = poolNodeNameOf('日本 02')
    const healthyB = poolNodeNameOf('韩国KR-HY2')
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME] = {
      type: 'Selector',
      now: failingSeat,
      all: [failingSeat, badSeat, healthyA, healthyB]
    }
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, healthyA, settledAt)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, healthyB, settledAt)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, failingSeat, settledAt)

    world.evidence.set('新加坡 I3', {
      tier: 'bad',
      failureRate: 0.004,
      upperBound: 0.012,
      attempts: 1500,
      evictions24h: 1,
      clientDisconnects24h: 1
    })
    world.delays.set(healthyA, new Error('timeout'))
    world.delays.set(healthyB, 52)
    world.delays.set(badSeat, 40)

    world.alertHandler?.(dialAlert(CURSOR_3_DEDICATED_GROUP_NAME, 'network is unreachable'))
    world.alertHandler?.(dialAlert('自动选择'))
    assert.equal(world.switched.length, 0)
    // Wait past the 30s LOCAL_NETWORK_GRACE_MS opened by global IPv4 'network is unreachable'
    mock.timers.tick(LOCAL_NETWORK_GRACE_MS + 1)

    const notified: Array<{ group: string; toNode: string }> = []
    runtime.registerCursorHealthSwitchListener((group, toNode) => {
      notified.push({ group, toNode })
    })
    try {
      for (let i = 0; i < CURSOR_HEALTH_DIAL_BURST_THRESHOLD; i += 1) {
        if (i > 0) {
          mock.timers.tick(CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000)
        }
        // Each burst has 2 failures -> 3 bursts × 2 = 6 total failures
        world.alertHandler?.(dialAlert(CURSOR_3_DEDICATED_GROUP_NAME))
        world.alertHandler?.(dialAlert(CURSOR_3_DEDICATED_GROUP_NAME))
      }
      await flushAsync()
    } finally {
      runtime.registerCursorHealthSwitchListener(undefined)
    }

    assert.equal(world.probed.includes(healthyA), true)
    assert.equal(world.probed.includes(healthyB), true)
    assert.deepEqual(world.switched, [
      {
        group: CURSOR_3_DEDICATED_GROUP_NAME,
        target: healthyB,
        source: 'stable-pool-pin'
      }
    ])
    assert.deepEqual(notified, [{ group: CURSOR_3_DEDICATED_GROUP_NAME, toNode: healthyB }])
    assert.equal(runtime.isCursorNodeQuarantined(failingSeat), true)
    assert.match(
      world.logs.join('\n'),
      /\[🎯 Cursor 3 专用\] degraded switch 美国 02 -> 韩国KR-HY2 \(dial-failures, count=6\)/
    )
  })

  it('guards against disabled setting, already-switched group, concurrent triggers, and logs unexpected switch errors', async () => {
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    const seat1 = poolNodeNameOf('节点 01')
    const seat2 = poolNodeNameOf('节点 02')
    const seat3 = poolNodeNameOf('节点 03')
    world.groups[CURSOR_DEDICATED_GROUP_NAME] = {
      type: 'Selector',
      now: seat1,
      all: [seat1, seat2, seat3]
    }
    world.delays.set(seat2, 50)
    world.delays.set(seat3, 60)

    // 1. cursorBidiOptimize === false
    world.cursorBidiOptimize = false
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    assert.equal(
      await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, seat1, {
        kind: 'dial-failures',
        count: 3
      }),
      false
    )
    assert.equal(world.switched.length, 0)

    // 2. detail.now 已切走时仅同步 observeActive
    world.cursorBidiOptimize = true
    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = seat2
    assert.equal(
      await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, seat1, {
        kind: 'dial-failures',
        count: 3
      }),
      false
    )
    assert.equal(world.switched.length, 0)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, seat2) > 0, true)

    // 3. 并发防重入
    runtime.resetCursorHealthTracker()
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = seat1
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    let releaseHold = (): void => undefined
    const holdPromise = new Promise<void>((resolve) => {
      releaseHold = resolve
    })
    world.holdChange = { promise: holdPromise, release: releaseHold }
    const p1 = runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, seat1, {
      kind: 'dial-failures',
      count: 3
    })
    const p2 = runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, seat1, {
      kind: 'dial-burst',
      count: 2
    })
    await nextMacrotask()
    releaseHold()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1, true)
    assert.equal(r2, false)
    assert.equal(world.switched.length, 1)
    world.holdChange = undefined

    // 4. 连接错静默、500 错误记一行日志
    runtime.resetCursorHealthTracker()
    world.logs = []
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = seat1
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    world.detailError = new Error('connect ECONNREFUSED /tmp/sparkle.sock')
    await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, seat1, {
      kind: 'dial-failures',
      count: 3
    })
    assert.equal(world.logs.length, 0)

    runtime.resetCursorHealthTracker()
    world.detailError = undefined
    world.changeError = new ServiceAPIError('proxy switch rejected', { status: 500 })
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, seat1, {
      kind: 'dial-failures',
      count: 3
    })
    assert.match(world.logs.join('\n'), /degraded switch 节点 01 failed:/)
  })

  it('classifies slot timeout and controller/auth errors as unavailable so healthy seats never falsely failover or quarantine', async () => {
    const slotError = new Error('mihomo delay probe slot wait timeout')
    const connError = new Error('connect ECONNREFUSED /tmp/sparkle.sock')
    const authError = new ServiceAPIError('unauthorized', { status: 401 })
    const nodeTimeout = new ServiceAPIError('proxy timeout', { status: 504 })

    world.delays.set(JP, slotError)
    assert.equal(await runtime.probePoolNodeOnce(JP), 'unavailable')
    // Round 1 unavailable returns immediately without waiting for round 2.
    world.probed = []
    assert.equal(await runtime.probePoolNodeTwoRounds(JP), 'unavailable')
    assert.deepEqual(world.probed, [JP])

    world.delays.set(JP, connError)
    assert.equal(await runtime.probePoolNodeOnce(JP), 'unavailable')
    world.delays.set(JP, authError)
    assert.equal(await runtime.probePoolNodeOnce(JP), 'unavailable')
    world.delays.set(JP, nodeTimeout)
    assert.equal(await runtime.probePoolNodeOnce(JP), 'failed')

    // Fast-path dial burst: if reprobe hits slot timeout, must stay put without failover or quarantine.
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 })
    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, Date.now())
    mock.timers.tick(CURSOR_HEALTH_SETTLE_MS + 1_000)
    world.delays.set(JP, slotError)
    world.switched = []
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    await flushAsync()
    assert.equal(world.switched.length, 0)
    assert.equal(runtime.isCursorNodeQuarantined(JP, Date.now()), false)

    // Candidate probe hitting unavailable inside failoverCursorGroup stops scanning immediately without quarantining failedNode.
    world.probed = []
    world.delays.set(KR, slotError)
    world.delays.set(US, 40)
    const switched = await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
      kind: 'dial-burst',
      count: 2
    })
    assert.equal(switched, false)
    assert.deepEqual(world.probed, [KR])
    assert.equal(runtime.isCursorNodeQuarantined(JP, Date.now()), false)
  })

  it('aborts probePoolNodeTwoRounds, failoverCursorGroup, and alert stream during dark-wake settling', async () => {
    let wallMs = 1_700_000_000_000
    const monoMs = 10_000
    const guard = createSystemPowerGuard({
      nowWallMs: () => wallMs,
      nowMonoMs: () => monoMs,
      isOnline: () => true,
      getIdleTimeSec: () => 3600
    })
    setSystemPowerGuardForTests(guard)
    try {
      // 模拟 macOS 暗唤醒（无 resume，纯墙钟跳变 1 小时）
      wallMs += 3600_000
      assert.equal(guard.isReady(), false)

      world.probed = []
      world.switched = []
      world.delays.set(JP, new ServiceAPIError('timeout', { status: 504 }))
      world.delays.set(KR, 50)

      assert.equal(await runtime.probePoolNodeOnce(JP), 'unavailable')
      assert.equal(await runtime.probePoolNodeTwoRounds(JP), 'unavailable')
      assert.equal(
        await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
          kind: 'dial-burst',
          count: 2
        }),
        false
      )
      assert.deepEqual(world.probed, [])
      assert.deepEqual(world.switched, [])
      assert.equal(runtime.isCursorNodeQuarantined(JP, Date.now()), false)

      // 暗唤醒期间内核残留 socket 拨号失败告警直接忽略，不触发快路径切换
      runtime.resetCursorHealthTracker()
      runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, Date.now())
      world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
      world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
      await flushAsync()
      assert.deepEqual(world.switched, [])
    } finally {
      resetSystemPowerGuardForTests()
    }
  })

  it('refreshes evidence ledger 65s after failover and schedules a follow-up refresh when another failover happens mid-window', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 })
    world.groups[CURSOR_DEDICATED_GROUP_NAME] = {
      type: 'Selector',
      now: JP,
      all: [JP, SG_BAD, KR, US]
    }
    // SG_BAD is not degraded yet, only worse evidence (2 losses in 72h, Bucket 3) than solid KR -> failover must pick KR directly.
    world.evidence.set('新加坡 I3', {
      tier: 'unknown',
      failureRate: 0.00462,
      upperBound: 0.00848,
      attempts: 2165,
      evictions24h: 1,
      evictions72h: 2
    })
    world.evidence.set('韩国KR-HY2', {
      tier: 'unknown',
      failureRate: 0.0008,
      upperBound: 0.00122,
      attempts: 26509,
      evictions24h: 0,
      evictions72h: 1
    })
    let refreshListenerCalls = 0
    runtime.registerCursorEvidenceRefreshListener(() => {
      refreshListenerCalls += 1
    })
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, Date.now() - 120_000)

    assert.equal(
      await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
        kind: 'dial-burst',
        count: 2
      }),
      true
    )
    assert.equal(world.groups[CURSOR_DEDICATED_GROUP_NAME].now, KR)
    assert.equal(world.refreshCalls, 0)

    // Second failover 40s later sets dirty flag instead of dropping its 60s corroboration window.
    mock.timers.tick(40_000)
    assert.equal(
      await runtime.failoverCursorGroup(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, {
        kind: 'dial-burst',
        count: 2
      }),
      true
    )
    assert.equal(world.refreshCalls, 0)

    // At t=65s: first refresh executes, invokes registered refresh listener, then schedules one follow-up refresh 65s later.
    mock.timers.tick(runtime.EVICTION_REFRESH_DELAY_MS - 40_000)
    await flushAsync()
    assert.equal(world.refreshCalls, 1)
    assert.equal(refreshListenerCalls, 1)
    runtime.registerCursorEvidenceRefreshListener(undefined)

    mock.timers.tick(runtime.EVICTION_REFRESH_DELAY_MS - 1_000)
    await flushAsync()
    assert.equal(world.refreshCalls, 1)

    mock.timers.tick(1_000)
    await flushAsync()
    assert.equal(world.refreshCalls, 2)
  })

  it('suppresses failover, keeps continuous uptime, and skips quarantine when cross-group jitter recovers after 3s recheck', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_100_000_000 })
    const startMs = Date.now() - CURSOR_HEALTH_SETTLE_MS - 10_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, startMs)

    // Two distinct external proxy groups hit real timeouts (reproducing 18:26 / 23:29 wave).
    world.alertHandler?.(dialAlert('gemini专用', 'context deadline exceeded'))
    world.alertHandler?.(dialAlert('🔍 Google', 'i/o timeout'))

    // Candidate US is unoccupied (KR is held by Latest); JP initially failed but recovers by the 3s recheck.
    world.delays.set(JP, 48)
    world.delays.set(US, 52)
    world.probed = []
    world.switched = []
    world.logs = []

    const failoverPromise = runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
      kind: 'dial-burst',
      count: 2
    })
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    const switched = await failoverPromise

    assert.equal(switched, false)
    assert.deepEqual(world.probed, [US, JP])
    assert.equal(world.switched.length, 0)
    assert.equal(runtime.isCursorNodeQuarantined(JP, Date.now()), false)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, JP), startMs)
    assert.match(
      world.logs.join('\n'),
      /\[🎯 Cursor 主专用\] failover suppressed on 日本 02 \(cross-group jitter, recovered on recheck\)/
    )
  })

  it('still fails over (zero deadlock) when a node remains dead on 3s recheck during cross-group jitter, and avoids bypassing probe on degraded bursts', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_200_000_000 })
    const startMs = Date.now() - CURSOR_HEALTH_SETTLE_MS - 10_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, startMs)

    // 1. Two distinct external groups time out -> 3rd dial burst on JP must probe rather than blindly switch.
    world.delays.set(JP, 45)
    world.probed = []
    world.switched = []
    for (let i = 0; i < CURSOR_HEALTH_DIAL_BURST_THRESHOLD; i += 1) {
      if (i > 0) {
        mock.timers.tick(CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000)
      }
      // Keep external jitter active within the 30s window through the 3rd burst (t=32s).
      world.alertHandler?.(dialAlert('📲 电报信息', 'i/o timeout'))
      world.alertHandler?.(dialAlert('🐟 漏网之鱼', 'context deadline exceeded'))
      world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
      world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    }
    await flushAsync()
    assert.equal(world.probed.includes(JP), true)
    assert.equal(world.switched.length, 0)
    assert.equal(runtime.isCursorNodeQuarantined(JP, Date.now()), false)

    // 2. Refresh external jitter window; JP genuinely stays dead on 3s recheck while unoccupied US is alive -> must switch!
    world.alertHandler?.(dialAlert('📲 电报信息', 'i/o timeout'))
    world.alertHandler?.(dialAlert('🐟 漏网之鱼', 'context deadline exceeded'))
    world.delays.set(JP, new Error('timeout'))
    world.delays.set(US, 50)
    world.probed = []
    world.switched = []
    const promise = runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
      kind: 'dial-burst',
      count: 2
    })
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    const switched = await promise

    assert.equal(switched, true)
    assert.deepEqual(world.probed, [US, JP])
    assert.deepEqual(world.switched, [
      { group: CURSOR_DEDICATED_GROUP_NAME, target: US, source: 'stable-pool-pin' }
    ])
    // Short 3-minute quarantine, independent non-confirmed-dead log, and no 65s ledger refresh.
    assert.equal(runtime.isCursorNodeQuarantined(JP, Date.now()), true)
    assert.equal(
      runtime.isCursorNodeQuarantined(JP, Date.now() + CURSOR_HEALTH_JITTER_QUARANTINE_MS - 1),
      true
    )
    assert.equal(
      runtime.isCursorNodeQuarantined(JP, Date.now() + CURSOR_HEALTH_JITTER_QUARANTINE_MS),
      false
    )
    assert.match(
      world.logs.join('\n'),
      /\[🎯 Cursor 主专用\] switched 日本 02 -> 美国 02 \(cross-group jitter; short quarantine\)/
    )
    assert.equal(world.logs.join('\n').includes('confirmed dead'), false)
    assert.equal(world.refreshCalls, 0)
  })

  it('activates cross-group jitter when two distinct physical nodes fail 2-round probes concurrently (reproducing 00:02Z / 05:09Z)', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_300_000_000 })
    const startMs = Date.now() - CURSOR_HEALTH_SETTLE_MS - 10_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, startMs)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, startMs)

    world.delays.set(JP, new Error('timeout'))
    world.delays.set(KR, new Error('timeout'))
    const p1 = runtime.probePoolNodeTwoRounds(JP)
    const p2 = runtime.probePoolNodeTwoRounds(KR)
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    assert.deepEqual(await Promise.all([p1, p2]), ['failed', 'failed'])

    // Now the jitter ends: unoccupied candidate SG_BAD is alive (KR held by Latest, US by Cursor 3) and JP recovers on the 3s recheck -> suppressed!
    world.delays.set(JP, 40)
    world.delays.set(SG_BAD, 55)
    world.probed = []
    world.switched = []
    const fp = runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
      kind: 'dial-burst',
      count: 2
    })
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    assert.equal(await fp, false)
    assert.deepEqual(world.probed, [SG_BAD, JP])
    assert.equal(world.switched.length, 0)
    assert.equal(runtime.isCursorNodeQuarantined(JP, Date.now()), false)
  })

  it('ignores non-Cursor hosts and opens 30s grace only on global IPv4 local-network-down (not IPv6/LAN)', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_400_000_000 })
    const startMs = Date.now() - CURSOR_HEALTH_SETTLE_MS - 10_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    world.delays.set(JP, 45)
    world.delays.set(KR, 50)

    // 1. Third-party extension hosts and hostless fallback alerts must never trigger failover or probes
    for (let i = 0; i < 4; i += 1) {
      world.alertHandler?.(
        dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'api.github.com:443')
      )
      world.alertHandler?.({
        type: 'warning',
        payload: `[TCP] dial ${CURSOR_DEDICATED_GROUP_NAME} (match ProcessPath/Cursor) error: i/o timeout`
      })
    }
    await flushAsync()
    assert.deepEqual(world.probed, [])
    assert.deepEqual(world.switched, [])

    // 2. IPv6/LAN no route to host skips the line WITHOUT opening the 30s grace window
    world.alertHandler?.(
      dialAlert(
        '🎯 全球直连',
        'dial tcp6 [2001:db8::1]:443: connect: no route to host',
        '[2001:db8::1]:443'
      )
    )
    world.alertHandler?.(
      dialAlert('DIRECT', 'dial tcp 192.168.1.50:22: connect: no route to host', '192.168.1.50:22')
    )
    world.alertHandler?.(
      dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'api3.cursor.sh:443')
    )
    world.alertHandler?.(
      dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'agentn.global.api5lat.cursor.sh:443')
    )
    await flushAsync()
    assert.deepEqual(world.probed, [JP])

    // 3. Global IPv4 local-network-down opens 30s LOCAL_NETWORK_GRACE_MS (residual timeouts ignored)
    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    world.probed = []
    world.alertHandler?.({
      type: 'warning',
      payload:
        '[TCP] dial 🎯 全球直连 (match DomainSuffix/qq.com) 192.168.1.5:1234(WeChat) --> 111.30.144.1:443 error: dial tcp 111.30.144.1:443: connect: network is unreachable'
    })
    world.alertHandler?.(
      dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'api2.cursor.sh:443')
    )
    world.alertHandler?.(
      dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'api2.cursor.sh:443')
    )
    await flushAsync()
    assert.deepEqual(world.probed, [])

    // 4. After 30s grace expires, real Cursor dial burst triggers normally
    mock.timers.tick(LOCAL_NETWORK_GRACE_MS + 1)
    world.alertHandler?.(
      dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'api2.cursor.sh:443')
    )
    world.alertHandler?.(
      dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'api2.cursor.sh:443')
    )
    await flushAsync()
    assert.deepEqual(world.probed, [JP])

    // 5. Clock rollback clears grace window immediately instead of freezing failover
    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs - 60_000)
    world.probed = []
    world.alertHandler?.({
      type: 'warning',
      payload:
        '[TCP] dial 🎯 全球直连 192.168.1.5:1234 --> 111.30.144.1:443 error: connect: network is down'
    })
    mock.timers.setTime(Date.now() - 10_000)
    world.alertHandler?.(
      dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'api2.cursor.sh:443')
    )
    world.alertHandler?.(
      dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'i/o timeout', 'api2.cursor.sh:443')
    )
    await flushAsync()
    assert.deepEqual(world.probed, [JP])
  })

  it('preserves degraded dial-failures trigger when jitter ends during 3s reprobe', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_500_000_000 })
    const startMs = Date.now() - CURSOR_HEALTH_SETTLE_MS - 10_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, startMs)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, startMs)

    world.delays.set(JP, 45)
    world.delays.set(SG_BAD, 55)
    // First 2 bursts pass fast reprobe cleanly
    for (let i = 0; i < 2; i += 1) {
      if (i > 0) {
        mock.timers.tick(CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000)
      }
      world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
      world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
      await flushAsync()
    }

    // 3rd burst arrives during external jitter (30s window); push clock 28s after external alert so jitter expires during the 3s reprobe
    mock.timers.tick(CURSOR_HEALTH_DIAL_BURST_WINDOW_MS + 1_000)
    world.alertHandler?.(dialAlert('📲 电报信息', 'i/o timeout'))
    world.alertHandler?.(dialAlert('🐟 漏网之鱼', 'context deadline exceeded'))
    mock.timers.tick(28_000)
    world.delays.set(JP, new Error('timeout'))
    world.logs = []
    world.switched = []
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    await flushAsync()

    assert.equal(world.switched.length, 1)
    assert.match(
      world.logs.join('\n'),
      /\[🎯 Cursor 主专用\] degraded switch 日本 02 -> 新加坡 I3 \(dial-failures, count=6\)/
    )
    assert.equal(world.logs.join('\n').includes('dial-burst'), false)
  })

  it('covers remaining probe, burst-guard, and failover exit branches', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_600_000_000 })
    const startMs = Date.now() - CURSOR_HEALTH_SETTLE_MS - 10_000

    // 1. delay: 0 maps to 'failed'; shouldContinue false aborts before round 1, between rounds, and after round 2
    world.delays.set(JP, 0)
    assert.equal(await runtime.probePoolNodeOnce(JP), 'failed')
    assert.equal(await runtime.probePoolNodeTwoRounds(JP, () => false), 'unavailable')
    let calls = 0
    assert.equal(
      await runtime.probePoolNodeTwoRounds(JP, () => {
        calls += 1
        return calls <= 1
      }),
      'unavailable'
    )
    calls = 0
    const pMid = runtime.probePoolNodeTwoRounds(JP, () => {
      calls += 1
      return calls <= 2
    })
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    assert.equal(await pMid, 'unavailable')

    // 2. Non-pool manual node and cursorBidiOptimize === false skip verifyAndFailoverOnBurst cleanly
    runtime.resetCursorHealthTracker()
    world.probed = []
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, 'manual-node', startMs)
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    await flushAsync()
    assert.deepEqual(world.probed, [])

    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    world.cursorBidiOptimize = false
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    await flushAsync()
    assert.deepEqual(world.probed, [])
    world.cursorBidiOptimize = true

    // 3. Local IPv4 outage during the 3s dial-burst reprobe aborts before switching
    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    world.delays.set(JP, new Error('timeout'))
    world.switched = []
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME))
    await flushAsync()
    world.alertHandler?.({
      type: 'warning',
      payload:
        '[TCP] dial 🎯 全球直连 192.168.1.5:1234 --> 111.30.144.1:443 error: connect: network is unreachable'
    })
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    await flushAsync()
    assert.equal(world.switched.length, 0)

    // 4. mihomoChangeProxy returning false and jitter latestDetail.now drift return false without quarantining
    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    world.delays.set(KR, 50)
    world.changeResult = false
    assert.equal(
      await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
        kind: 'dial-burst',
        count: 2
      }),
      false
    )
    assert.equal(runtime.isCursorNodeQuarantined(JP, Date.now()), false)
    world.changeResult = true

    world.alertHandler?.(dialAlert('📲 电报信息', 'i/o timeout'))
    world.alertHandler?.(dialAlert('🐟 漏网之鱼', 'context deadline exceeded'))
    world.delays.set(JP, new Error('timeout'))
    world.delays.set(KR, 50)
    const pDrift = runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
      kind: 'dial-burst',
      count: 2
    })
    await flushAsync()
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = KR
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    assert.equal(await pDrift, false)
  })

  it('skips 3s jitter probe recheck on client-disconnects, enforces 15m quarantine and alive replacement, and logs degraded switch', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_700_000_000 })
    const startMs = Date.now() - CURSOR_HEALTH_SETTLE_MS - 10_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, startMs)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, startMs)

    // 即使跨组抖动激活且原节点延迟探活仍为绿灯（静默黑洞典型特征），client-disconnects 仍跳过 3s 复测直接切到 alive 替补
    world.alertHandler?.(dialAlert('📲 电报信息', 'i/o timeout'))
    world.alertHandler?.(dialAlert('🐟 漏网之鱼', 'context deadline exceeded'))
    world.delays.set(JP, 40)
    world.delays.set(US, 55)
    world.probed = []
    world.switched = []
    world.logs = []

    const switched = await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
      kind: 'client-disconnects',
      count: 10
    })
    assert.equal(switched, true)
    assert.deepEqual(world.probed, [US])
    assert.deepEqual(world.switched, [
      { group: CURSOR_DEDICATED_GROUP_NAME, target: US, source: 'stable-pool-pin' }
    ])
    assert.equal(
      runtime.isCursorNodeQuarantined(JP, Date.now() + CURSOR_HEALTH_JITTER_QUARANTINE_MS + 1_000),
      true
    )
    assert.equal(
      runtime.isCursorNodeQuarantined(JP, Date.now() + CURSOR_HEALTH_QUARANTINE_MS - 1),
      true
    )
    assert.match(
      world.logs.join('\n'),
      /\[🎯 Cursor 主专用\] degraded switch 日本 02 -> 美国 02 \(client-disconnects, count=10\)/
    )

    // 全部替补探活失败（本机断网 / ISP 全挂）→ 原地保底不切换、不隔离（用尚未被隔离的 US 验证隔离未被误写）
    runtime.resetCursorHealthTracker()
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = US
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, US, startMs)
    for (const node of [JP, KR, US, SG_BAD]) {
      world.delays.set(node, new Error('timeout'))
    }
    world.switched = []
    assert.equal(
      await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, US, {
        kind: 'client-disconnects',
        count: 6
      }),
      false
    )
    assert.deepEqual(world.switched, [])
    assert.equal(runtime.isCursorNodeQuarantined(US, Date.now()), false)
  })

  it('exposes getCursorActiveSwitchedAtMs with in-process priority and zero-IO ledger fallback across cold GUI restarts', () => {
    const t0 = 1_700_800_000_000
    assert.equal(runtime.getCursorActiveSwitchedAtMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, ''), 0)
    assert.equal(runtime.getCursorActiveSwitchedAtMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR), 0)

    // 1) 冷启动首次观测：switchedAtMs 为 0，无历史切叶时返回 0（不误伤 GUI 重启前的合法老连接）
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, t0)
    assert.equal(runtime.getCursorActiveSwitchedAtMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR), 0)
    assert.equal(runtime.getCursorActiveSwitchedAtMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, JP), 0)

    // 2) 冷启动但离线台账 routeHistory 记有跨重启切叶基线：零 I/O 回退返回缓存切叶时刻
    world.cachedLastSwitchAtMs.set(
      `${CURSOR_LATEST_DEDICATED_GROUP_NAME}::韩国KR-HY2`,
      t0 - 300_000
    )
    assert.equal(
      runtime.getCursorActiveSwitchedAtMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR),
      t0 - 300_000
    )

    // 3) 进程内真正换节点：优先返回进程内 switchedAtMs 而非旧缓存
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, JP, t0 + 60_000)
    assert.equal(
      runtime.getCursorActiveSwitchedAtMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, JP),
      t0 + 60_000
    )
    assert.equal(runtime.getCursorActiveSwitchedAtMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR), 0)
  })

  it('wires startClientDisconnectGuard callbacks with active node, switchedAtMs, power/local-network guards, and failover', async () => {
    const deps = world.disconnectDeps
    assert.ok(deps, 'startClientDisconnectGuard must be wired on guard startup')

    const now = Date.now()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, now - 120_000)
    assert.equal(deps.getActiveNode(CURSOR_DEDICATED_GROUP_NAME), JP)
    assert.equal(deps.getActiveNode(CURSOR_3_DEDICATED_GROUP_NAME), '')
    assert.equal(deps.getActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, JP), now - 120_000)
    assert.equal(deps.getActiveSwitchedAtMs?.(CURSOR_DEDICATED_GROUP_NAME, JP), 0)

    const wave = {
      group: CURSOR_DEDICATED_GROUP_NAME,
      node: JP,
      count: 3,
      atMs: now
    }
    // 1) 节点已失配时直接拒绝，不误切
    assert.equal(await deps.onWave({ ...wave, node: KR }), false)

    // 2) 本机 IPv4 断网宽限期内拒绝
    world.alertHandler?.(dialAlert(CURSOR_DEDICATED_GROUP_NAME, 'network is unreachable'))
    assert.equal(deps.isInLocalNetworkGrace(Date.now()), true)
    assert.equal(await deps.onWave(wave), false)

    // 3) 暗唤醒未就绪时拒绝
    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, now - 120_000)
    const powerGuard = createSystemPowerGuard({
      nowWallMs: () => now,
      nowMonoMs: () => 10_000,
      isOnline: () => true,
      getIdleTimeSec: () => 3600
    })
    powerGuard.onSuspend()
    powerGuard.onResume()
    setSystemPowerGuardForTests(powerGuard)
    try {
      assert.equal(await deps.onWave(wave), false)
    } finally {
      resetSystemPowerGuardForTests()
    }

    // 4) 正常就绪态下通过 failoverCursorGroup 无重载切走
    world.delays.set(KR, 55)
    world.switched = []
    assert.equal(await deps.onWave(wave), true)
    assert.equal(world.switched.length, 1)
    assert.equal(world.switched[0]?.group, CURSOR_DEDICATED_GROUP_NAME)
  })

  it('switches Latest when mihomo reports a real multi-line context deadline exceeded error', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_400_000_000 })
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, settledAt)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, settledAt)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, settledAt)

    world.delays.set(KR, new Error('timeout'))
    const payload = `[TCP] dial ${CURSOR_LATEST_DEDICATED_GROUP_NAME} (match ProcessPathRegex//Applications/Cursor-Latest\\.app/) 198.18.0.1:53283(Cursor Helper) --> api3.cursor.sh:443 error: context deadline exceeded\ncontext deadline exceeded`
    world.alertHandler?.({ type: 'warning', payload })
    world.alertHandler?.({ type: 'warning', payload })
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    await flushAsync()

    assert.deepEqual(world.probed, [KR, KR, SG_BAD])
    assert.deepEqual(world.switched, [
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, target: SG_BAD, source: 'stable-pool-pin' }
    ])
    assert.match(
      world.logs.join('\n'),
      /\[🎯 Cursor Latest 专用\] dial-burst switch 韩国KR-HY2 -> 新加坡 I3 \(dial-burst, count=2\)/
    )
  })

  it('ignores DNS resolution failures without probing, switching, or quarantining', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_500_000_000 })
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, settledAt)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, settledAt)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, settledAt)

    world.delays.set(KR, new Error('timeout'))
    const payload = `[TCP] dial ${CURSOR_LATEST_DEDICATED_GROUP_NAME} (match ProcessPathRegex(/Applications/Cursor-Latest\\.app/)) 198.18.0.1:51203(Cursor Helper (Plugin)) --> agentn.global.api5.cursor.sh:443 error: failed to create session: dns resolve failed: context deadline exceeded`
    world.alertHandler?.({ type: 'warning', payload })
    world.alertHandler?.({ type: 'warning', payload })
    world.alertHandler?.({ type: 'warning', payload })
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    await flushAsync()

    assert.deepEqual(world.probed, [])
    assert.deepEqual(world.switched, [])
    assert.deepEqual(world.logs, [])
    assert.equal(runtime.isCursorNodeQuarantined(KR, Date.now()), false)
  })

  it('still switches on proxy-tunnel reset bursts (EOF/RST from the node port)', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_600_000_000 })
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, settledAt)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, settledAt)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, settledAt)

    world.delays.set(KR, new Error('timeout'))
    const payload = `[TCP] dial ${CURSOR_LATEST_DEDICATED_GROUP_NAME} (match ProcessPathRegex(/Applications/Cursor-Latest\\.app/)) 198.18.0.1:55013(Cursor Helper) --> api2.cursor.sh:443 error: failed to create session: read tcp 192.168.1.12:55013->56.155.134.216:27001: read: connection reset by peer`
    world.alertHandler?.({ type: 'warning', payload })
    world.alertHandler?.({ type: 'warning', payload })
    await flushAsync()
    mock.timers.tick(runtime.LOST_PIN_REPROBE_DELAY_MS)
    await flushAsync()

    assert.deepEqual(world.probed, [KR, KR, SG_BAD])
    assert.deepEqual(world.switched, [
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, target: SG_BAD, source: 'stable-pool-pin' }
    ])
    assert.match(
      world.logs.join('\n'),
      /\[🎯 Cursor Latest 专用\] dial-burst switch 韩国KR-HY2 -> 新加坡 I3 \(dial-burst, count=2\)/
    )
    assert.ok(
      world.disconnectCorroborations.some(
        (c) =>
          c.group === CURSOR_LATEST_DEDICATED_GROUP_NAME &&
          c.node === KR &&
          c.kind === 'mihomo-dial'
      )
    )
  })

  it('wires onLoneDisconnect 1-shot dual-probe diag and triggers failover when node=failed peer=alive', async () => {
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, settledAt)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR, settledAt)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, settledAt)

    // Case 1: node=alive -> logs diag, zero switch
    world.delays.set(US, 40)
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_3_DEDICATED_GROUP_NAME,
      node: US,
      atMs: Date.now() - 16_000
    })
    assert.deepEqual(world.switched, [])
    assert.match(world.logs.join('\n'), /disconnect diag on 美国 02: node=alive peer=none/)

    // Case 2: node=failed, peer=alive -> logs diag + triggers failoverCursorGroup
    world.logs = []
    world.delays.set(US, new Error('timeout'))
    world.delays.set(SG_BAD, 50)
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_3_DEDICATED_GROUP_NAME,
      node: US,
      atMs: Date.now() - 16_000
    })
    assert.match(world.logs.join('\n'), /disconnect diag on 美国 02: node=failed peer=alive/)
    assert.deepEqual(world.switched, [
      { group: CURSOR_3_DEDICATED_GROUP_NAME, target: SG_BAD, source: 'stable-pool-pin' }
    ])
    assert.match(
      world.logs.join('\n'),
      /degraded switch 美国 02 -> 新加坡 I3 \(client-disconnects\+diag-probe, count=1\)/
    )
  })

  it('triggers fast 2s debounced ledger refresh on disconnect diag exoneration and preempts a pending 65s failover refresh while preserving follow-up', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_300_000_000 })
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, Date.now() - 120_000)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, Date.now() - 120_000)

    // First schedule a 65s post-failover refresh via failover on 主专用
    world.delays.set(KR, 45)
    assert.equal(
      await runtime.failoverCursorGroup(CURSOR_DEDICATED_GROUP_NAME, JP, {
        kind: 'dial-burst',
        count: 2
      }),
      true
    )
    assert.equal(world.refreshCalls, 0)

    // 5s later, Cursor 3 lone disconnect diag proves node=alive -> preempts to 2s refresh so healthy TCP is exonerated immediately
    mock.timers.tick(5_000)
    world.delays.set(US, 35)
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_3_DEDICATED_GROUP_NAME,
      node: US,
      atMs: Date.now() - 16_000
    })
    assert.equal(world.refreshCalls, 0)

    mock.timers.tick(2_000)
    await flushAsync()
    assert.equal(world.refreshCalls, 1, 'diag exoneration must refresh ledger within 2s instead of waiting 30m or 65s')

    // Follow-up 65s failover refresh is still preserved after the 2s exoneration refresh completes
    mock.timers.tick(runtime.EVICTION_REFRESH_DELAY_MS)
    await flushAsync()
    assert.equal(world.refreshCalls, 2)
  })

  it('schedules a 2s (not 65s) follow-up when a second diag exoneration arrives during an active 2s window, and covers both-failed/no-peer/unavailable/outages24h paths', async () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_400_000_000 })
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, JP, settledAt)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, US, settledAt)

    // Two rapid 2s exonerations (500ms apart, NO 65s failover pending):
    // 1st is node=alive, 2nd is both-failed (node=failed, peer=failed -> also exonerates!)
    world.delays.set(JP, 30)
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_DEDICATED_GROUP_NAME,
      node: JP,
      atMs: Date.now() - 16_000
    })
    mock.timers.tick(500)
    world.delays.set(US, new Error('timeout'))
    world.delays.set(SG_BAD, new Error('timeout'))
    world.delays.set(KR, new Error('timeout'))
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_3_DEDICATED_GROUP_NAME,
      node: US,
      atMs: Date.now() - 16_000
    })
    assert.match(world.logs.join('\n'), /disconnect diag on 美国 02: node=failed peer=failed/)
    assert.deepEqual(world.switched, [])

    // At +1500ms (t=2000ms), first 2s refresh fires
    mock.timers.tick(1_500)
    await flushAsync()
    assert.equal(world.refreshCalls, 1)

    // Follow-up MUST fire within 2s (NOT 65s)!
    mock.timers.tick(2_000)
    await flushAsync()
    assert.equal(world.refreshCalls, 2, 'second rapid exoneration must follow up in 2s, not 65s')

    // Also cover node=failed peer=none (detail.now mismatch -> no eligible peer), unavailable probe, busy/mismatch skip, and outages24h snapshot field
    world.logs = []
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME].now = KR
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_3_DEDICATED_GROUP_NAME,
      node: US,
      atMs: Date.now() - 16_000
    })
    assert.match(world.logs.join('\n'), /disconnect diag on 美国 02: node=failed peer=none/)

    // Node mismatch with tracker activeNode -> silent early skip
    world.logs = []
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_3_DEDICATED_GROUP_NAME,
      node: KR,
      atMs: Date.now() - 16_000
    })
    assert.deepEqual(world.logs, [])

    // Node unavailable (delay probe slot wait timeout) -> silent skip, zero diag log
    world.logs = []
    world.delays.set(JP, new Error('delay probe slot wait timeout'))
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_DEDICATED_GROUP_NAME,
      node: JP,
      atMs: Date.now() - 16_000
    })
    assert.deepEqual(world.logs, [])

    // Peer unavailable -> silent skip, zero diag log
    world.delays.set(JP, new Error('timeout'))
    world.delays.set(KR, new Error('delay probe slot wait timeout'))
    world.delays.set(US, new Error('delay probe slot wait timeout'))
    world.delays.set(SG_BAD, new Error('delay probe slot wait timeout'))
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = JP
    await world.disconnectDeps?.onLoneDisconnect?.({
      group: CURSOR_DEDICATED_GROUP_NAME,
      node: JP,
      atMs: Date.now() - 16_000
    })
    assert.deepEqual(world.logs, [])

    // Snapshot with outages24h > 0, proven without optional 24h loss fields, and an idle group (sinceMs === 0)
    world.evidence.set('日本 02', {
      tier: 'unknown',
      attempts: 100,
      failureRate: 0.02,
      upperBound: 0.05,
      evictions24h: 0,
      clientDisconnects24h: 0,
      outages24h: 1
    })
    world.evidence.set('美国 02', {
      tier: 'proven',
      attempts: 500,
      failureRate: 0,
      upperBound: 0.001
    })
    const status = runtime.getCursorPoolStatus(Date.now())
    assert.equal(status.groups[CURSOR_DEDICATED_GROUP_NAME]?.outages24h, 1)
    assert.equal(status.groups[CURSOR_3_DEDICATED_GROUP_NAME]?.tier, 'proven')
    assert.equal(status.groups[CURSOR_3_DEDICATED_GROUP_NAME]?.evictions24h, undefined)
    assert.equal(status.groups[CURSOR_LATEST_DEDICATED_GROUP_NAME]?.activeNode, '')
  })

  it('aborts runLoneDisconnectDiagProbe silently whenever shouldContinue turns false mid-probe or pickBestPeer throws', async () => {
    const { runLoneDisconnectDiagProbe } = await import('./cursorStablePoolHealthProbe')
    const logs: string[] = []
    let failovers = 0
    let exonerations = 0
    const base = {
      poolNode: JP,
      displayName: '日本 02',
      log: async (m: string) => {
        logs.push(m)
      },
      onConfirmedNodeFailure: async () => {
        failovers += 1
      },
      onExonerated: () => {
        exonerations += 1
      }
    }

    assert.equal(
      await runLoneDisconnectDiagProbe({
        ...base,
        shouldContinue: () => false,
        pickBestPeer: async () => KR,
        probeOnce: async () => 'alive'
      }),
      'skipped'
    )

    let checks = 0
    assert.equal(
      await runLoneDisconnectDiagProbe({
        ...base,
        shouldContinue: () => {
          checks += 1
          return checks <= 2
        },
        pickBestPeer: async () => {
          throw new Error('controller gone')
        },
        probeOnce: async () => 'failed'
      }),
      'skipped'
    )

    let checks2 = 0
    assert.equal(
      await runLoneDisconnectDiagProbe({
        ...base,
        shouldContinue: () => {
          checks2 += 1
          return checks2 <= 3
        },
        pickBestPeer: async () => KR,
        probeOnce: async (n) => (n === JP ? 'failed' : 'alive')
      }),
      'skipped'
    )

    assert.deepEqual(logs, [])
    assert.equal(failovers, 0)
    assert.equal(exonerations, 0)
  })
})
