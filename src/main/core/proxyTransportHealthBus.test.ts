import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import type * as BusModule from './proxyTransportHealthBus'
import { getDegradedTransportNodeNamesSnapshot } from './proxyTransportHealthView'
import type { ProxyEndpointIndex } from './proxyTransportOutageCore'
import { resetSystemPowerGuardForTests, setSystemPowerGuardForTests } from './systemPowerGuard'
import { createSystemPowerGuard } from './systemPowerGuardCore'
import { LOCAL_NETWORK_GRACE_MS } from './tcpDialFailureCore'

const BASE_MS = Date.parse('2026-12-22T04:00:00.000Z')
const MIN = 60_000

const world = {
  currentProfile: 'p1',
  proxies: [
    { name: '🇯🇵 日本 02', server: 'jp.tls.yytls.top', port: 27004 },
    { name: '🇹🇼 台湾 02', server: 'tw.tls.yytls.top', port: 27005 }
  ] as Record<string, unknown>[],
  profileReadCalls: 0,
  profileError: undefined as Error | undefined,
  alertHandler: undefined as ((entry: { type: string; payload: string }) => void) | undefined,
  subscribeCalls: 0,
  endpointIndexes: [] as Array<ProxyEndpointIndex | undefined>,
  activeIndex: undefined as ProxyEndpointIndex | undefined,
  loaderRegistrations: [] as Array<(() => Promise<ProxyEndpointIndex | undefined>) | undefined>,
  liveOutages: [] as Array<{ node: string; atMs: number }>,
  liveOutageReturns: true,
  evidence: new Map<string, NodeEvidence>(),
  logs: [] as string[]
}

function resetWorld(): void {
  world.currentProfile = 'p1'
  world.proxies = [
    { name: '🇯🇵 日本 02', server: 'jp.tls.yytls.top', port: 27004 },
    { name: '🇹🇼 台湾 02', server: 'tw.tls.yytls.top', port: 27005 }
  ]
  world.profileReadCalls = 0
  world.profileError = undefined
  world.endpointIndexes = []
  world.activeIndex = undefined
  world.loaderRegistrations = []
  world.liveOutages = []
  world.liveOutageReturns = true
  world.evidence = new Map()
  world.logs = []
}

const alertOf = (group: string, port: number, err: string): { type: string; payload: string } => ({
  type: 'warning',
  payload: `[TCP] dial ${group} (match Match) 198.18.0.1:${port}(Chrome) --> www.google.com:443 error: ${err}`
})

describe('proxyTransportHealthBus', () => {
  let bus: typeof BusModule

  before(() => {
    mock.module('../config', {
      exports: {
        getProfileConfig: async () => ({ current: world.currentProfile }),
        getProfile: async () => {
          world.profileReadCalls += 1
          if (world.profileError) {
            throw world.profileError
          }
          return { proxies: world.proxies }
        }
      }
    })
    mock.module('./overrideProfile', {
      exports: {
        overrideProfile: async (_id: string, profile: Record<string, unknown>) => profile
      }
    })
    mock.module('./provider', {
      exports: {
        extractProxies: (profile: { proxies?: unknown[] } | undefined): unknown[] =>
          Array.isArray(profile?.proxies) ? profile.proxies : []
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
        subscribeMihomoAlerts: (
          handler: (entry: { type: string; payload: string }) => void
        ): void => {
          world.subscribeCalls += 1
          world.alertHandler = handler
        }
      }
    })
    mock.module('./cursorNodeEvidenceStore', {
      exports: {
        getCachedCursorNodeEvidence: (): ReadonlyMap<string, NodeEvidence> => world.evidence,
        getCursorEvidenceEndpointIndex: (): ProxyEndpointIndex | undefined => world.activeIndex,
        registerCursorEvidenceEndpointIndexLoader: (
          loader: (() => Promise<ProxyEndpointIndex | undefined>) | undefined
        ): void => {
          world.loaderRegistrations.push(loader)
        },
        recordLiveProxyOutageEpisode: (
          node: string,
          atMs: number,
          onRecorded?: () => void
        ): boolean => {
          world.liveOutages.push({ node, atMs })
          if (world.liveOutageReturns) {
            onRecorded?.()
          }
          return world.liveOutageReturns
        },
        setCursorEvidenceEndpointIndex: (idx: ProxyEndpointIndex | undefined): void => {
          world.activeIndex = idx
          world.endpointIndexes.push(idx)
        }
      }
    })

    delete require.cache[require.resolve('./proxyTransportHealthBus')]
    bus = require('./proxyTransportHealthBus') as typeof BusModule
  })

  beforeEach(() => {
    resetWorld()
    bus.resetProxyTransportHealthBusForTest()
  })

  afterEach(() => {
    mock.timers.reset()
    resetSystemPowerGuardForTests()
  })

  it('starts idempotently, respects 60s startup grace and 30s local-network grace, records live outage episodes, opens host circuits, and shares degraded node views', async () => {
    mock.timers.enable({ apis: ['Date'], now: BASE_MS })
    bus.startProxyTransportHealthBus()
    bus.startProxyTransportHealthBus()
    assert.equal(world.subscribeCalls, 1)

    // 主动同步索引（零磁盘读）
    bus.refreshProxyTransportEndpointIndex(world.proxies)
    assert.ok(world.endpointIndexes.length >= 1)

    const notified: Array<{ node: string; atMs: number }> = []
    const unsubThrowing = bus.registerProxyTransportOutageListener(() => {
      throw new Error('listener error must not break siblings')
    })
    const unsubGood = bus.registerProxyTransportOutageListener((node, atMs) => {
      notified.push({ node, atMs })
    })

    // 1) 启动前 60s 宽限窗内告警被忽略
    world.alertHandler?.(
      alertOf('🔍 Google', 50001, 'jp.tls.yytls.top:27004 connect error: context deadline exceeded')
    )
    assert.equal(world.liveOutages.length, 0)

    // 2) 越过启动宽限，注入本机 IPv4 断网 → 30s 宽限窗内告警同样忽略
    mock.timers.tick(65_000)
    world.alertHandler?.(
      alertOf('🔍 Google', 50002, 'dial tcp 1.2.3.4:443: connect: network is unreachable')
    )
    mock.timers.tick(10_000)
    world.alertHandler?.(
      alertOf('🔍 Google', 50003, 'jp.tls.yytls.top:27004 connect error: context deadline exceeded')
    )
    assert.equal(world.liveOutages.length, 0)

    // 3) 越过本机断网宽限后，日本 02 跨 3 分钟 >=5 连接报错 → 实时写入台账并通知监听
    mock.timers.tick(LOCAL_NETWORK_GRACE_MS + 5_000)
    for (let m = 0; m < 3; m += 1) {
      if (m > 0) mock.timers.tick(MIN)
      for (let c = 0; c < 2; c += 1) {
        world.alertHandler?.(
          alertOf(
            '自动选择',
            51000 + m * 10 + c,
            'jp.tls.yytls.top:27004 connect error: context deadline exceeded'
          )
        )
      }
    }
    assert.equal(world.liveOutages.length, 1)
    assert.equal(world.liveOutages[0].node, '🇯🇵 日本 02')
    assert.equal(notified.length, 1)
    assert.match(
      world.logs.join('\n'),
      /\[ProxyTransportHealth\]: recorded transport outage episode for 🇯🇵 日本 02/
    )

    // 4) 同一物理 IP 双端口在 60s 内同时失败 → 开启 5 分钟物理入口短路熔断
    world.alertHandler?.(
      alertOf(
        '自动选择',
        52001,
        'failed to create session: dial tcp 18.167.96.56:27005: connect: connection refused'
      )
    )
    world.alertHandler?.(
      alertOf(
        '自动选择',
        52002,
        'failed to create session: dial tcp 18.167.96.56:27004: connect: connection refused'
      )
    )
    assert.equal(bus.isProxyTransportHostCircuitOpen('18.167.96.56'), true)
    assert.equal(bus.isProxyTransportHostCircuitOpen('tw.tls.yytls.top'), true)
    assert.equal(bus.isProxyTransportHostCircuitOpen(undefined), false)
    assert.match(world.logs.join('\n'), /\[ProxyTransportHealth\]: host circuit opened for 5m/)

    // 5) 共享退化视图严格区分「传输层宕机/5m 物理入口熔断」与「纯 Cursor 长流实损 bad」
    world.evidence.set('🇯🇵 日本 02', {
      tier: 'bad',
      failureRate: 0.001,
      upperBound: 0.002,
      attempts: 2000,
      outages24h: 2,
      outages72h: 2,
      outageBad: true
    })
    world.evidence.set('日本JP-HY2', {
      tier: 'bad',
      failureRate: 0.002,
      upperBound: 0.004,
      attempts: 4000,
      evictions24h: 2,
      evictions72h: 2,
      outages24h: 0,
      outages72h: 0
    })
    world.evidence.set('🇹🇼 台湾 02', {
      tier: 'unknown',
      failureRate: 0,
      upperBound: 0.001,
      attempts: 2000
    })
    assert.equal(bus.isProxyTransportNodeDegraded('🇯🇵 日本 02'), true)
    assert.equal(bus.isProxyTransportNodeDegraded('日本JP-HY2'), true)
    assert.equal(bus.isProxyTransportNodeDegraded('🇹🇼 台湾 02'), false)
    // 🇹🇼 台湾 02 正处于 5m 物理入口熔断期 -> 进入共享传输退化集；日本JP-HY2 仅 Cursor 长流 bad -> 绝不串台进入非 Cursor 组
    assert.deepEqual(bus.getDegradedTransportNodeNames(), new Set(['🇯🇵 日本 02', '🇹🇼 台湾 02']))
    assert.deepEqual(getDegradedTransportNodeNamesSnapshot(), new Set(['🇯🇵 日本 02', '🇹🇼 台湾 02']))
    // 5 分钟熔断过期后，🇹🇼 台湾 02 自动恢复移出，仅剩真正传输宕机 bad 的 🇯🇵 日本 02
    mock.timers.tick(5 * MIN + 1000)
    assert.deepEqual(bus.getDegradedTransportNodeNames(), new Set(['🇯🇵 日本 02']))
    assert.deepEqual(getDegradedTransportNodeNamesSnapshot(), new Set(['🇯🇵 日本 02']))
    assert.equal(world.loaderRegistrations.some((fn) => typeof fn === 'function'), true)

    bus.resetProxyTransportHealthBusForTest()
    assert.deepEqual(getDegradedTransportNodeNamesSnapshot(), new Set())

    unsubThrowing()
    unsubGood()
  })

  it('coalesces concurrent profile refreshes, skips alerts during dark wake, and handles default/failing profiles gracefully', async () => {
    const [i1, i2] = await Promise.all([
      bus.refreshProxyTransportEndpointIndexFromProfile(),
      bus.refreshProxyTransportEndpointIndexFromProfile()
    ])
    assert.equal(world.profileReadCalls, 1)
    assert.equal(i1.exactByEndpoint.get('jp.tls.yytls.top:27004'), '🇯🇵 日本 02')
    assert.equal(i1, i2)

    world.currentProfile = 'default'
    await bus.refreshProxyTransportEndpointIndexFromProfile()
    assert.equal(world.profileReadCalls, 1)

    world.currentProfile = 'p1'
    world.profileError = new Error('profile missing')
    await bus.refreshProxyTransportEndpointIndexFromProfile()

    // 暗唤醒期间告警静默忽略
    let wallMs = BASE_MS + 10 * MIN
    const guard = createSystemPowerGuard({
      nowWallMs: () => wallMs,
      nowMonoMs: () => 10_000,
      isOnline: () => true,
      getIdleTimeSec: () => 3600
    })
    setSystemPowerGuardForTests(guard)
    wallMs += 3600_000
    bus.startProxyTransportHealthBus()
    world.alertHandler?.(
      alertOf('自动选择', 53001, 'failed to create session: dial tcp 1.2.3.4:27005: i/o timeout')
    )
    assert.equal(bus.isProxyTransportHostCircuitOpen('1.2.3.4', wallMs), false)
  })
})
