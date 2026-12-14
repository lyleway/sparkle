// [INPUT] autoSelectQualityWalk::WalkOutcome/WalkRejection (POS: 候选遍历：按序逐个验证候选节点) ·
//         cursorStablePoolCore::toPoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolMaintainer::INITIAL_POOL_MEMORY/maintainCursorStablePool/PoolCatalog/PoolPorts/PoolRuntimeMemory (POS: Cursor 稳定池的维护编排，被测对象) ·
//         cursorStablePoolState::poolMemberNames/PoolState (POS: Cursor 稳定池的持久状态与纯转移) ·
//         sparkleNodeQualityCore::ThroughputReading (POS: `自动选择` 节点质量闸门的纯决策层)
// [OUTPUT] START · PROFILE · CATALOG · World · entry · catalogOf · worldOf · poolOf · livenessOf · run · membersOf
// [POS] cursorStablePoolMaintainer*.test.ts 共用夹具：维护编排的全部端口换成读写同一份「世界状态」的替身，
//       端口调用按类别记账，测试只摆世界、跑一轮、断言记账与落盘结果。仅供测试使用。

import assert from 'node:assert/strict'
import type { WalkOutcome, WalkRejection } from './autoSelectQualityWalk'
import { toPoolCandidate, type PoolCatalogEntry, type PoolLiveness } from './cursorStablePoolCore'
import {
  INITIAL_POOL_MEMORY,
  maintainCursorStablePool,
  type PoolCatalog,
  type PoolPorts,
  type PoolRuntimeMemory
} from './cursorStablePoolMaintainer'
import { poolMemberNames, type PoolState } from './cursorStablePoolState'
import type { ThroughputReading } from './sparkleNodeQualityCore'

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

/** 日本 a/b 同域、c 独立域、d 是 UDP、e 在新加坡：用来观察多样性规则。 */
export const CATALOG = catalogOf(
  entry('jp-a', 'a1.alpha.com'),
  entry('jp-b', 'b1.alpha.com'),
  entry('jp-c', 'c1.beta.com'),
  entry('jp-d', 'd1.gamma.com', 'hysteria2'),
  entry('sg-e', 'e1.delta.com')
)

export interface World {
  nowMs: number
  catalog: PoolCatalog | undefined
  ranked: string[]
  stored: PoolState | undefined
  liveness: PoolLiveness | undefined
  /** 不达标的节点；其余节点一律达标。 */
  failing: Set<string>
  walkMode: 'normal' | 'unverified'
  readings: ThroughputReading[]
  walkCalls: string[][]
  saved: PoolState[]
  sunk: string[][]
  applied: string[]
  sleeps: number[]
  logs: string[]
  measured: string[]
}

export const worldOf = (overrides: Partial<World> = {}): World => ({
  nowMs: START,
  catalog: CATALOG,
  ranked: CATALOG.entries.map((item) => item.candidate.name),
  stored: undefined,
  liveness: undefined,
  failing: new Set(),
  walkMode: 'normal',
  readings: [],
  walkCalls: [],
  saved: [],
  sunk: [],
  applied: [],
  sleeps: [],
  logs: [],
  measured: [],
  ...overrides
})

const portsOf = (world: World): PoolPorts => ({
  now: () => world.nowMs,
  sleep: async (ms) => {
    world.sleeps.push(ms)
    world.nowMs += ms
  },
  loadCatalog: async () => world.catalog,
  rankCandidates: async () => world.ranked,
  loadState: async () => world.stored,
  saveState: async (state) => {
    world.saved.push(state)
    world.stored = state
  },
  readLiveness: async () => world.liveness,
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
  measureActive: async (node) => {
    world.measured.push(node)
    return world.readings.shift() ?? { kind: 'unavailable' }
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

export const livenessOf = (alive: Record<string, boolean>, active?: string): PoolLiveness => ({
  active,
  observed: new Map(Object.entries(alive))
})

export const run = (world: World, memory: PoolRuntimeMemory = INITIAL_POOL_MEMORY) =>
  maintainCursorStablePool(portsOf(world), memory)

export const membersOf = (world: World): string[] => poolMemberNames(world.stored ?? poolOf([]))
