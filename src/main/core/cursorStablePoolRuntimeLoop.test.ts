import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { poolNodeNameOf } from './cursorStablePoolCore'
import type * as Runtime from './cursorStablePoolRuntime'
import { ServiceAPIError } from '../service/serviceErrors'

const makeProxy = (name: string, server: string): Record<string, unknown> => ({
  name,
  type: 'trojan',
  server,
  port: 443,
  password: 'secret'
})

interface MockProfileItem {
  id: string
  name: string
  type: 'remote' | 'local' | 'merge'
  extra?: { upload: number; download: number; total: number; expire: number }
  merge?: { sources: string[]; regions: string[]; dedicatedRegions: string[] }
}

const world = {
  root: '',
  dataDir: '',
  profilesDir: '',
  cursorBidiOptimize: true,
  configError: undefined as Error | undefined,
  currentProfile: 'p1',
  profileItems: [] as MockProfileItem[],
  profiles: new Map<string, { proxies?: Record<string, unknown>[] }>(),
  providerDelays: new Map<string, number>(),
  providersError: undefined as Error | undefined,
  proxiesResponse: {} as Record<string, { alive: boolean; history?: Array<{ delay: number }> }>,
  proxiesError: undefined as Error | undefined,
  leafDelay: new Map<string, number | Error>(),
  evidence: new Map<string, NodeEvidence>(),
  throughputKbps: 600,
  syncCalls: [] as string[],
  pinPollCalls: 0,
  logs: [] as string[],
  holdConfig: undefined as { promise: Promise<void>; release: () => void } | undefined
}

function resetWorld(): void {
  world.cursorBidiOptimize = true
  world.configError = undefined
  world.currentProfile = 'p1'
  world.profileItems = [{ id: 'p1', name: '主力订阅', type: 'remote' }]
  world.profiles = new Map([
    [
      'p1',
      {
        proxies: [
          makeProxy('日本 01', '1.1.1.1'),
          makeProxy('日本 02', '2.2.2.2'),
          makeProxy('韩国 01', '3.3.3.3'),
          makeProxy('美国 01', '4.4.4.4'),
          makeProxy('新加坡 01', '5.5.5.5')
        ]
      }
    ]
  ])
  world.providerDelays = new Map([
    ['日本 01', 40],
    ['日本 02', 50],
    ['韩国 01', 60],
    ['美国 01', 70],
    ['新加坡 01', 80]
  ])
  world.providersError = undefined
  world.proxiesResponse = {}
  world.proxiesError = undefined
  world.leafDelay = new Map([
    ['日本 01', 42],
    ['日本 02', 52],
    ['韩国 01', 62],
    ['美国 01', 72],
    ['新加坡 01', 82]
  ])
  world.evidence = new Map()
  world.throughputKbps = 600
  world.syncCalls = []
  world.pinPollCalls = 0
  world.logs = []
  world.holdConfig = undefined
  rmSync(world.dataDir, { recursive: true, force: true })
  rmSync(world.profilesDir, { recursive: true, force: true })
  mkdirSync(world.dataDir, { recursive: true })
  mkdirSync(world.profilesDir, { recursive: true })
}

describe('cursorStablePoolRuntime maintenance loop', () => {
  let runtime: typeof Runtime

  before(() => {
    world.root = mkdtempSync(path.join(tmpdir(), 'sparkle-pool-loop-'))
    world.dataDir = path.join(world.root, 'data')
    world.profilesDir = path.join(world.root, 'profiles')
    mkdirSync(world.dataDir, { recursive: true })
    mkdirSync(world.profilesDir, { recursive: true })

    mock.module('../utils/dirs', {
      exports: {
        dataDir: () => world.dataDir,
        profilesDir: () => world.profilesDir,
        logDir: () => path.join(world.root, 'logs'),
        mihomoWorkDir: () => path.join(world.root, 'work')
      }
    })
    mock.module('../config', {
      exports: {
        getAppConfig: async () => {
          if (world.holdConfig) {
            await world.holdConfig.promise
          }
          if (world.configError) {
            throw world.configError
          }
          return { cursorBidiOptimize: world.cursorBidiOptimize }
        },
        getProfileConfig: async () => ({
          current: world.currentProfile,
          items: world.profileItems
        }),
        getProfile: async (id: string) => {
          const found = world.profiles.get(id)
          if (!found) {
            throw new Error(`missing profile ${id}`)
          }
          return found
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
    mock.module('./overrideProfile', {
      exports: {
        overrideProfile: async (_id: string, profile: Record<string, unknown>) => profile
      }
    })
    mock.module('./cursorNodeEvidenceStore', {
      exports: {
        refreshCursorNodeEvidence: async () => world.evidence,
        getCachedCursorNodeEvidence: () => world.evidence,
        getCursorEvidenceEndpointIndex: () => undefined,
        registerCursorEvidenceEndpointIndexLoader: () => undefined,
        recordLiveProxyOutageEpisode: () => false,
        setCursorEvidenceEndpointIndex: () => undefined
      }
    })
    mock.module('./cursorStablePoolDns', {
      exports: {
        resolvePoolServerDomains: async () => new Map<string, readonly string[]>()
      }
    })
    mock.module('./cursorStablePoolPinRuntime', {
      exports: {
        pollStablePoolPinNow: async () => {
          world.pinPollCalls += 1
        }
      }
    })
    mock.module('./runtimeConfigSync', {
      exports: {
        regenerateAndSyncProfile: async (profileId: string) => {
          world.syncCalls.push(profileId)
        }
      }
    })
    mock.module('./sparkleThroughputProbe', {
      exports: {
        GOOGLE_TARGET: { host: 'dl.google.com', path: '/g', bytes: 131_072 },
        CONTROL_TARGET: { host: 'cdn.jsdelivr.net', path: '/c', bytes: 131_072 },
        measureNodeThroughput: async () => ({ kind: 'measured', kbps: world.throughputKbps })
      }
    })
    mock.module('./mihomoApi', {
      exports: {
        mihomoProxies: async () => {
          if (world.proxiesError) {
            throw world.proxiesError
          }
          return { proxies: world.proxiesResponse }
        },
        mihomoProxyProviders: async () => {
          if (world.providersError) {
            throw world.providersError
          }
          return {
            providers: {
              [world.currentProfile]: {
                proxies: Array.from(world.providerDelays.entries()).map(([name, delay]) => ({
                  name,
                  alive: true,
                  extra: {
                    [CURSOR_DELAY_TEST_URL]: {
                      alive: true,
                      history: [{ time: '2026-12-17T00:00:00Z', delay }]
                    }
                  }
                }))
              }
            }
          }
        },
        mihomoGroupDetail: async () => ({ type: 'Fallback', now: '', all: [] }),
        mihomoGetConnections: async () => ({ connections: [] }),
        mihomoChangeProxy: async () => true,
        mihomoUnfixedProxy: async () => ({}),
        mihomoProxyDelay: async (poolName: string) => {
          const entry = world.proxiesResponse[poolName]
          if (entry && entry.alive === false) {
            return { delay: 0 }
          }
          return { delay: entry?.history?.[0]?.delay ?? 50 }
        },
        mihomoProviderLeafDelay: async (_provider: string, node: string) => {
          const val = world.leafDelay.get(node)
          if (val instanceof Error) {
            throw val
          }
          return { delay: val ?? 0 }
        },
        subscribeMihomoAlerts: () => undefined
      }
    })

    delete require.cache[require.resolve('./cursorStablePoolRuntime')]
    runtime = require('./cursorStablePoolRuntime') as typeof Runtime
  })

  after(() => {
    rmSync(world.root, { recursive: true, force: true })
  })

  beforeEach(() => {
    resetWorld()
  })

  it('builds a new pool end-to-end, probes candidates (handling slow/zero/failed probes), syncs profile, and polls pin', async () => {
    world.profiles.set('p1', {
      proxies: [
        makeProxy('零延迟', '10.0.0.1'),
        makeProxy('失败节点', '10.0.0.2'),
        makeProxy('慢速节点', '10.0.0.3'),
        makeProxy('日本 01', '1.1.1.1'),
        makeProxy('日本 02', '2.2.2.2'),
        makeProxy('韩国 01', '3.3.3.3'),
        makeProxy('美国 01', '4.4.4.4'),
        makeProxy('新加坡 01', '5.5.5.5')
      ]
    })
    world.providerDelays = new Map([
      ['零延迟', 10],
      ['失败节点', 20],
      ['慢速节点', 30],
      ['日本 01', 40],
      ['日本 02', 50],
      ['韩国 01', 60],
      ['美国 01', 70],
      ['新加坡 01', 80]
    ])
    world.leafDelay = new Map<string, number | Error>([
      ['零延迟', 0],
      ['失败节点', new ServiceAPIError('delay timeout', { status: 504 })],
      ['慢速节点', 2500],
      ['日本 01', 42],
      ['日本 02', 52],
      ['韩国 01', 62],
      ['美国 01', 72],
      ['新加坡 01', 82]
    ])

    await runtime.runCursorStablePoolMaintenance()

    assert.deepEqual(world.syncCalls, ['p1'])
    assert.equal(world.pinPollCalls, 2)
    const combinedLogs = world.logs.join('\n')
    assert.match(combinedLogs, /skipped 零延迟 \(api2\.cursor\.sh probe returned no delay\)/)
    assert.match(combinedLogs, /skipped 失败节点 \(api2\.cursor\.sh probe failed\)/)
    assert.match(combinedLogs, /deferred 慢速节点/)

    // 下一轮检查 liveness：池成员出现单次判死（hasPendingDeadCheck），再恢复存活（clearDeadRecheck）
    world.proxiesResponse = {
      [poolNodeNameOf('日本 01')]: { alive: false, history: [{ delay: 0 }] },
      [poolNodeNameOf('日本 02')]: { alive: true, history: [{ delay: 50 }] },
      [poolNodeNameOf('韩国 01')]: { alive: true, history: [{ delay: 60 }] },
      [poolNodeNameOf('美国 01')]: { alive: true, history: [{ delay: 70 }] },
      [poolNodeNameOf('新加坡 01')]: { alive: true, history: [{ delay: 80 }] }
    }
    await runtime.runCursorStablePoolMaintenance()

    world.proxiesResponse[poolNodeNameOf('日本 01')] = { alive: true, history: [{ delay: 45 }] }
    await runtime.runCursorStablePoolMaintenance()
  })

  it('handles disabled flag, default profile, unavailable probe/controller, low-quota subscriptions, concurrency, and errors', async () => {
    // 1. cursorBidiOptimize === false 直接跳过
    world.cursorBidiOptimize = false
    await runtime.runCursorStablePoolMaintenance()
    assert.equal(world.syncCalls.length, 0)

    // 2. current === 'default' 直接跳过
    world.cursorBidiOptimize = true
    world.currentProfile = 'default'
    await runtime.runCursorStablePoolMaintenance()
    assert.equal(world.syncCalls.length, 0)

    // 3. 合并订阅过滤低余量订阅，且全部低余量时兜底保留防空池
    world.currentProfile = 'merge1'
    world.profileItems = [
      {
        id: 'merge1',
        name: '合集',
        type: 'merge',
        merge: { sources: ['s1', 's-missing'], regions: ['日本'], dedicatedRegions: [] }
      },
      {
        id: 's1',
        name: '即将到期订阅',
        type: 'remote',
        extra: { upload: 99, download: 0, total: 100, expire: Math.floor(Date.now() / 1000) - 60 }
      },
      {
        id: 's-missing',
        name: '已删除源文件',
        type: 'remote'
      }
    ]
    world.profiles.set('merge1', { proxies: [makeProxy('日本 01', '1.1.1.1')] })
    world.profiles.set('s1', { proxies: [makeProxy('日本 01', '1.1.1.1')] })
    // 同时覆盖 providersError + proxiesError + unavailable 探针路径
    world.providersError = new Error('controller down')
    world.proxiesError = new Error('controller down')
    world.leafDelay.set('日本 01', new Error('connect ECONNREFUSED /tmp/sparkle.sock'))
    await runtime.runCursorStablePoolMaintenance()
    assert.match(world.logs.join('\n'), /all subscriptions are low-quota or expiring/)

    // 4. loadFastDelays 报错且无磁盘快照时返回空 Map
    assert.deepEqual(await runtime.loadFastDelays('merge1'), new Map())

    // 5. 并发防重入 + 顶层异常捕获记录 maintenance failed 且不抛出
    let releaseHold = (): void => undefined
    world.holdConfig = {
      promise: new Promise<void>((resolve) => {
        releaseHold = resolve
      }),
      release: releaseHold
    }
    const first = runtime.runCursorStablePoolMaintenance()
    const second = runtime.runCursorStablePoolMaintenance()
    releaseHold()
    await Promise.all([first, second])
    world.holdConfig = undefined

    world.logs = []
    world.configError = new Error('disk config broken')
    await runtime.runCursorStablePoolMaintenance()
    assert.match(world.logs.join('\n'), /maintenance failed: disk config broken/)
    world.configError = undefined

    // 6. readProtectedCursorPoolMembers 覆盖默认三组路径与自定义 loadGroups 路径
    const protectedSet = await runtime.readProtectedCursorPoolMembers()
    assert.deepEqual(protectedSet, new Set())
    const viaLoadGroups = await runtime.readProtectedCursorPoolMembers({
      loadGroups: async () => [{ now: poolNodeNameOf('日本 01') }]
    })
    assert.deepEqual(viaLoadGroups, new Set(['日本 01']))

    // 7. startCursorStablePoolLoop 幂等调用不抛错
    runtime.startCursorStablePoolLoop()
    runtime.startCursorStablePoolLoop()
  })
})
