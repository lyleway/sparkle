import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { selectPoolCatalog } from './cursorStablePoolCore'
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

  it('keeps proven nodes even without delay samples, excludes HK and bad nodes, and ignores AutoSelect/Gemini caches', async () => {
    const catalog = catalogOf(
      node('🇭🇰 香港 01', 'hk1.example.com'),
      node('🇯🇵 日本 bad', 'jp1.example.com'),
      node('🇯🇵 日本 unknown', 'jp2.example.com'),
      node('🇹🇼 台湾 proven', 'tw1.example.com'),
      node('🇰🇷 韩国 proven unsampled', 'kr1.example.com', 'anytls'),
      node('🇯🇵 日本 unsampled unknown', 'jp3.example.com')
    )
    const logs: string[] = []
    const requestedProfileIds: string[] = []
    const ranked = await runtime.rankPoolCandidates(catalog, {
      getRegionPriority: async () => ['台湾', '日本', '韩国'],
      loadDelays: async (profileId) => {
        requestedProfileIds.push(profileId)
        return new Map([
          ['🇯🇵 日本 bad', 40],
          ['🇯🇵 日本 unknown', 60],
          ['🇹🇼 台湾 proven', 90]
        ])
      },
      loadEvidence: async () =>
        new Map<string, NodeEvidence>([
          ['🇯🇵 日本 bad', { tier: 'bad', failureRate: 0.04, attempts: 3000 }],
          ['🇹🇼 台湾 proven', { tier: 'proven', failureRate: 0.0003, attempts: 15_000 }],
          ['🇰🇷 韩国 proven unsampled', { tier: 'proven', failureRate: 0.0002, attempts: 20_000 }]
        ]),
      log: async (message) => {
        logs.push(message)
      }
    })

    assert.deepEqual(requestedProfileIds, ['p1'])
    assert.deepEqual(ranked.names, [
      '🇹🇼 台湾 proven',
      '🇰🇷 韩国 proven unsampled',
      '🇯🇵 日本 unknown'
    ])
    assert.deepEqual([...ranked.proven].sort(), ['🇰🇷 韩国 proven unsampled', '🇹🇼 台湾 proven'])
    assert.equal(logs.length, 1)
    assert.match(logs[0], /2 proven first, 1 excluded as unstable/)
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
})
