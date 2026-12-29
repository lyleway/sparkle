import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, before, describe, it, mock } from 'node:test'
import {
  createCursorClientDisconnectGuard,
  DISCONNECT_CROSS_GROUP_WINDOW_MS,
  DISCONNECT_LONE_DIAG_COOLDOWN_MS
} from './cursorClientDisconnectGuardCore'
import { discoverCursorClientLogs, type MoltenDaemonCacheEntry } from './cursorClientLogDiscovery'
import {
  isolatedCursorDaemonLogCandidates,
  parseCursorMoltenCorroborationAtMs
} from './cursorClientLogParse'
import {
  groupFromCursorH2Home,
  H2_DIAG_MAX_AGE_MS,
  parseCursorH2CloseDiag
} from './cursorH2CloseDiagCore'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { parseCursorAppLogLine } from './cursorNodeEvidenceParse'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import {
  hasPotentialUnoccupiedTarget,
  planCursorPoolPinDedup,
  type GroupPinSnapshot
} from './cursorStablePoolCollisionCore'
import { injectCursorStablePool, poolNodeNameOf } from './cursorStablePoolCore'
import {
  createCursorPoolHealthTracker,
  sortPoolMembersByEvidence
} from './cursorStablePoolHealthCore'
import type * as DisconnectRuntime from './cursorStablePoolHealthDisconnect'
import type * as HealthProbe from './cursorStablePoolHealthProbe'
import { collectUdpProxyNodeNames, isUdpTransportProxy } from './proxyTransportCore'
import {
  getUdpProxyNodeNamesSnapshot,
  isUdpProxyNodeName,
  registerUdpProxyNodeNamesListener,
  setUdpProxyNodeNames
} from './proxyTransportHealthView'

let disconnectMod: typeof DisconnectRuntime
let probeMod: typeof HealthProbe

before(() => {
  mock.module('../utils/dirs', {
    exports: {
      dataDir: () => path.join(os.tmpdir(), 'sparkle-l3-dirs', 'data'),
      logDir: () => path.join(os.tmpdir(), 'sparkle-l3-dirs', 'logs')
    }
  })
  mock.module('../config', {
    exports: {
      getAppConfig: async () => ({ cursorBidiOptimize: true })
    }
  })
  mock.module('./mihomoApi', {
    exports: {
      mihomoGroupDetail: async () => ({ type: 'Selector', now: '', all: [] }),
      mihomoProxyDelay: async () => ({ delay: 50 })
    }
  })
  mock.module('./systemPowerGuard', {
    exports: {
      isSystemPowerReady: () => true,
      getSystemPowerEpoch: () => 1,
      isPowerEpochStillValid: () => true
    }
  })
  disconnectMod = require('./cursorStablePoolHealthDisconnect') as typeof DisconnectRuntime
  probeMod = require('./cursorStablePoolHealthProbe') as typeof HealthProbe
})

function evidenceOf(tier: NodeEvidence['tier'], upperBound: number): NodeEvidence {
  return {
    attempts: 100,
    failureRate: tier === 'bad' ? 0.05 : 0.001,
    upperBound,
    tier
  }
}

describe('Layer 1: TCP strictly preferred over UDP in Cursor stable pool', () => {
  afterEach(() => {
    registerUdpProxyNodeNamesListener(undefined)
    setUdpProxyNodeNames(undefined)
  })

  it('collects UDP/QUIC proxy names and exposes them via zero-dep proxyTransportHealthView', () => {
    let notified = 0
    registerUdpProxyNodeNamesListener(() => {
      notified += 1
    })
    const udp = collectUdpProxyNodeNames([
      { name: '日本JP-A', type: 'vless', server: 'jp.example.com' },
      { name: '🇮🇩 印度尼西亚 01', type: 'hysteria2', server: 'id.quic.example.com' },
      { name: '韩国KR-TUIC', type: 'tuic', server: 'kr.quic.example.com' },
      { name: '新加坡-SS-UDP转发', type: 'ss', udp: true, server: 'sg.example.com' },
      { name: '美西-QUIC网络', type: 'vmess', network: 'quic', server: 'us.example.com' },
      null,
      { type: 'hysteria2' }
    ])
    assert.deepEqual([...udp].sort(), ['🇮🇩 印度尼西亚 01', '美西-QUIC网络', '韩国KR-TUIC'].sort())
    setUdpProxyNodeNames(udp)
    setUdpProxyNodeNames(new Set(udp))
    assert.equal(notified, 1)
    assert.equal(isUdpProxyNodeName('🇮🇩 印度尼西亚 01'), true)
    assert.equal(isUdpProxyNodeName('新加坡-SS-UDP转发'), false)
    assert.equal(isUdpProxyNodeName(''), false)
    assert.equal(isUdpTransportProxy('hysteria2'), true)
    assert.equal(isUdpTransportProxy('vless'), false)
    assert.equal(getUdpProxyNodeNamesSnapshot().size, 3)
  })

  it('injectCursorStablePool stably partitions TCP ahead of UDP and keeps UDP strictly at the tail of every group', () => {
    const makeProfile = () =>
      ({
        proxies: [],
        'proxy-groups': [
          { name: CURSOR_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] },
          { name: CURSOR_LATEST_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] },
          { name: CURSOR_3_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] }
        ]
      }) as unknown as MihomoConfig

    // 1) Normal 5 TCP + 1 UDP pool (exact production shape): UDP must sit at index [5] in ALL 3 groups (never rotated to [1])
    const profile51 = makeProfile()
    const members51 = [
      { name: '🇵🇭 菲律宾 01', type: 'hysteria2', server: 'ph.quic.example.com', port: 28016 },
      { name: '新加坡-优化2-GPT', type: 'vmess', server: 'sg2.example.com', port: 443 },
      { name: '🇸🇬 新加坡 02', type: 'anytls', server: 'sg02.example.com', port: 443 },
      { name: '日本JP-A', type: 'anytls', server: 'jp.example.com', port: 443 },
      { name: '🇯🇵 日本 02', type: 'anytls', server: 'jp02.example.com', port: 443 },
      { name: '日本-优化3', type: 'vmess', server: 'jp3.example.com', port: 443 }
    ]
    const injected51 = injectCursorStablePool(profile51, members51)
    const udpPoolName = poolNodeNameOf('🇵🇭 菲律宾 01')
    assert.equal(injected51[injected51.length - 1], udpPoolName)
    const groups51 = profile51['proxy-groups'] as Array<{ name: string; proxies: string[] }>
    assert.equal(new Set(groups51.map((g) => g.proxies[0])).size, 3)
    for (const g of groups51) {
      assert.equal(g.proxies.length, 6)
      assert.equal(new Set(g.proxies).size, 6)
      assert.equal(
        g.proxies[5],
        udpPoolName,
        `${g.name} must keep UDP strictly at tail index [5], got ${JSON.stringify(g.proxies)}`
      )
    }

    // 2) 4 TCP + 2 UDP: all 4 TCP strictly precede both UDP nodes in every group, and the 2 UDP nodes stagger
    const profile42 = makeProfile()
    const members42 = [
      { name: 'UDP-1', type: 'hysteria2', server: 'u1.example.com', port: 443 },
      { name: 'TCP-1', type: 'trojan', server: 't1.example.com', port: 443 },
      { name: 'TCP-2', type: 'vless', server: 't2.example.com', port: 443 },
      { name: 'UDP-2', type: 'tuic', server: 'u2.example.com', port: 443 },
      { name: 'TCP-3', type: 'ss', server: 't3.example.com', port: 443 },
      { name: 'TCP-4', type: 'anytls', server: 't4.example.com', port: 443 }
    ]
    injectCursorStablePool(profile42, members42)
    const udpSet42 = new Set([poolNodeNameOf('UDP-1'), poolNodeNameOf('UDP-2')])
    for (const g of profile42['proxy-groups'] as Array<{ name: string; proxies: string[] }>) {
      assert.equal(g.proxies.length, 6)
      assert.ok(g.proxies.slice(0, 4).every((n) => !udpSet42.has(n)))
      assert.ok(g.proxies.slice(4).every((n) => udpSet42.has(n)))
    }

    // 3) Degraded 2 TCP + 2 UDP (<3 TCP): distinct cold-start primaries (no collision) & non-primary TCPs still precede UDPs
    const profile22 = makeProfile()
    const members22 = [
      { name: 'UDP-1', type: 'hysteria2', server: 'u1.example.com', port: 443 },
      { name: 'TCP-1', type: 'vless', server: 't1.example.com', port: 443 },
      { name: 'TCP-2', type: 'anytls', server: 't2.example.com', port: 443 },
      { name: 'UDP-2', type: 'tuic', server: 'u2.example.com', port: 443 }
    ]
    injectCursorStablePool(profile22, members22)
    const groups22 = profile22['proxy-groups'] as Array<{ name: string; proxies: string[] }>
    assert.deepEqual(
      groups22.map((g) => g.proxies[0]),
      [poolNodeNameOf('TCP-1'), poolNodeNameOf('TCP-2'), poolNodeNameOf('UDP-1')]
    )
    assert.deepEqual(groups22[2].proxies, [
      poolNodeNameOf('UDP-1'),
      poolNodeNameOf('TCP-1'),
      poolNodeNameOf('TCP-2'),
      poolNodeNameOf('UDP-2')
    ])

    // 4) Pure UDP (0 TCP + 4 UDP): falls back cleanly with distinct staggered primaries and standbys
    const profile04 = makeProfile()
    const members04 = [
      { name: 'UDP-1', type: 'hysteria2', server: 'u1.example.com', port: 443 },
      { name: 'UDP-2', type: 'hysteria2', server: 'u2.example.com', port: 443 },
      { name: 'UDP-3', type: 'tuic', server: 'u3.example.com', port: 443 },
      { name: 'UDP-4', type: 'wireguard', server: 'u4.example.com', port: 443 }
    ]
    injectCursorStablePool(profile04, members04)
    const groups04 = profile04['proxy-groups'] as Array<{ name: string; proxies: string[] }>
    assert.equal(new Set(groups04.map((g) => g.proxies[0])).size, 3)
    for (const g of groups04) {
      assert.equal(new Set(g.proxies).size, 4)
    }
  })

  it('sortPoolMembersByEvidence and pickReplacements rank Healthy TCP > Healthy UDP > Bad TCP > Bad UDP', () => {
    const udpNames = new Set(['UDP-Good', 'UDP-Bad'])
    const isUdp = (name: string): boolean => udpNames.has(name)
    const evidence = new Map<string, NodeEvidence>([
      ['UDP-Good', evidenceOf('proven', 0.001)],
      ['TCP-Unknown', evidenceOf('unknown', 0.01)],
      ['TCP-Proven', evidenceOf('proven', 0.002)],
      ['TCP-Bad', evidenceOf('bad', 0.2)],
      ['UDP-Bad', evidenceOf('bad', 0.15)]
    ])
    const all = ['UDP-Bad', 'UDP-Good', 'TCP-Bad', 'TCP-Unknown', 'TCP-Proven'].map(poolNodeNameOf)
    const sorted = sortPoolMembersByEvidence(all, evidence, isUdp)
    assert.deepEqual(sorted, [
      poolNodeNameOf('TCP-Proven'),
      poolNodeNameOf('TCP-Unknown'),
      poolNodeNameOf('UDP-Good'),
      poolNodeNameOf('TCP-Bad'),
      poolNodeNameOf('UDP-Bad')
    ])

    // Even with empty evidence, TCP still precedes UDP deterministically
    const sortedEmpty = sortPoolMembersByEvidence(
      [poolNodeNameOf('UDP-Good'), poolNodeNameOf('TCP-Unknown')],
      undefined,
      isUdp
    )
    assert.deepEqual(sortedEmpty, [poolNodeNameOf('TCP-Unknown'), poolNodeNameOf('UDP-Good')])

    const tracker = createCursorPoolHealthTracker()
    const picked = tracker.pickReplacements(
      all,
      poolNodeNameOf('TCP-Proven'),
      1_000_000,
      new Set([poolNodeNameOf('UDP-Good')]),
      new Set(['TCP-Bad', 'UDP-Bad']),
      evidence,
      isUdp
    )
    assert.equal(picked[0], poolNodeNameOf('TCP-Unknown'))
    assert.equal(picked[1], poolNodeNameOf('UDP-Good'))
  })

  it('planCursorPoolPinDedup migrates active UDP group to unoccupied healthy TCP without oscillation or collision', () => {
    const TCP1 = poolNodeNameOf('日本JP-A')
    const TCP2 = poolNodeNameOf('新加坡-优化1')
    const TCP3 = poolNodeNameOf('新加坡-优化2-GPT')
    const UDP1 = poolNodeNameOf('🇮🇩 印度尼西亚 01')
    const all = [TCP1, TCP2, TCP3, UDP1]
    const isUdp = (node: string): boolean => node === UDP1
    const isAvoided = (): boolean => false

    const snaps: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: TCP1, all, sinceMs: 1000 },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: TCP2, all, sinceMs: 2000 },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: UDP1, all, sinceMs: 3000 }
    ]
    assert.equal(hasPotentialUnoccupiedTarget(snaps, isAvoided, isUdp), true)
    const moves = planCursorPoolPinDedup(snaps, () => true, undefined, { isAvoided, isUdp })
    assert.deepEqual(moves, [
      { group: CURSOR_3_DEDICATED_GROUP_NAME, from: UDP1, to: TCP3, reason: 'prefer-tcp' }
    ])

    // Steady state after migration: zero moves and zero probes
    const afterSnaps: GroupPinSnapshot[] = [
      snaps[0],
      snaps[1],
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: TCP3, all, sinceMs: 4000 }
    ]
    assert.equal(hasPotentialUnoccupiedTarget(afterSnaps, isAvoided, isUdp), false)
    assert.deepEqual(planCursorPoolPinDedup(afterSnaps, () => true, undefined, { isAvoided, isUdp }), [])

    // When all healthy TCP seats are occupied (only 2 TCP + 1 UDP), never collide with sibling groups
    const tightAll = [TCP1, TCP2, UDP1]
    const tightSnaps: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: TCP1, all: tightAll, sinceMs: 1000 },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: TCP2, all: tightAll, sinceMs: 2000 },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: UDP1, all: tightAll, sinceMs: 3000 }
    ]
    assert.equal(hasPotentialUnoccupiedTarget(tightSnaps, isAvoided, isUdp), false)
    assert.deepEqual(planCursorPoolPinDedup(tightSnaps, () => true, undefined, { isAvoided, isUdp }), [])

    // App log parser treats `prefer tcp over udp` as non-penalizing pool-pin (switched: true)
    const parsed = parseCursorAppLogLine(
      '2026-12-28T03:00:00.000Z [CursorStablePool]: [🎯 Cursor 3 专用] rebalanced 🇮🇩 印度尼西亚 01 -> 新加坡-优化2-GPT (prefer tcp over udp)'
    )
    assert.deepEqual(parsed, {
      kind: 'pool-pin',
      atMs: Date.parse('2026-12-28T03:00:00.000Z'),
      node: '新加坡-优化2-GPT',
      switched: true,
      group: CURSOR_3_DEDICATED_GROUP_NAME
    })
  })
})

describe('Layer 2: Cursor3 rotated daemon.log discovery + single-turn blackout corroboration', () => {
  afterEach(() => {
    disconnectMod.stopClientDisconnectGuard()
  })

  it('discovers isolated home .grok/.cursor daemon.log even after molten.log rotated past spawn line', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sparkle-l2-daemon-'))
    try {
      const appDataRoot = path.join(root, 'AppSupport')
      const fakeHome = path.join(root, 'Home')
      const moltenDir = path.join(appDataRoot, 'Cursor3-data', 'molten', 'logs')
      const daemonDir = path.join(fakeHome, '.cursor3', '.grok', 'agent-host-daemon')
      await mkdir(moltenDir, { recursive: true })
      await mkdir(daemonDir, { recursive: true })

      const moltenPath = path.join(moltenDir, 'molten.log')
      const daemonPath = path.join(daemonDir, 'daemon.log')
      await writeFile(moltenPath, '2026-12-28T02:54:46.364Z [engine] warn [sync] rotated log without spawn line\n')
      await writeFile(daemonPath, '2026-12-28T02:54:54.741Z [warning] [AGENT_ERROR_DIAGNOSTICS]\n')

      const nowMs = Date.parse('2026-12-28T02:55:00.000Z')
      await utimes(moltenPath, new Date(nowMs), new Date(nowMs))
      await utimes(daemonPath, new Date(nowMs), new Date(nowMs))

      assert.equal(isolatedCursorDaemonLogCandidates('Cursor3-data', fakeHome).includes(daemonPath), true)
      assert.deepEqual(isolatedCursorDaemonLogCandidates('OtherApp', fakeHome), [])

      const cache = new Map<string, MoltenDaemonCacheEntry>()
      const withoutHome = await discoverCursorClientLogs(appDataRoot, nowMs, 600_000, cache)
      assert.equal(withoutHome.some((f) => f.filePath === daemonPath), false)

      const withHome = await discoverCursorClientLogs(
        appDataRoot,
        nowMs,
        600_000,
        cache,
        undefined,
        undefined,
        undefined,
        fakeHome
      )
      assert.equal(withHome.filter((f) => f.filePath === path.resolve(daemonPath)).length, 1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('detects H2 multi-session collapse within ±15s while suppressing cross-group collapses within ±30s', () => {
    const t0 = Date.parse('2026-12-28T02:54:54.741Z')
    const lines = [
      JSON.stringify({
        ts: t0 - 8_377,
        pid: 1001,
        home: '.cursor3',
        event: 'session_error',
        sawGoaway: false,
        ageMs: 143_000
      }),
      JSON.stringify({
        ts: t0 + 42,
        pid: 1001,
        home: '.cursor3',
        event: 'session_error',
        sawGoaway: false,
        ageMs: 151_000
      }),
      JSON.stringify({
        ts: t0 + 1_630,
        pid: 1002,
        home: '.cursor3',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: false,
        ageMs: 4_055_000
      })
    ]
    const idx = parseCursorH2CloseDiag(lines.join('\n'), 'yululiu')
    assert.equal(H2_DIAG_MAX_AGE_MS > 0, true)
    assert.equal(groupFromCursorH2Home('.cursor3', 'yululiu'), CURSOR_3_DEDICATED_GROUP_NAME)
    assert.equal(idx.isAbruptFinAt(CURSOR_3_DEDICATED_GROUP_NAME, t0 + 1_630), true)
    assert.equal(idx.hasMultiSessionCollapseAt(CURSOR_3_DEDICATED_GROUP_NAME, t0), true)
    assert.equal(idx.hasMultiSessionCollapseAt(CURSOR_DEDICATED_GROUP_NAME, t0), false)

    // Same-timestamp different-pid collapses count as 2 distinct sessions
    const sameTsIdx = parseCursorH2CloseDiag(
      [
        JSON.stringify({ ts: t0, pid: 1001, home: '.cursor3', event: 'session_error', sawGoaway: false, ageMs: 90_000 }),
        JSON.stringify({ ts: t0 + 10, pid: 1002, home: '.cursor3', event: 'session_error', sawGoaway: false, ageMs: 90_000 })
      ].join('\n'),
      'yululiu'
    )
    assert.equal(sameTsIdx.hasMultiSessionCollapseAt(CURSOR_3_DEDICATED_GROUP_NAME, t0), true)

    // Cross-group collapse within ±30s suppresses single-node verdict
    const crossLines = [
      ...lines,
      JSON.stringify({
        ts: t0 + 10_000,
        pid: 2001,
        home: '.cursor-latest',
        event: 'session_error',
        sawGoaway: false,
        ageMs: 120_000
      })
    ]
    const crossIdx = parseCursorH2CloseDiag(crossLines.join('\n'), 'yululiu')
    assert.equal(crossIdx.hasMultiSessionCollapseAt(CURSOR_3_DEDICATED_GROUP_NAME, t0), false)
  })

  it('parses Molten background peer transport drops and excludes local network errors', () => {
    assert.equal(
      parseCursorMoltenCorroborationAtMs(
        '2026-12-28T02:54:46.364Z [engine] warn [sync] cloud updates stream ended: [unavailable] PING timed out'
      ),
      Date.parse('2026-12-28T02:54:46.364Z')
    )
    assert.equal(
      parseCursorMoltenCorroborationAtMs(
        '2026-12-28T02:54:55.000Z [engine] retrying https://api2.cursor.sh: Client network socket disconnected before secure TLS connection was established'
      ),
      Date.parse('2026-12-28T02:54:55.000Z')
    )
    assert.equal(
      parseCursorMoltenCorroborationAtMs(
        '2026-12-28T02:54:55.000Z [engine] retrying https://api2.cursor.sh: EHOSTUNREACH before secure TLS connection'
      ),
      undefined
    )
  })

  it('triggers single-turn corroborated failover in either order, rejects corroboration alone, and suppresses cross-group waves', () => {
    const guard = createCursorClientDisconnectGuard()
    const node = poolNodeNameOf('🇮🇩 印度尼西亚 01')
    const otherNode = poolNodeNameOf('日本JP-A')
    const t0 = 1_798_426_494_741

    // Corroboration alone NEVER triggers
    guard.ingestCorroboration({ group: CURSOR_3_DEDICATED_GROUP_NAME, node, atMs: t0 - 8_000, kind: 'molten-peer' }, t0)
    assert.deepEqual(guard.flush(t0 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 1_000), [])

    // 1 disconnect arriving after corroboration qualifies and fires after 15s cross-group wait
    guard.ingest({ group: CURSOR_3_DEDICATED_GROUP_NAME, node, atMs: t0, requestId: 'req-1054' }, t0 + 1_000)
    assert.deepEqual(guard.flush(t0 + 14_000), [])
    const verdicts = guard.flush(t0 + DISCONNECT_CROSS_GROUP_WINDOW_MS)
    assert.equal(verdicts.length, 1)
    assert.equal(verdicts[0].count, 1)
    assert.equal(verdicts[0].corroboratedBy, 'molten-peer')
    guard.completeWave(verdicts[0], true, t0 + DISCONNECT_CROSS_GROUP_WINDOW_MS)

    // Reverse order: disconnect first, mihomo-dial arrives 6s later, then sibling corroboration suppresses
    guard.reset()
    guard.ingest({ group: CURSOR_3_DEDICATED_GROUP_NAME, node, atMs: t0, requestId: 'req-rev' }, t0 + 1_000)
    guard.ingestCorroboration({ group: CURSOR_3_DEDICATED_GROUP_NAME, node, atMs: t0 + 6_000, kind: 'mihomo-dial' }, t0 + 6_500)
    guard.ingestCorroboration({ group: CURSOR_DEDICATED_GROUP_NAME, node: otherNode, atMs: t0 + 7_000, kind: 'mihomo-dial' }, t0 + 7_500)
    assert.deepEqual(guard.flush(t0 + 30_000), [])
  })

  it('reproduces 2026-12-28 10:54:54 Cursor3 blackout end-to-end through pollClientDisconnectsOnce', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sparkle-l2-e2e-'))
    try {
      const appDataRoot = path.join(root, 'AppSupport')
      const fakeHome = path.join(root, 'Home')
      const moltenDir = path.join(appDataRoot, 'Cursor3-data', 'molten', 'logs')
      const daemonDir = path.join(fakeHome, '.cursor3', '.grok', 'agent-host-daemon')
      await mkdir(moltenDir, { recursive: true })
      await mkdir(daemonDir, { recursive: true })

      const moltenPath = path.join(moltenDir, 'molten.log')
      const daemonPath = path.join(daemonDir, 'daemon.log')
      const h2Path = path.join(root, 'h2-close-diag.jsonl')
      const t0 = Date.parse('2026-12-28T02:54:54.741Z')
      await writeFile(moltenPath, '2026-12-28T02:50:00.000Z [engine] info ready\n')
      await writeFile(daemonPath, '2026-12-28T02:50:00.000Z [info] ready\n')
      await writeFile(h2Path, '')
      await utimes(moltenPath, new Date(t0 - 10_000), new Date(t0 - 10_000))
      await utimes(daemonPath, new Date(t0 - 10_000), new Date(t0 - 10_000))

      const node = poolNodeNameOf('🇮🇩 印度尼西亚 01')
      const cache = new Map<string, MoltenDaemonCacheEntry>()
      const listSources = (
        atMs: number,
        maxAgeMs: number,
        getH2Diag?: Parameters<typeof discoverCursorClientLogs>[4],
        turnStarts?: Map<string, number>
      ) =>
        discoverCursorClientLogs(appDataRoot, atMs, maxAgeMs, cache, getH2Diag, turnStarts, undefined, fakeHome)

      const fired: Array<{ count: number; corroboratedBy?: string }> = []
      const deps = {
        getActiveNode: (group: string) => (group === CURSOR_3_DEDICATED_GROUP_NAME ? node : ''),
        getActiveSinceMs: () => t0 - 300_000,
        isInLocalNetworkGrace: () => false,
        h2DiagPath: h2Path,
        onWave: async (v: { count: number; corroboratedBy?: string }) => {
          fired.push({ count: v.count, corroboratedBy: v.corroboratedBy })
          return true
        }
      }

      // Seed EOF
      await disconnectMod.pollClientDisconnectsOnce(deps, t0 - 5_000, listSources)

      // Append single turn failure + H2 multi-session collapse
      await writeFile(
        h2Path,
        [
          JSON.stringify({ ts: t0 - 8_377, pid: 1001, home: '.cursor3', event: 'session_error', sawGoaway: false, ageMs: 143_000 }),
          JSON.stringify({ ts: t0 + 42, pid: 1001, home: '.cursor3', event: 'session_error', sawGoaway: false, ageMs: 151_000 })
        ].join('\n') + '\n'
      )
      await writeFile(
        daemonPath,
        `2026-12-28T02:50:00.000Z [info] ready\n2026-12-28T02:54:54.741Z [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true requestId=e1273b6f-80f4-439d-a4d9-749f9e59760a {"transportFailureKind":"socket_reset","error":"PING timed out"}\n`
      )
      await utimes(daemonPath, new Date(t0 + 1_000), new Date(t0 + 1_000))

      const v1 = await disconnectMod.pollClientDisconnectsOnce(deps, t0 + 3_000, listSources)
      assert.equal(v1.length, 0)
      const v2 = await disconnectMod.pollClientDisconnectsOnce(deps, t0 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 1_000, listSources)
      assert.equal(v2.length, 1)
      assert.equal(v2[0].count, 1)
      assert.equal(v2[0].corroboratedBy, 'h2-collapse')
      assert.equal(fired.length, 1)

      // App log parser accepts corroborated degraded switch format
      const parsedSwitch = parseCursorAppLogLine(
        '2026-12-28T02:55:10.000Z [CursorStablePool]: [🎯 Cursor 3 专用] degraded switch 🇮🇩 印度尼西亚 01 -> 新加坡-优化2-GPT (client-disconnects+h2-collapse, count=1)'
      )
      assert.deepEqual(parsedSwitch, {
        kind: 'pool-eviction',
        atMs: Date.parse('2026-12-28T02:55:10.000Z'),
        node: '🇮🇩 印度尼西亚 01',
        nextNode: '新加坡-优化2-GPT',
        degraded: true,
        group: CURSOR_3_DEDICATED_GROUP_NAME
      })
      // Also verify molten-peer corroboration + ingestClientDisconnectCorroboration + onLoneDisconnect wiring
      disconnectMod.stopClientDisconnectGuard()
      const loneRequests: Array<{ group: string; node: string }> = []
      const moltenPeerFired: Array<{ count: number; corroboratedBy?: string }> = []
      const deps2 = {
        getActiveNode: (group: string) =>
          group === CURSOR_3_DEDICATED_GROUP_NAME
            ? node
            : group === CURSOR_LATEST_DEDICATED_GROUP_NAME
              ? poolNodeNameOf('越南VN-A')
              : '',
        getActiveSinceMs: () => t0 - 300_000,
        isInLocalNetworkGrace: () => false,
        onWave: async (v: { count: number; corroboratedBy?: string }) => {
          moltenPeerFired.push({ count: v.count, corroboratedBy: v.corroboratedBy })
          return true
        },
        onLoneDisconnect: async (req: { group: string; node: string }) => {
          loneRequests.push({ group: req.group, node: req.node })
        }
      }
      const t1 = t0 + 120_000
      await disconnectMod.pollClientDisconnectsOnce(deps2, t1 - 5_000, listSources)
      await writeFile(
        moltenPath,
        [
          '2026-12-28T02:50:00.000Z [engine] info ready',
          `${new Date(t1 - 4_000).toISOString()} [engine] retrying https://api2.cursor.sh: before secure TLS connection`,
          `${new Date(t1 - 2_000).toISOString()} [engine] warn [sync] cloud updates stream ended: [unavailable] PING timed out`,
          `${new Date(t1).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","transport_error":"timeout","request_id":"req-molten-peer"}`
        ].join('\n') + '\n'
      )
      await utimes(moltenPath, new Date(t1 + 500), new Date(t1 + 500))
      await disconnectMod.pollClientDisconnectsOnce(deps2, t1 + 1_000, listSources)
      disconnectMod.ingestClientDisconnectCorroboration(
        { group: CURSOR_3_DEDICATED_GROUP_NAME, node, atMs: t1 + 500, kind: 'mihomo-dial' },
        t1 + 1_200
      )
      const vMolten = await disconnectMod.pollClientDisconnectsOnce(
        deps2,
        t1 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 2_000,
        listSources
      )
      assert.equal(vMolten.length, 1)
      assert.equal(moltenPeerFired.length, 1)

      // Isolated lone disconnect without corroboration triggers onLoneDisconnect after 15s
      const t2 = t1 + 120_000
      await writeFile(
        daemonPath,
        `${new Date(t2).toISOString()} [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true requestId=req-lone-diag {"transportFailureKind":"socket_reset","error":"PING timed out"}\n`
      )
      await utimes(daemonPath, new Date(t2 + 100), new Date(t2 + 100))
      await disconnectMod.pollClientDisconnectsOnce(deps2, t2 + 1_000, listSources)
      await disconnectMod.pollClientDisconnectsOnce(
        deps2,
        t2 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 1_000,
        listSources
      )
      assert.equal(loneRequests.length, 1)
      assert.equal(loneRequests[0].group, CURSOR_3_DEDICATED_GROUP_NAME)

      // Delayed 2nd H2 session collapse (T+1.63s after 1st poll at T+0.5s) promotes pending lone disconnect even with zero new daemon.log lines
      disconnectMod.stopClientDisconnectGuard()
      const raceWaves: Array<{ count: number; corroboratedBy?: string }> = []
      const raceLones: Array<{ group: string; node: string }> = []
      const t3 = t2 + 120_000
      const raceH2Path = path.join(root, 'h2-race.jsonl')
      await writeFile(raceH2Path, '')
      const raceDeps = {
        getActiveNode: (group: string) => (group === CURSOR_3_DEDICATED_GROUP_NAME ? node : ''),
        getActiveSinceMs: () => t3 - 300_000,
        isInLocalNetworkGrace: () => false,
        h2DiagPath: raceH2Path,
        onWave: async (v: { count: number; corroboratedBy?: string }) => {
          raceWaves.push({ count: v.count, corroboratedBy: v.corroboratedBy })
          return true
        },
        onLoneDisconnect: async (req: { group: string; node: string }) => {
          raceLones.push({ group: req.group, node: req.node })
        }
      }
      await disconnectMod.pollClientDisconnectsOnce(raceDeps, t3 - 5_000, listSources)
      await writeFile(
        raceH2Path,
        JSON.stringify({
          ts: t3 + 42,
          pid: 1001,
          home: '.cursor3',
          event: 'session_error',
          sawGoaway: false,
          ageMs: 151_000
        }) + '\n'
      )
      await writeFile(
        daemonPath,
        `${new Date(t3).toISOString()} [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true requestId=req-h2-race {"transportFailureKind":"socket_reset","error":"PING timed out"}\n`
      )
      await utimes(daemonPath, new Date(t3 + 200), new Date(t3 + 200))
      await disconnectMod.pollClientDisconnectsOnce(raceDeps, t3 + 500, listSources)
      // 2nd H2 session collapses 1.63s later while daemon.log has zero new writes
      await writeFile(
        raceH2Path,
        [
          JSON.stringify({
            ts: t3 + 42,
            pid: 1001,
            home: '.cursor3',
            event: 'session_error',
            sawGoaway: false,
            ageMs: 151_000
          }),
          JSON.stringify({
            ts: t3 + 1_630,
            pid: 1002,
            home: '.cursor3',
            event: 'socket_end',
            openStreams: 1,
            sawGoaway: false,
            ageMs: 4_055_000
          })
        ].join('\n') + '\n'
      )
      await utimes(raceH2Path, new Date(t3 + 1_700), new Date(t3 + 1_700))
      await disconnectMod.pollClientDisconnectsOnce(raceDeps, t3 + 10_500, listSources)
      await disconnectMod.pollClientDisconnectsOnce(
        raceDeps,
        t3 + DISCONNECT_CROSS_GROUP_WINDOW_MS + 1_000,
        listSources
      )
      assert.equal(raceWaves.length, 1)
      assert.equal(raceWaves[0].corroboratedBy, 'h2-collapse')
      assert.equal(raceLones.length, 0)

      // Non-canonical dynamically spawned daemon path resolves cleanly without duplicating cachedSources
      // (a duplicate unnormalized entry would have no saved ScanPosition and replay already-consumed lines from byte 0)
      disconnectMod.clearClientDisconnectGroup(CURSOR_3_DEDICATED_GROUP_NAME)
      const nonCanonical = `${fakeHome}/.cursor3/../.cursor3/.grok/agent-host-daemon/daemon.log`
      await writeFile(
        moltenPath,
        `${new Date(t3 + 30_000).toISOString()} [engine] spawned agent-host-daemon pid=99 log=${nonCanonical}\n`
      )
      await utimes(moltenPath, new Date(t3 + 30_100), new Date(t3 + 30_100))
      await disconnectMod.pollClientDisconnectsOnce(raceDeps, t3 + 31_000, listSources)
      await disconnectMod.pollClientDisconnectsOnce(raceDeps, t3 + 32_000, listSources)
      assert.equal(raceWaves.length, 1)
      assert.equal(raceLones.length, 0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('Layer 3: Lone uncorroborated disconnect 1-shot dual-probe diagnostics', () => {
  it('drains lone diag after 15s quiet window, respects 60s cooldown, and cancels on wave/cross-group', () => {
    const guard = createCursorClientDisconnectGuard()
    const node = poolNodeNameOf('越南VN-A')
    const t0 = 1_798_000_000_000

    guard.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node, atMs: t0, requestId: 'lone-1' }, t0 + 1_000)
    assert.deepEqual(guard.drainReadyLoneDiags(t0 + 10_000), [])
    const ready = guard.drainReadyLoneDiags(t0 + DISCONNECT_CROSS_GROUP_WINDOW_MS)
    assert.deepEqual(ready, [{ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node, atMs: t0 }])

    // Second lone disconnect within 60s cooldown does not trigger probe spam
    guard.ingest(
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node, atMs: t0 + 35_000, requestId: 'lone-2' },
      t0 + 36_000
    )
    assert.deepEqual(guard.drainReadyLoneDiags(t0 + 55_000), [])

    // After 60s cooldown expires, a fresh lone disconnect can drain again
    const t2 = t0 + DISCONNECT_CROSS_GROUP_WINDOW_MS + DISCONNECT_LONE_DIAG_COOLDOWN_MS + 1_000
    guard.ingest({ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, node, atMs: t2, requestId: 'lone-3' }, t2 + 500)
    assert.equal(guard.drainReadyLoneDiags(t2 + DISCONNECT_CROSS_GROUP_WINDOW_MS).length, 1)
  })

  it('runLoneDisconnectDiagProbe follows strict anti-false-blame truth table and invokes onExonerated only on alive/both-failed', async () => {
    const runCase = async (
      nodeStatus: HealthProbe.PoolNodeProbeStatus,
      peerStatus: HealthProbe.PoolNodeProbeStatus | undefined,
      peer: string | null = poolNodeNameOf('日本JP-A')
    ) => {
      const logs: string[] = []
      let failovers = 0
      let exonerations = 0
      const outcome = await probeMod.runLoneDisconnectDiagProbe({
        poolNode: poolNodeNameOf('越南VN-A'),
        displayName: '越南VN-A',
        shouldContinue: () => true,
        pickBestPeer: async () => peer ?? undefined,
        log: async (m) => {
          logs.push(m)
        },
        onConfirmedNodeFailure: async () => {
          failovers += 1
        },
        onExonerated: () => {
          exonerations += 1
        },
        probeOnce: async (n) => (n === poolNodeNameOf('越南VN-A') ? nodeStatus : (peerStatus ?? 'failed'))
      })
      return { outcome, logs, failovers, exonerations }
    }

    // 1) node=alive -> log node=alive peer=none, zero failover, trigger exoneration refresh
    const c1 = await runCase('alive', undefined)
    assert.equal(c1.outcome, 'node-alive')
    assert.deepEqual(c1.logs, ['disconnect diag on 越南VN-A: node=alive peer=none'])
    assert.equal(c1.failovers, 0)
    assert.equal(c1.exonerations, 1)

    // 2) node=failed, peer=alive -> log node=failed peer=alive, trigger failover, never exonerate
    const c2 = await runCase('failed', 'alive')
    assert.equal(c2.outcome, 'node-failed-peer-alive')
    assert.deepEqual(c2.logs, ['disconnect diag on 越南VN-A: node=failed peer=alive'])
    assert.equal(c2.failovers, 1)
    assert.equal(c2.exonerations, 0)

    // 3) node=failed, peer=failed -> log node=failed peer=failed, zero failover, trigger exoneration refresh
    const c3 = await runCase('failed', 'failed')
    assert.equal(c3.outcome, 'both-failed')
    assert.deepEqual(c3.logs, ['disconnect diag on 越南VN-A: node=failed peer=failed'])
    assert.equal(c3.failovers, 0)
    assert.equal(c3.exonerations, 1)

    // 4) node=unavailable -> skip silently, zero log, zero failover, zero exoneration
    const c4 = await runCase('unavailable', undefined)
    assert.equal(c4.outcome, 'skipped')
    assert.deepEqual(c4.logs, [])
    assert.equal(c4.failovers, 0)
    assert.equal(c4.exonerations, 0)

    // 5) node=failed, peer=unavailable -> skip silently
    const c5 = await runCase('failed', 'unavailable')
    assert.equal(c5.outcome, 'skipped')
    assert.deepEqual(c5.logs, [])
    assert.equal(c5.failovers, 0)
    assert.equal(c5.exonerations, 0)

    // 6) node=failed, no peer -> log peer=none, zero failover, zero exoneration
    const c6 = await runCase('failed', undefined, null)
    assert.equal(c6.outcome, 'no-peer')
    assert.deepEqual(c6.logs, ['disconnect diag on 越南VN-A: node=failed peer=none'])
    assert.equal(c6.failovers, 0)
    assert.equal(c6.exonerations, 0)
  })
})
