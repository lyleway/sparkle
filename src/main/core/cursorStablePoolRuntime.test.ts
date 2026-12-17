import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { CURSOR_DEDICATED_GROUP_NAME, CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { poolNodeNameOf, selectPoolCatalog } from './cursorStablePoolCore'
import type { PoolCatalog } from './cursorStablePoolMaintainer'
import type * as Runtime from './cursorStablePoolRuntime'
import { AUTO_SELECT_DELAY_PROBE_URL } from './defaultAutoSwitchProxy'
import { serializeSparkleFastDelaySnapshot } from './sparkleFastDelaySnapshotCore'
import { FAST_NODE_PROVIDER_FILENAME, FAST_NODE_PROVIDER_ID } from './sparkleFastProviderCore'
import { ServiceAPIError } from '../service/serviceErrors'
import { stringifyYaml } from '../utils/yaml'

const node = (name: string, server: string, type = 'trojan'): Record<string, unknown> => ({
  name,
  type,
  server,
  port: 443,
  password: 'secret'
})

function catalogOf(...records: Record<string, unknown>[]): PoolCatalog {
  return { profileId: 'p1', entries: selectPoolCatalog(records) }
}

describe('cursorStablePoolRuntime', () => {
  let root = ''
  let dataDir = ''
  let profilesDir = ''
  let liveMainProxies: Array<{
    name: string
    alive?: boolean
    history?: Array<{ time: string; delay: number }>
    extra?: Record<string, { alive: boolean; history: Array<{ time: string; delay: number }> }>
  }> = []
  let liveFastProxies: Array<{
    name: string
    alive?: boolean
    extra?: Record<string, { alive: boolean; history: Array<{ time: string; delay: number }> }>
  }> = []
  let providerError: Error | undefined
  let runtime: typeof Runtime

  before(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sparkle-pool-runtime-'))
    dataDir = path.join(root, 'data')
    profilesDir = path.join(root, 'profiles')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(profilesDir, { recursive: true })

    mock.module('../utils/dirs', {
      exports: {
        dataDir: () => dataDir,
        profilesDir: () => profilesDir,
        logDir: () => path.join(root, 'logs'),
        mihomoWorkDir: () => path.join(root, 'work')
      }
    })
    mock.module('../config', {
      exports: {
        getAppConfig: async () => ({ proxySwitchPriority: ['台湾', '日本', '韩国'] }),
        getProfileConfig: async () => ({ current: 'p1' }),
        getProfile: async () => ({ proxies: [] })
      }
    })
    mock.module('../utils/log', { exports: { appendAppLog: async () => undefined } })
    mock.module('./mihomoApi', {
      exports: {
        mihomoProxies: async () => ({ proxies: {} }),
        mihomoProxyProviders: async () => {
          if (providerError) {
            throw providerError
          }
          return {
            providers: {
              p1: { proxies: liveMainProxies },
              [FAST_NODE_PROVIDER_ID]: { proxies: liveFastProxies }
            }
          }
        },
        mihomoGroupDetail: async () => ({ type: 'Fallback', now: '', all: [] }),
        mihomoGetConnections: async () => ({ connections: [] }),
        mihomoChangeProxy: async () => true,
        mihomoUnfixedProxy: async () => ({}),
        mihomoProxyDelay: async () => ({ delay: 0 }),
        mihomoProviderLeafDelay: async () => ({ delay: 50 })
      }
    })

    delete require.cache[require.resolve('./cursorStablePoolRuntime')]
    runtime = require('./cursorStablePoolRuntime') as typeof Runtime
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    liveMainProxies = []
    liveFastProxies = []
    providerError = undefined
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(profilesDir, { recursive: true, force: true })
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(profilesDir, { recursive: true })
  })

  it('ranks purely by stability and latency with zero region bias, excluding HK/RU and bad nodes', async () => {
    const catalog = catalogOf(
      node('🇭🇰 香港 01', 'hk1.example.com'),
      node('🇯🇵 俄罗斯 B75', 'ru1.example.com'),
      node('🇯🇵 日本 bad', 'jp1.example.com'),
      node('🇯🇵 日本 slow-rtt', 'jp2.example.com'),
      node('🇺🇸 美国 fast-rtt', 'us1.example.com'),
      node('🇺🇸 美国 clean-900', 'us2.example.com'),
      node('🇹🇼 台湾 solid-large', 'tw2.example.com'),
      node('🇹🇼 台湾 proven', 'tw1.example.com'),
      node('🇰🇷 韩国 proven unsampled', 'kr1.example.com', 'anytls'),
      node('🇯🇵 日本 noisy', 'jp3.example.com'),
      node('🇯🇵 日本 unsampled unknown', 'jp4.example.com')
    )
    const logs: string[] = []
    const requestedProfileIds: string[] = []
    const ranked = await runtime.rankPoolCandidates(catalog, {
      loadDelays: async (profileId) => {
        requestedProfileIds.push(profileId)
        return new Map([
          ['🇯🇵 日本 bad', 30],
          ['🇯🇵 日本 noisy', 35],
          ['🇺🇸 美国 fast-rtt', 50],
          ['🇯🇵 日本 slow-rtt', 120],
          ['🇺🇸 美国 clean-900', 180],
          ['🇹🇼 台湾 solid-large', 160],
          ['🇹🇼 台湾 proven', 90]
        ])
      },
      loadEvidence: async () =>
        new Map<string, NodeEvidence>([
          ['🇯🇵 日本 bad', { tier: 'bad', failureRate: 0.04, upperBound: 0.05, attempts: 3000 }],
          [
            '🇹🇼 台湾 proven',
            { tier: 'proven', failureRate: 0.0003, upperBound: 0.0008, attempts: 15_000 }
          ],
          [
            '🇰🇷 韩国 proven unsampled',
            { tier: 'proven', failureRate: 0.0001, upperBound: 0.0003, attempts: 20_000 }
          ],
          [
            '🇺🇸 美国 clean-900',
            { tier: 'unknown', failureRate: 0, upperBound: 0.0042, attempts: 900 }
          ],
          [
            '🇹🇼 台湾 solid-large',
            { tier: 'unknown', failureRate: 0.0019, upperBound: 0.0025, attempts: 26_000 }
          ],
          ['🇯🇵 日本 noisy', { tier: 'unknown', failureRate: 0.01, upperBound: 0.05, attempts: 100 }]
        ]),
      log: async (message) => {
        logs.push(message)
      }
    })

    assert.deepEqual(requestedProfileIds, ['p1'])
    assert.deepEqual(ranked, [
      '🇰🇷 韩国 proven unsampled',
      '🇹🇼 台湾 proven',
      '🇹🇼 台湾 solid-large',
      '🇺🇸 美国 clean-900',
      '🇺🇸 美国 fast-rtt',
      '🇯🇵 日本 slow-rtt',
      '🇯🇵 日本 noisy'
    ])
    assert.equal(logs.length, 1)
    assert.match(logs[0], /2 proven, 2 solid, 1 excluded as unstable/)
  })

  it('probeCursorThroughput returns primary speed directly and only falls back to control on zero-data failure', async () => {
    const calls: string[] = []
    // 低速主目标直接返回低速，不得借对照 CDN 绕过
    const slow = await runtime.probeCursorThroughput('tw-i0', async (_node, target) => {
      calls.push(target.host)
      return { kind: 'measured', kbps: 35 }
    })
    assert.deepEqual(slow, { kind: 'measured', kbps: 35 })
    assert.deepEqual(calls, ['dl.google.com'])

    // 仅在主目标零数据失败时测对照目标
    calls.length = 0
    const rescued = await runtime.probeCursorThroughput('us-fast', async (_node, target) => {
      calls.push(target.host)
      return target.host === 'dl.google.com' ? { kind: 'failed' } : { kind: 'measured', kbps: 480 }
    })
    assert.deepEqual(rescued, { kind: 'measured', kbps: 480 })
    assert.deepEqual(calls, ['dl.google.com', 'cdn.jsdelivr.net'])

    // 设施不可用直接透传 unavailable
    const unavailable = await runtime.probeCursorThroughput('n1', async () => ({
      kind: 'unavailable'
    }))
    assert.equal(unavailable.kind, 'unavailable')
  })

  it('merges live main provider and sparkle-fast delays first, and falls back to disk snapshot when live is empty', async () => {
    const tw = node('🇹🇼 台湾 01', 'tw1.example.com')
    const kr = node('🇰🇷 韩国 01', 'kr1.example.com', 'anytls')
    const fastProxies = [tw, kr]

    writeFileSync(
      path.join(profilesDir, FAST_NODE_PROVIDER_FILENAME),
      stringifyYaml({ proxies: fastProxies }),
      'utf8'
    )
    writeFileSync(
      path.join(dataDir, 'sparkle-fast-delays.json'),
      serializeSparkleFastDelaySnapshot(fastProxies, new Map([['🇹🇼 台湾 01', 85]])),
      'utf8'
    )

    // 1. 优先读主订阅 provider（包含未被 sparkle-fast 收录的商用节点），再用 sparkle-fast 补齐其余节点
    liveMainProxies = [
      {
        name: '🇹🇼 台湾 V1',
        alive: true,
        extra: {
          [CURSOR_DELAY_TEST_URL]: {
            alive: true,
            history: [{ time: '2026-12-14T00:00:00Z', delay: 48 }]
          }
        }
      },
      {
        name: '🇰🇷 韩国 01',
        alive: true,
        history: [{ time: '2026-12-14T00:00:00Z', delay: 72 }]
      }
    ]
    liveFastProxies = [
      {
        name: '🇰🇷 韩国 01',
        extra: {
          [AUTO_SELECT_DELAY_PROBE_URL]: {
            alive: true,
            history: [{ time: '2026-12-14T00:00:00Z', delay: 99 }]
          }
        }
      },
      {
        name: '🇯🇵 日本 01',
        extra: {
          [AUTO_SELECT_DELAY_PROBE_URL]: {
            alive: true,
            history: [{ time: '2026-12-14T00:00:00Z', delay: 65 }]
          }
        }
      }
    ]
    assert.deepEqual(
      await runtime.loadFastDelays('p1'),
      new Map([
        ['🇹🇼 台湾 V1', 48],
        ['🇰🇷 韩国 01', 72],
        ['🇯🇵 日本 01', 65]
      ])
    )

    // 2. 内存为空时回退磁盘快照
    liveMainProxies = []
    liveFastProxies = []
    assert.deepEqual(await runtime.loadFastDelays('p1'), new Map([['🇹🇼 台湾 01', 85]]))
  })

  it('classifies controller/provider outages as unavailable and mihomo 503/504 delay errors as node failure', () => {
    assert.equal(
      runtime.classifyCursorProbeError(new Error('connect ECONNREFUSED /tmp/sparkle.sock')),
      'unavailable'
    )
    assert.equal(runtime.classifyCursorProbeError({ message: 'resource not found' }), 'unavailable')
    assert.equal(
      runtime.classifyCursorProbeError(new ServiceAPIError('Unauthorized', { status: 401 })),
      'unavailable'
    )
    assert.equal(
      runtime.classifyCursorProbeError(new Error('mihomo delay probe slot wait timeout')),
      'unavailable'
    )

    // mihomo 单点延迟测试失败会返回 HTTP 503/504，必须判为节点失败而非设施不可用
    assert.equal(
      runtime.classifyCursorProbeError(
        new ServiceAPIError('An error occurred in the delay test', { status: 503 })
      ),
      'failed'
    )
    assert.equal(
      runtime.classifyCursorProbeError(new ServiceAPIError('Timeout', { status: 504 })),
      'failed'
    )
    assert.equal(
      runtime.classifyCursorProbeError({ message: 'An error occurred in the delay test' }),
      'failed'
    )
    assert.equal(runtime.classifyCursorProbeError({ message: 'Timeout' }), 'failed')
  })

  it('reuses preloaded evidence in rankPoolCandidates without invoking loadEvidence twice', async () => {
    let evidenceCalls = 0
    const catalog = catalogOf(node('🇹🇼 台湾 01', 'tw1.example.com'))
    const preloaded = new Map<string, NodeEvidence>([
      ['🇹🇼 台湾 01', { tier: 'proven', failureRate: 0, upperBound: 0.001, attempts: 5000 }]
    ])
    const ranked = await runtime.rankPoolCandidates(
      catalog,
      {
        loadDelays: async () => new Map([['🇹🇼 台湾 01', 60]]),
        loadEvidence: async () => {
          evidenceCalls += 1
          return new Map()
        },
        log: async () => undefined
      },
      preloaded
    )
    assert.deepEqual(ranked, ['🇹🇼 台湾 01'])
    assert.equal(evidenceCalls, 0)
  })

  it('defers building an empty pool when waitForDelays is set and delay coverage is below min threshold', async () => {
    const logs: string[] = []
    const records = Array.from({ length: 10 }, (_, idx) =>
      node(`node-${idx}`, `n${idx}.example.com`, idx === 0 ? 'hysteria2' : 'trojan')
    )
    const catalog = catalogOf(...records)
    const evidence = new Map<string, NodeEvidence>([
      ['node-0', { tier: 'unknown', failureRate: 0.002, upperBound: 0.0036, attempts: 6000 }]
    ])

    // 10 个节点要求至少覆盖 30% = 3 个样本；仅 2 个样本时继续等待，避免半盲抽
    const sparseDeps = {
      loadDelays: async () =>
        new Map<string, number>([
          ['node-1', 120],
          ['node-2', 150]
        ]),
      loadEvidence: async () => evidence,
      log: async (message: string) => {
        logs.push(message)
      }
    }
    assert.deepEqual(
      await runtime.rankPoolCandidates(catalog, sparseDeps, evidence, { waitForDelays: true }),
      []
    )
    assert.match(logs[0] ?? '', /waiting for initial delay samples \(2\/3\)/)

    // 覆盖达到 3/10 后立即放行排序
    const readyDeps = {
      ...sparseDeps,
      loadDelays: async () =>
        new Map<string, number>([
          ['node-1', 120],
          ['node-2', 150],
          ['node-3', 90]
        ])
    }
    assert.deepEqual(
      await runtime.rankPoolCandidates(catalog, readyDeps, evidence, { waitForDelays: true }),
      ['node-0', 'node-3', 'node-1', 'node-2']
    )

    // 超过等待窗口（waitForDelays=false）后即使 0 延迟样本也放行历史稳健节点兜底，永不饿死
    const emptyDeps = { ...sparseDeps, loadDelays: async () => new Map<string, number>() }
    assert.deepEqual(
      await runtime.rankPoolCandidates(catalog, emptyDeps, evidence, { waitForDelays: false }),
      ['node-0']
    )

    // 72h 强换 > SOLID_MAX_EVICTIONS_72H 的慢性频死节点即使 ub ≤ 0.5% 也不再视为 solid：无延迟时不偷渡进候选，日志亦不多报 solid
    const mixedLogs: string[] = []
    const mixedEvidence = new Map<string, NodeEvidence>([
      [
        'node-0',
        { tier: 'unknown', failureRate: 0.0007, upperBound: 0.001, attempts: 30_000, evictions72h: 3 }
      ],
      [
        'node-1',
        { tier: 'unknown', failureRate: 0.0012, upperBound: 0.0017, attempts: 20_000, evictions72h: 6 }
      ]
    ])
    const rankedMixed = await runtime.rankPoolCandidates(
      catalog,
      {
        loadDelays: async () => new Map([['node-0', 200]]),
        loadEvidence: async () => mixedEvidence,
        log: async (m) => {
          mixedLogs.push(m)
        }
      },
      mixedEvidence
    )
    assert.deepEqual(rankedMixed, ['node-0'])
    assert.deepEqual(mixedLogs, [
      'candidates ranked by stability: 0 proven, 1 solid, 0 excluded as unstable'
    ])
  })

  it('readProtectedCursorPoolMembers protects nodes carrying active Cursor streams and fails safe on API errors', async () => {
    const active = await runtime.readProtectedCursorPoolMembers({
      loadGroup: async () => ({
        now: poolNodeNameOf('台湾 02'),
        fixed: poolNodeNameOf('台湾 02')
      }),
      loadConnections: async () =>
        ({
          connections: [
            { chains: [poolNodeNameOf('日本 HY2'), CURSOR_DEDICATED_GROUP_NAME] },
            { chains: ['香港 01', '自动选择'] }
          ]
        }) as unknown as ControllerConnections
    })
    assert.deepEqual(active, new Set(['日本 HY2']))

    // /connections 报错时保守保护 now 与 fixed
    const fallback = await runtime.readProtectedCursorPoolMembers({
      loadGroup: async () => ({
        now: poolNodeNameOf('台湾 02'),
        fixed: poolNodeNameOf('日本 HY2')
      }),
      loadConnections: async () => {
        throw new Error('socket busy')
      }
    })
    assert.deepEqual(fallback, new Set(['台湾 02', '日本 HY2']))

    // 连分组详情都读不到时返回 undefined，由编排层 fail-safe 跳过淘汰
    const unreachable = await runtime.readProtectedCursorPoolMembers({
      loadGroup: async () => {
        throw new Error('ECONNREFUSED')
      },
      loadConnections: async () => ({ connections: [] }) as unknown as ControllerConnections
    })
    assert.equal(unreachable, undefined)
  })
})
