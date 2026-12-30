// [INPUT] cursorStablePoolCore::toPoolCandidate/PoolCatalogEntry/PoolLiveness/PoolWalkOutcome (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolMaintainer::INITIAL_POOL_MEMORY/maintainCursorStablePool/PoolCatalog/PoolLivenessProbe/PoolPorts/PoolRuntimeMemory (POS: Cursor 稳定池的维护编排，被测对象) ·
//         cursorStablePoolState::POOL_STATE_VERSION/poolMemberNames/PoolState (POS: Cursor 稳定池的持久状态与纯转移)
// [OUTPUT] START · PROFILE · CATALOG · World · entry · catalogOf · worldOf · poolOf · livenessOf · run · membersOf
// [POS] cursorStablePoolMaintainer.test.ts 共用夹具：维护编排的全部端口换成读写同一份「世界状态」的替身，
//       端口调用按类别记账，测试只摆世界、跑一轮、断言记账与落盘结果。仅供测试使用。

import assert from 'node:assert/strict'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import {
  toPoolCandidate,
  type PoolCatalogEntry,
  type PoolLiveness,
  type PoolWalkOutcome
} from './cursorStablePoolCore'
import {
  INITIAL_POOL_MEMORY,
  maintainCursorStablePool,
  type PoolCatalog,
  type PoolLivenessProbe,
  type PoolPorts,
  type PoolRuntimeMemory
} from './cursorStablePoolMaintainer'
import { POOL_STATE_VERSION, poolMemberNames, type PoolState } from './cursorStablePoolState'
import type { ProbeQualitySummary } from './proxyProbeQualityCore'

export const START = 1_700_000_000_000
export const PROFILE = 'p1'

export const entry = (name: string, server: string, type = 'trojan'): PoolCatalogEntry => {
  const record = { name, type, server, port: 443 }
  const candidate = toPoolCandidate(record)
  assert.ok(candidate, name)
  return { candidate, record }
}

export const catalogOf = (...entries: PoolCatalogEntry[]): PoolCatalog => ({
  profileId: PROFILE,
  entries
})

/** a/b 同域（同一 /24），c/d/e/f/g/h 各自独立域：用来观察故障域去重与严格顺序（不做地区重排）。 */
export const CATALOG = catalogOf(
  entry('台湾-a', '203.0.113.10'),
  entry('台湾-b', '203.0.113.20'),
  entry('台湾-c', 'c1.beta.com'),
  entry('韩国-d', 'd1.gamma.com', 'anytls'),
  entry('新加坡-e', 'e1.delta.com'),
  entry('日本-f', 'f1.epsilon.com'),
  entry('美国-g', 'g1.zeta.com'),
  entry('德国-h', 'h1.eta.com')
)

export interface World {
  nowMs: number
  catalog: PoolCatalog | undefined
  ranked: string[]
  stored: PoolState | undefined
  livenessProbe: PoolLivenessProbe
  /** 不达标的节点；其余节点一律达标。 */
  failing: Set<string>
  /** 仅稳态延迟超标的慢节点（节点名 → minDelayMs），常规轮延后、兜底轮放宽通过。 */
  slowDelays: Map<string, number>
  walkMode: 'normal' | 'unverified'
  evidence?: ReadonlyMap<string, NodeEvidence>
  evidenceLoads: number
  probeQuality?: ReadonlyMap<string, ProbeQualitySummary>
  probeQualityLoads: number
  resolvedDomains?: ReadonlyMap<string, readonly string[]>
  resolveDomainCalls: string[][]
  openCircuitHosts?: ReadonlySet<string>
  protectedMembers?: ReadonlySet<string> | undefined | (() => ReadonlySet<string> | undefined)
  walkCalls: string[][]
  walkProfiles: string[]
  saved: PoolState[]
  applied: string[]
  logs: string[]
}

export const worldOf = (overrides: Partial<World> = {}): World => ({
  nowMs: START,
  catalog: CATALOG,
  ranked: CATALOG.entries.map((item) => item.candidate.name),
  stored: undefined,
  livenessProbe: { kind: 'missing' },
  failing: new Set(),
  slowDelays: new Map(),
  walkMode: 'normal',
  evidence: undefined,
  evidenceLoads: 0,
  probeQuality: undefined,
  probeQualityLoads: 0,
  resolvedDomains: undefined,
  resolveDomainCalls: [],
  openCircuitHosts: undefined,
  protectedMembers: new Set(),
  walkCalls: [],
  walkProfiles: [],
  saved: [],
  applied: [],
  logs: [],
  ...overrides
})

const portsOf = (world: World): PoolPorts => ({
  now: () => world.nowMs,
  loadCatalog: async () => world.catalog,
  loadEvidence: async () => {
    world.evidenceLoads += 1
    return world.evidence ?? new Map()
  },
  loadProbeQuality: world.probeQuality
    ? async () => {
        world.probeQualityLoads += 1
        return world.probeQuality!
      }
    : undefined,
  rankCandidates: async () => world.ranked,
  resolveDomains: world.resolvedDomains
    ? async (servers) => {
        world.resolveDomainCalls.push([...servers])
        return world.resolvedDomains!
      }
    : undefined,
  isHostCircuitOpen: world.openCircuitHosts
    ? (server) => world.openCircuitHosts!.has(server)
    : undefined,
  readProtectedMembers: async () =>
    typeof world.protectedMembers === 'function'
      ? world.protectedMembers()
      : world.protectedMembers,
  loadState: async () => world.stored,
  saveState: async (state) => {
    world.saved.push(state)
    world.stored = state
  },
  readLiveness: async () => world.livenessProbe,
  walk: async (candidates, profileId, options): Promise<PoolWalkOutcome> => {
    world.walkCalls.push([...candidates])
    world.walkProfiles.push(profileId)
    if (world.walkMode === 'unverified') {
      return {
        kind: 'unverified',
        reason: 'probe controller unavailable',
        rejected: [],
        deferred: []
      }
    }
    const rejected: string[] = []
    const deferred: Array<{ node: string; minDelayMs: number }> = []
    for (const node of candidates) {
      if (world.failing.has(node)) {
        rejected.push(node)
        continue
      }
      const slowMs = world.slowDelays.get(node)
      if (
        slowMs !== undefined &&
        options?.maxDelayMs !== undefined &&
        slowMs > options.maxDelayMs
      ) {
        deferred.push({ node, minDelayMs: slowMs })
        continue
      }
      return {
        kind: 'passed',
        node,
        detail: `api2.cursor.sh ${slowMs ?? 65}ms / ${slowMs ?? 68}ms`,
        rejected,
        deferred
      }
    }
    return { kind: 'exhausted', rejected, deferred }
  },
  applyMembership: async (profileId) => {
    world.applied.push(profileId)
  },
  log: async (message) => {
    world.logs.push(message)
  }
})

export const poolOf = (names: string[], overrides: Partial<PoolState> = {}): PoolState => ({
  version: POOL_STATE_VERSION,
  profileId: PROFILE,
  members: names.map((name) => ({ name, deadStrikes: 0 })),
  retiredAtMs: {},
  ...overrides
})

export const livenessOf = (alive: Record<string, boolean>): PoolLivenessProbe => {
  const liveness: PoolLiveness = { observed: new Map(Object.entries(alive)) }
  return { kind: 'ok', liveness }
}

export const run = (world: World, memory: PoolRuntimeMemory = INITIAL_POOL_MEMORY) =>
  maintainCursorStablePool(portsOf(world), memory)

export const membersOf = (world: World): string[] => poolMemberNames(world.stored ?? poolOf([]))
