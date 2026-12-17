import assert from 'node:assert/strict'
import { before, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as nextMacrotask } from 'node:timers/promises'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_DELAY_TEST_URL,
  CURSOR_LATEST_DEDICATED_GROUP_NAME,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'
import { POOL_HEALTH_CHECK, poolNodeNameOf } from './cursorStablePoolCore'
import {
  CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD,
  CURSOR_HEALTH_QUARANTINE_MS,
  CURSOR_HEALTH_SETTLE_MS
} from './cursorStablePoolHealthCore'
import type * as HealthRuntime from './cursorStablePoolHealthRuntime'
import { ServiceAPIError } from '../service/serviceErrors'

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
  groups: {} as Record<string, GroupDetail>,
  delays: new Map<string, number | Error>(),
  changeError: undefined as Error | undefined,
  detailError: undefined as Error | undefined,
  subscribeCalls: 0,
  alertHandler: undefined as ((entry: { type: string; payload: string }) => void) | undefined,
  probed: [] as string[],
  switched: [] as Array<{ group: string; target: string; source?: string }>,
  logs: [] as string[],
  holdChange: undefined as { promise: Promise<void>; release: () => void } | undefined
}

function resetWorld(): void {
  world.cursorBidiOptimize = true
  world.evidence = new Map()
  world.groups = {
    [CURSOR_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: JP, all: [JP, KR, US, SG_BAD] },
    [CURSOR_LATEST_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: KR, all: [KR, US, SG_BAD, JP] },
    [CURSOR_3_DEDICATED_GROUP_NAME]: { type: 'Fallback', now: US, all: [US, SG_BAD, JP, KR] }
  }
  world.delays = new Map([
    [JP, 45],
    [KR, 55],
    [US, 90],
    [SG_BAD, 60]
  ])
  world.changeError = undefined
  world.detailError = undefined
  world.probed = []
  world.switched = []
  world.logs = []
  world.holdChange = undefined
}

function dialAlert(group: string, detail = 'i/o timeout'): { type: string; payload: string } {
  return {
    type: 'warning',
    payload: `[TCP] dial ${group} (match ProcessPath/Cursor) 127.0.0.1:1234 --> api2.cursor.sh:443 error: ${detail}`
  }
}

async function flushAsync(): Promise<void> {
  await nextMacrotask()
  await nextMacrotask()
}

function triggerDialFailures(
  group: CursorDedicatedGroupName,
  count: number = CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD
): void {
  assert.ok(world.alertHandler, 'expected subscribeMihomoAlerts to be registered')
  for (let i = 0; i < count; i += 1) {
    world.alertHandler(dialAlert(group))
  }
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
    mock.module('./cursorNodeEvidenceStore', {
      exports: {
        getCachedCursorNodeEvidence: (): ReadonlyMap<string, NodeEvidence> => world.evidence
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
          world.switched.push({ group, target, source: options?.source })
          world.groups[group].now = target
          return true
        }
      }
    })

    delete require.cache[require.resolve('./cursorStablePoolHealthRuntime')]
    runtime = require('./cursorStablePoolHealthRuntime') as typeof HealthRuntime
    runtime.startCursorStablePoolHealthGuard()
    // 验证幂等：第二次调用不再重复订阅告警流
    runtime.startCursorStablePoolHealthGuard()
  })

  beforeEach(() => {
    resetWorld()
    runtime.resetCursorHealthTracker()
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
      attempts: 1000
    })
    const status = runtime.getCursorPoolStatus(now)
    assert.deepEqual(status[CURSOR_DEDICATED_GROUP_NAME], {
      activeNode: JP,
      originalName: '日本 02',
      sinceMs: now - 120_000,
      attempts: 1000,
      failures: 1,
      failureRate: 0.001,
      tier: 'proven'
    })
    assert.deepEqual(status[CURSOR_LATEST_DEDICATED_GROUP_NAME], {
      activeNode: KR,
      originalName: '韩国KR-HY2',
      sinceMs: now - 60_000
    })
    assert.deepEqual(status[CURSOR_3_DEDICATED_GROUP_NAME], {
      activeNode: '',
      originalName: '',
      sinceMs: 0
    })

    // 单组重置只清空目标组
    runtime.resetCursorHealthTracker(CURSOR_LATEST_DEDICATED_GROUP_NAME)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_LATEST_DEDICATED_GROUP_NAME, KR), 0)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, JP), now - 120_000)

    // 跨组隔离广播及到期清理
    const qNode = poolNodeNameOf('临时测试节点')
    assert.equal(runtime.isCursorNodeQuarantined(qNode, now), false)
    runtime.quarantineCursorNode(CURSOR_DEDICATED_GROUP_NAME, qNode, now)
    assert.equal(runtime.isCursorNodeQuarantined(qNode, now + 60_000), true)
    assert.equal(
      runtime.isCursorNodeQuarantined(qNode, now + CURSOR_HEALTH_QUARANTINE_MS + 1),
      false
    )

    // 离线台账劣化判定：非池副本返回 false，台账已标劣化返回 true，健康节点返回 false
    assert.equal(runtime.isCursorNodeEvidenceDegraded('非池节点', now), false)
    assert.equal(runtime.isCursorNodeEvidenceDegraded(JP, now), false)
    world.evidence.set('新加坡 I3', {
      tier: 'bad',
      failureRate: 0.02,
      upperBound: 0.03,
      attempts: 500
    })
    assert.equal(runtime.isCursorNodeEvidenceDegraded(SG_BAD, now), true)
  })

  it('switches on sustained dial-failures while skipping evidence-degraded free seats and broadcasting quarantine', async () => {
    const settledAt = Date.now() - CURSOR_HEALTH_SETTLE_MS - 5_000
    const badSeat = poolNodeNameOf('新加坡 I3')
    const failingSeat = poolNodeNameOf('美国 02')
    const healthyA = poolNodeNameOf('日本 02')
    const healthyB = poolNodeNameOf('韩国KR-HY2')
    world.groups[CURSOR_3_DEDICATED_GROUP_NAME] = {
      type: 'Fallback',
      now: failingSeat,
      all: [failingSeat, badSeat, healthyA, healthyB]
    }
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, healthyA, settledAt)
    runtime.observeCursorActiveNode(CURSOR_LATEST_DEDICATED_GROUP_NAME, healthyB, settledAt)
    runtime.observeCursorActiveNode(CURSOR_3_DEDICATED_GROUP_NAME, failingSeat, settledAt)

    // 新加坡 I3 在离线台账中已确凿劣化（24h 联合事故 + 上界 > 0.5%），虽然空闲但绝不能先于健康席位被选中
    world.evidence.set('新加坡 I3', {
      tier: 'unknown',
      failureRate: 0.004,
      upperBound: 0.012,
      attempts: 1500,
      evictions24h: 1,
      clientDisconnects24h: 1
    })
    // 顺带验证探测失败自动跳过：healthyA 探测抛错，应顺延切到 healthyB，仍不跳进 badSeat
    world.delays.set(healthyA, new Error('timeout'))
    world.delays.set(healthyB, 52)
    world.delays.set(badSeat, 40)

    // 本机断网告警与非 Cursor 组告警一律过滤
    world.alertHandler?.(dialAlert(CURSOR_3_DEDICATED_GROUP_NAME, 'network is unreachable'))
    world.alertHandler?.(dialAlert('自动选择'))
    assert.equal(world.switched.length, 0)

    const notified: Array<{ group: string; toNode: string }> = []
    runtime.registerCursorHealthSwitchListener((group, toNode) => {
      notified.push({ group, toNode })
    })
    try {
      triggerDialFailures(CURSOR_3_DEDICATED_GROUP_NAME)
      await flushAsync()
    } finally {
      runtime.registerCursorHealthSwitchListener(undefined)
    }

    assert.deepEqual(world.probed, [healthyA, healthyB])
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
      type: 'Fallback',
      now: seat1,
      all: [seat1, seat2, seat3]
    }
    world.delays.set(seat2, 50)
    world.delays.set(seat3, 60)

    // 1. cursorBidiOptimize === false 时不动作
    world.cursorBidiOptimize = false
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    triggerDialFailures(CURSOR_DEDICATED_GROUP_NAME)
    await flushAsync()
    assert.equal(world.switched.length, 0)

    // 2. detail.now 已切走时仅同步 observeActive，不重复切换
    world.cursorBidiOptimize = true
    runtime.resetCursorHealthTracker()
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = seat2
    triggerDialFailures(CURSOR_DEDICATED_GROUP_NAME)
    await flushAsync()
    assert.equal(world.switched.length, 0)
    assert.equal(runtime.getCursorActiveSinceMs(CURSOR_DEDICATED_GROUP_NAME, seat2) > 0, true)

    // 3. 并发防重入：正在切换中收到新告警不再叠发第二次切换
    runtime.resetCursorHealthTracker()
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = seat1
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    let releaseHold = (): void => undefined
    const holdPromise = new Promise<void>((resolve) => {
      releaseHold = resolve
    })
    world.holdChange = { promise: holdPromise, release: releaseHold }
    triggerDialFailures(CURSOR_DEDICATED_GROUP_NAME, CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD + 2)
    await nextMacrotask()
    releaseHold()
    await flushAsync()
    assert.equal(world.switched.length, 1)
    world.holdChange = undefined

    // 4. 控制器连接/404 错误静默跳过，真实 500 错误记一行清晰失败日志且不抛异常
    runtime.resetCursorHealthTracker()
    world.logs = []
    world.groups[CURSOR_DEDICATED_GROUP_NAME].now = seat1
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    world.detailError = new Error('connect ECONNREFUSED /tmp/sparkle.sock')
    triggerDialFailures(CURSOR_DEDICATED_GROUP_NAME)
    await flushAsync()
    assert.equal(world.logs.length, 0)

    runtime.resetCursorHealthTracker()
    world.detailError = undefined
    world.changeError = new ServiceAPIError('proxy switch rejected', { status: 500 })
    runtime.observeCursorActiveNode(CURSOR_DEDICATED_GROUP_NAME, seat1, settledAt)
    triggerDialFailures(CURSOR_DEDICATED_GROUP_NAME)
    await flushAsync()
    assert.match(world.logs.join('\n'), /degraded switch 节点 01 failed:/)
  })
})
