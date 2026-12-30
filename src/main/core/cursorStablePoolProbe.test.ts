import assert from 'node:assert/strict'
import { before, beforeEach, describe, it, mock } from 'node:test'
import type * as ProbeModule from './cursorStablePoolProbe'
import { ADMISSION_KBPS, type ThroughputReading } from './sparkleNodeQualityCore'
import type { ThroughputTarget } from './sparkleThroughputProbe'
import { ServiceAPIError } from '../service/serviceErrors'
import { resetSystemPowerGuardForTests, setSystemPowerGuardForTests } from './systemPowerGuard'
import { createSystemPowerGuard } from './systemPowerGuardCore'

const world = {
  readings: new Map<string, ThroughputReading>(),
  remembered: [] as string[],
  logs: [] as string[],
  providers: {} as Record<string, { proxies?: Array<Record<string, unknown>> }>,
  proxies: {} as Record<string, Record<string, unknown>>,
  providersError: undefined as Error | undefined,
  proxiesError: undefined as Error | undefined
}

describe('cursorStablePoolProbe', () => {
  let probe: typeof ProbeModule

  before(() => {
    mock.module('./mihomoApi', {
      exports: {
        mihomoProxyProviders: async () => {
          if (world.providersError) throw world.providersError
          return { providers: world.providers }
        },
        mihomoProxies: async () => {
          if (world.proxiesError) throw world.proxiesError
          return { proxies: world.proxies }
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
    mock.module('./nodeThroughputMemory', {
      exports: {
        rememberHealthyThroughputNode: (node: string): void => {
          world.remembered.push(node)
        }
      }
    })
    mock.module('./sparkleThroughputProbe', {
      exports: {
        GOOGLE_TARGET: { host: 'dl.google.com', path: '/g', bytes: 131_072 },
        CONTROL_TARGET: { host: 'cdn.jsdelivr.net', path: '/c', bytes: 131_072 },
        measureNodeThroughput: async (
          _name: string,
          target: ThroughputTarget
        ): Promise<ThroughputReading> => world.readings.get(target.host) ?? { kind: 'failed' }
      }
    })

    delete require.cache[require.resolve('./cursorStablePoolProbe')]
    probe = require('./cursorStablePoolProbe') as typeof ProbeModule
  })

  beforeEach(() => {
    world.readings.clear()
    world.remembered = []
    world.logs = []
    world.providers = {}
    world.proxies = {}
    world.providersError = undefined
    world.proxiesError = undefined
  })

  it('remembers healthy throughput nodes and logs low-speed or zero-data failures', async () => {
    world.readings.set('dl.google.com', { kind: 'measured', kbps: ADMISSION_KBPS + 120 })
    assert.deepEqual(await probe.probeCursorThroughputWithLog('日本 02'), {
      kind: 'measured',
      kbps: ADMISSION_KBPS + 120
    })
    assert.deepEqual(world.remembered, ['日本 02'])
    assert.equal(world.logs.length, 0)

    // 低速节点写入跳过日志且不记入健康缓存
    world.readings.set('dl.google.com', { kind: 'measured', kbps: 40 })
    assert.deepEqual(await probe.probeCursorThroughputWithLog('慢节点'), {
      kind: 'measured',
      kbps: 40
    })
    assert.deepEqual(world.remembered, ['日本 02'])
    assert.match(world.logs[0] ?? '', /skipped 慢节点 \(throughput 40 KB\/s/)

    // 主目标与对照目标均无数据 → 记 failed 日志
    world.logs = []
    world.readings.set('dl.google.com', { kind: 'failed' })
    world.readings.set('cdn.jsdelivr.net', { kind: 'failed' })
    assert.deepEqual(await probe.probeCursorThroughputWithLog('零数据节点'), { kind: 'failed' })
    assert.match(world.logs[0] ?? '', /skipped 零数据节点 \(throughput probe returned no data\)/)

    // 对照目标通道不可用 → 透传 unavailable 且不误记跳过
    world.logs = []
    world.readings.set('dl.google.com', { kind: 'failed' })
    world.readings.set('cdn.jsdelivr.net', { kind: 'unavailable' })
    assert.equal((await probe.probeCursorThroughputWithLog('通道不可用')).kind, 'unavailable')
    assert.equal(world.logs.length, 0)
  })

  it('classifies auth/conflict service errors as unavailable and generic failures as failed', () => {
    assert.equal(
      probe.classifyCursorProbeError(new ServiceAPIError('Forbidden', { status: 403 })),
      'unavailable'
    )
    assert.equal(
      probe.classifyCursorProbeError(new ServiceAPIError('Conflict', { status: 409 })),
      'unavailable'
    )
    assert.equal(probe.classifyCursorProbeError(new Error('unexpected TLS EOF')), 'failed')
  })

  it('probes loaded pool members directly for select-mode maintenance liveness', async () => {
    const empty = await probe.probeLoadedPoolLiveness(new Set(), async () => ({ delay: 50 }))
    assert.deepEqual(empty, { loaded: new Set(), observed: new Map() })

    const loaded = new Set(['日本 02', '韩国 01', '坏节点'])
    const liveness = await probe.probeLoadedPoolLiveness(loaded, async (poolName) => {
      if (poolName.includes('日本 02')) return { delay: 120 }
      if (poolName.includes('韩国 01')) return { delay: 0 }
      throw new ServiceAPIError('timeout', { status: 504 })
    })
    assert.ok(liveness)
    assert.equal(liveness.observed.get('日本 02'), true)
    assert.equal(liveness.observed.get('韩国 01'), false)
    assert.equal(liveness.observed.get('坏节点'), false)

    // 设施/并发槽超时（unavailable）绝不误记为节点死亡（不写入 observed）
    const slotBusy = await probe.probeLoadedPoolLiveness(
      new Set(['日本 02', '韩国 01']),
      async (poolName) => {
        if (poolName.includes('日本 02')) return { delay: 80 }
        throw new Error('mihomo delay probe slot wait timeout')
      }
    )
    assert.ok(slotBusy)
    assert.equal(slotBusy.observed.get('日本 02'), true)
    assert.equal(slotBusy.observed.has('韩国 01'), false)

    // 控制器连接全失败时返回 undefined（映射为 unreachable），不误记死亡计数
    const unreachable = await probe.probeLoadedPoolLiveness(new Set(['日本 02']), async () => {
      const err = new Error('connect ECONNREFUSED') as NodeJS.ErrnoException
      err.code = 'ECONNREFUSED'
      throw err
    })
    assert.equal(unreachable, undefined)
  })

  it('aborts in-flight liveness and throughput probes when system suspends or drops offline', async () => {
    let wallMs = 1_700_000_000_000
    let monoMs = 10_000
    let online = true
    const guard = createSystemPowerGuard({
      nowWallMs: () => wallMs,
      nowMonoMs: () => monoMs,
      isOnline: () => online,
      getIdleTimeSec: () => 0
    })
    setSystemPowerGuardForTests(guard)
    try {
      let calls = 0
      const liveness = await probe.probeLoadedPoolLiveness(
        new Set(['日本 02', '韩国 01', '美国 02', '日本JP-HY2']),
        async () => {
          calls += 1
          if (calls === 2) {
            guard.onSuspend()
          }
          throw new ServiceAPIError('timeout', { status: 504 })
        }
      )
      assert.equal(liveness, undefined)
      assert.equal(calls, 2)

      // 恢复在线就绪后，中途掉线也必须返回 unavailable 而非 failed
      guard.onResume()
      for (let i = 0; i < 4; i++) {
        wallMs += 5_000
        monoMs += 5_000
        guard.onHeartbeat()
      }
      assert.equal(guard.isReady(), true)

      const throughput = await probe.probeCursorThroughput('日本 02', async () => {
        online = false
        return { kind: 'failed' }
      })
      assert.equal(throughput.kind, 'unavailable')

      // 准入直测 api2.cursor.sh 跨休眠/掉线也必须返回 unavailable 而非 failed
      online = true
      guard.onHeartbeat()
      for (let i = 0; i < 2; i++) {
        wallMs += 5_000
        monoMs += 5_000
        guard.onHeartbeat()
      }
      assert.equal(guard.isReady(), true)
      const admission = await probe.probeCursorCandidate('日本 02', async () => {
        guard.onSuspend()
        throw new ServiceAPIError('timeout', { status: 504 })
      })
      assert.equal(admission.kind, 'unavailable')
    } finally {
      resetSystemPowerGuardForTests()
    }
  })

  it('loads and merges live provider and inline pool probe histories within 6h window via loadLivePoolProbeQuality', async () => {
    const nowMs = Date.parse('2026-12-30T08:00:00.000Z')
    world.providers = {
      p1: {
        proxies: [
          {
            name: '德国-优化',
            alive: true,
            history: [{ time: '2026-12-30T05:00:00Z', delay: 180 }]
          },
          {
            name: '韩国KR-HY2',
            alive: true,
            history: [
              { time: '2026-12-29T23:00:00Z', delay: 0 }, // >6h stale overnight timeout
              { time: '2026-12-29T23:05:00Z', delay: 0 }, // >6h stale overnight timeout
              { time: '2026-12-30T07:00:00Z', delay: 65 }
            ]
          }
        ]
      }
    }
    world.proxies = {
      '稳定池·德国-优化': {
        alive: true,
        history: [
          { time: '2026-12-30T06:00:00Z', delay: 0 },
          { time: '2026-12-30T06:05:00Z', delay: 0 },
          { time: '2026-12-30T06:10:00Z', delay: 200 },
          { time: '2026-12-30T06:15:00Z', delay: 210 },
          { time: '2026-12-30T06:20:00Z', delay: 220 }
        ]
      }
    }
    const merged = await probe.loadLivePoolProbeQuality('p1', nowMs)
    assert.equal(merged.get('德国-优化')?.poorForAdmission, true)
    assert.equal(merged.get('韩国KR-HY2')?.poorForAdmission, false)
    assert.equal(merged.get('韩国KR-HY2')?.timeouts, 0)

    // Controller failures degrade gracefully to empty map without throwing
    world.providersError = new Error('controller offline')
    world.proxiesError = new Error('controller offline')
    const degraded = await probe.loadLivePoolProbeQuality('p1', nowMs)
    assert.equal(degraded.size, 0)
  })
})
