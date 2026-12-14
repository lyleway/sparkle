// [INPUT] autoSelectQualityWalk::WalkOutcome/WalkRejection (POS: 候选遍历：按序逐个验证候选节点) ·
//         cursorStablePoolCore::toPoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolMaintainer::INITIAL_POOL_MEMORY/maintainCursorStablePool/PoolCatalog/PoolLivenessProbe/PoolPorts/PoolRuntimeMemory (POS: Cursor 稳定池的维护编排，被测对象) ·
//         cursorStablePoolState::poolMemberNames/PoolState (POS: Cursor 稳定池的持久状态与纯转移)
// [OUTPUT] START · PROFILE · CATALOG · World · entry · catalogOf · worldOf · poolOf · livenessOf · run · membersOf
// [POS] cursorStablePoolMaintainer.test.ts 共用夹具：维护编排的全部端口换成读写同一份「世界状态」的替身，
//       端口调用按类别记账，测试只摆世界、跑一轮、断言记账与落盘结果。仅供测试使用。

import assert from 'node:assert/strict'
import type { WalkOutcome, WalkRejection } from './autoSelectQualityWalk'
import { toPoolCandidate, type PoolCatalogEntry, type PoolLiveness } from './cursorStablePoolCore'
import {
  INITIAL_POOL_MEMORY,
  maintainCursorStablePool,
  type PoolCatalog,
  type PoolLivenessProbe,
  type PoolPorts,
  type PoolRuntimeMemory
} from './cursorStablePoolMaintainer'
import { poolMemberNames, type PoolState } from './cursorStablePoolState'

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

/** 台湾 a/b 同域、台湾 c 独立域、韩国 d 与新加坡 e 跨地区且独立域：用来观察故障域与跨地区规则。 */
export const CATALOG = catalogOf(
  entry('台湾-a', 'a1.alpha.com'),
  entry('台湾-b', 'b1.alpha.com'),
  entry('台湾-c', 'c1.beta.com'),
  entry('韩国-d', 'd1.gamma.com', 'anytls'),
  entry('新加坡-e', 'e1.delta.com')
)

export interface World {
  nowMs: number
  catalog: PoolCatalog | undefined
  ranked: string[]
  proven: Set<string>
  stored: PoolState | undefined
  livenessProbe: PoolLivenessProbe
  /** 不达标的节点；其余节点一律达标。 */
  failing: Set<string>
  walkMode: 'normal' | 'unverified'
  walkCalls: string[][]
  saved: PoolState[]
  sunk: string[][]
  applied: string[]
  logs: string[]
}

export const worldOf = (overrides: Partial<World> = {}): World => ({
  nowMs: START,
  catalog: CATALOG,
  ranked: CATALOG.entries.map((item) => item.candidate.name),
  proven: new Set(),
  stored: undefined,
  livenessProbe: { kind: 'missing' },
  failing: new Set(),
  walkMode: 'normal',
  walkCalls: [],
  saved: [],
  sunk: [],
  applied: [],
  logs: [],
  ...overrides
})

const portsOf = (world: World): PoolPorts => ({
  now: () => world.nowMs,
  loadCatalog: async () => world.catalog,
  rankCandidates: async () => ({ names: world.ranked, proven: world.proven }),
  loadState: async () => world.stored,
  saveState: async (state) => {
    world.saved.push(state)
    world.stored = state
  },
  readLiveness: async () => world.livenessProbe,
  walk: async (candidates): Promise<WalkOutcome> => {
    world.walkCalls.push([...candidates])
    if (world.walkMode === 'unverified') {
      return { kind: 'unverified', reason: 'probe channel unavailable', rejected: [] }
    }
    const rejected: WalkRejection[] = []
    for (const node of candidates) {
      if (world.failing.has(node)) {
        rejected.push({ node, detail: 'google 40 KB/s', degraded: true })
        continue
      }
      return { kind: 'passed', node, detail: 'google 900 KB/s', rejected }
    }
    return { kind: 'exhausted', rejected }
  },
  markSunk: async (names) => {
    world.sunk.push([...names])
  },
  applyMembership: async (profileId) => {
    world.applied.push(profileId)
  },
  log: async (message) => {
    world.logs.push(message)
  }
})

export const poolOf = (names: string[], overrides: Partial<PoolState> = {}): PoolState => ({
  profileId: PROFILE,
  members: names.map((name) => ({ name, deadStrikes: 0 })),
  retiredAtMs: {},
  ...overrides
})

export const livenessOf = (alive: Record<string, boolean>, active?: string): PoolLivenessProbe => {
  const observed = new Map(Object.entries(alive))
  const resolvedActive = active !== undefined && observed.get(active) === true ? active : undefined
  const liveness: PoolLiveness = { active: resolvedActive, observed }
  return { kind: 'ok', liveness }
}

export const run = (world: World, memory: PoolRuntimeMemory = INITIAL_POOL_MEMORY) =>
  maintainCursorStablePool(portsOf(world), memory)

export const membersOf = (world: World): string[] => poolMemberNames(world.stored ?? poolOf([]))
