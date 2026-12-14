import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { selectPoolCatalog } from './cursorStablePoolCore'
import type { PoolCatalog } from './cursorStablePoolMaintainer'
import type * as Runtime from './cursorStablePoolRuntime'
import { AUTO_SELECT_DELAY_PROBE_URL } from './defaultAutoSwitchProxy'
import { serializeSparkleFastDelaySnapshot } from './sparkleFastDelaySnapshotCore'
import { FAST_NODE_PROVIDER_FILENAME, FAST_NODE_PROVIDER_ID } from './sparkleFastProviderCore'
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
  let liveFastProxies: Array<{
    name: string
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
              [FAST_NODE_PROVIDER_ID]: { proxies: liveFastProxies }
            }
          }
        },
        mihomoGroupDetail: async () => ({ type: 'Fallback', now: '', all: [] }),
        mihomoChangeProxy: async () => true,
        mihomoUnfixedProxy: async () => ({}),
        mihomoProxyDelay: async () => ({ delay: 0 })
      }
    })

    delete require.cache[require.resolve('./cursorStablePoolRuntime')]
    runtime = require('./cursorStablePoolRuntime') as typeof Runtime
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    liveFastProxies = []
    providerError = undefined
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(profilesDir, { recursive: true, force: true })
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(profilesDir, { recursive: true })
  })

  it('filters to delayed, non-sunk, non-blocked nodes and places proven ahead while dropping bad', async () => {
    const catalog = catalogOf(
      node('🇭🇰 香港 01', 'hk1.example.com'),
      node('🇯🇵 日本 bad', 'jp1.example.com'),
      node('🇯🇵 日本 unknown', 'jp2.example.com'),
      node('🇹🇼 台湾 proven', 'tw1.example.com'),
      node('🇰🇷 韩国 proven', 'kr1.example.com', 'anytls'),
      node('🇹🇼 台湾 sunk', 'tw2.example.com'),
      node('🇹🇼 台湾 blocked', 'tw3.example.com'),
      node('🇯🇵 日本 unsampled', 'jp3.example.com')
    )
    const logs: string[] = []
    const ranked = await runtime.rankPoolCandidates(catalog, {
      getRegionPriority: async () => ['台湾', '日本', '韩国'],
      loadDelays: async () =>
        new Map([
          ['🇯🇵 日本 bad', 40],
          ['🇯🇵 日本 unknown', 60],
          ['🇹🇼 台湾 proven', 90],
          ['🇰🇷 韩国 proven', 110],
          ['🇹🇼 台湾 sunk', 50],
          ['🇹🇼 台湾 blocked', 55]
        ]),
      loadExclusions: async () => ({
        sunkNodeNames: new Set(['🇹🇼 台湾 sunk']),
        blockedNodeNames: new Set(['🇹🇼 台湾 blocked'])
      }),
      loadEvidence: async () =>
        new Map<string, NodeEvidence>([
          ['🇯🇵 日本 bad', { tier: 'bad', failureRate: 0.04, attempts: 3000 }],
          ['🇹🇼 台湾 proven', { tier: 'proven', failureRate: 0.0003, attempts: 15_000 }],
          ['🇰🇷 韩国 proven', { tier: 'proven', failureRate: 0.0002, attempts: 20_000 }]
        ]),
      log: async (message) => {
        logs.push(message)
      }
    })

    assert.deepEqual(ranked.names, ['🇹🇼 台湾 proven', '🇰🇷 韩国 proven', '🇯🇵 日本 unknown'])
    assert.deepEqual([...ranked.proven].sort(), ['🇰🇷 韩国 proven', '🇹🇼 台湾 proven'])
    assert.equal(logs.length, 1)
    assert.match(logs[0], /2 proven first, 1 excluded as unstable/)
  })

  it('reads live sparkle-fast provider delays first, and falls back to disk snapshot verified against sparkle-fast-proxies.yaml', async () => {
    const tw = node('🇹🇼 台湾 01', 'tw1.example.com')
    const kr = node('🇰🇷 韩国 01', 'kr1.example.com', 'anytls')
    const fastProxies = [tw, kr]

    // 磁盘快照按 sparkle-fast-proxies.yaml（不含香港节点）算指纹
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

    // 1. 内存实时样本存在时优先用内存（即使磁盘快照缺韩国节点也能读到）
    liveFastProxies = [
      {
        name: '🇰🇷 韩国 01',
        extra: {
          [AUTO_SELECT_DELAY_PROBE_URL]: {
            alive: true,
            history: [{ time: '2026-12-14T00:00:00Z', delay: 65 }]
          }
        }
      }
    ]
    assert.deepEqual(await runtime.loadFastDelays(), new Map([['🇰🇷 韩国 01', 65]]))

    // 2. 内存为空时回退磁盘快照，且按 sparkle-fast-proxies.yaml 对齐指纹（不会因为订阅另有香港节点而归零）
    liveFastProxies = []
    assert.deepEqual(await runtime.loadFastDelays(), new Map([['🇹🇼 台湾 01', 85]]))
  })
})
