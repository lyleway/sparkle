// [INPUT] cursorNodeEvidenceCore::NodeEvidence (POS: 节点稳定度台账的评分与排序纯逻辑) ·
//         cursorStablePoolAdmit::AdmissionContext (POS: 单列表分批准入与熔断探测上下文) ·
//         cursorStablePoolCore::CURSOR_STABLE_POOL_SIZE/MAX_UDP_POOL_SEATS/PoolCandidate/PoolCatalogEntry/PoolLiveness/PoolWalkOutcome (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolPolicy::collectDnsPrefetchNames/hasEligibleNonUdpReplacement/partitionCandidatesByTier (POS: Cursor 稳定池全局唯一的候选分层与 TCP 优先策略真源) ·
//         cursorStablePoolRetireCore (POS: 在位劣化安全淘汰与超标 UDP 受控收敛纯决策) ·
//         cursorStablePoolState (POS: Cursor 稳定池的持久状态与纯转移) ·
//         cursorStablePoolTieredAdmit::admitSeatByTier/fillSeats (POS: 全局唯一四档单调准入与空席补位编排)
// [OUTPUT] INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS · INCUMBENT_HEALTHY_SEAT_FLOOR · PoolCatalog · PoolLivenessProbe · PoolPorts · PoolRuntimeMemory · MaintenanceOutcome · INITIAL_POOL_MEMORY · maintainCursorStablePool
// [POS] Cursor 稳定池的维护编排：刷新稳定度台账 → 对账订阅与成员 → 记存活 → 经全局唯一四档单调策略（`cursorStablePoolPolicy` + `cursorStablePoolTieredAdmit`）补位至 6 席（TCP 严先于 UDP、真实 IP 去重、非空池拒收劣化 Bucket 3）→
//       带三道安全闸门（在位选路双复核 + 常规 6h / 健康不足 4 席或存在可收敛超标 UDP 时 1h 冷却整批替换 + 复用同一四档单调准入入口 `admitSeatByTier` 并复核并发 UDP 单调性）的在位劣化淘汰与超标 UDP 受控收敛；成员集合变化时落盘并让内核采用新配置。
// 探测、订阅读取、DNS 解析、控制器与时钟全部由端口注入，本模块不碰 IO，行为可以脱离 mihomo 直接测试。

import type { NodeEvidence } from './cursorNodeEvidenceCore'
import type { AdmissionContext } from './cursorStablePoolAdmit'
import {
  CURSOR_STABLE_POOL_SIZE,
  MAX_UDP_POOL_SEATS,
  type PoolCandidate,
  type PoolCatalogEntry,
  type PoolLiveness,
  type PoolWalkOutcome
} from './cursorStablePoolCore'
import {
  collectDnsPrefetchNames,
  hasEligibleNonUdpReplacement,
  partitionCandidatesByTier
} from './cursorStablePoolPolicy'
import {
  applyConfirmedRetires,
  applyResolvedDomainsToMap,
  canAttemptIncumbentRetire,
  countExcessUdpMembers,
  countHealthyPoolMembers,
  formatFrequentDeadDetail,
  INCUMBENT_HEALTHY_SEAT_FLOOR,
  selectRetireTargets,
  splitConfirmedRetirePlans,
  type PlannedRetireReplacement
} from './cursorStablePoolRetireCore'
import {
  admitMember,
  DEAD_STRIKES_TO_EVICT,
  emptyPoolState,
  evictMembers,
  poolMemberNames,
  preserveMemberSlots,
  pruneRetired,
  recordLiveness,
  removeMembers,
  type PoolState
} from './cursorStablePoolState'
import { admitSeatByTier, fillSeats } from './cursorStablePoolTieredAdmit'

export {
  INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS,
  INCUMBENT_HEALTHY_SEAT_FLOOR
} from './cursorStablePoolRetireCore'

export interface PoolCatalog {
  readonly profileId: string
  readonly entries: readonly PoolCatalogEntry[]
}

export type PoolLivenessProbe =
  | { readonly kind: 'ok'; readonly liveness: PoolLiveness }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreachable' }

export interface PoolPorts {
  now: () => number
  loadCatalog: () => Promise<PoolCatalog | undefined>
  /** 可选：每轮维护刷新一次稳定度台账（供排序与 24h 频死淘汰共用，避免同轮重复扫盘）。 */
  loadEvidence?: () => Promise<ReadonlyMap<string, NodeEvidence>>
  rankCandidates: (
    catalog: PoolCatalog,
    evidence?: ReadonlyMap<string, NodeEvidence>,
    options?: { readonly isEmptyPool?: boolean }
  ) => Promise<readonly string[]>
  /** 可选：按规范化主机名批量解析真实公网 IP 故障域（绕过 TUN fake-ip）。 */
  resolveDomains?: (servers: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]>>
  /** 可选：查询某物理入口主机是否处于 5 分钟双端口短路熔断期，供准入与替换主动避让。 */
  isHostCircuitOpen?: (server: string) => boolean
  /** 可选：返回当前受活跃 Cursor 流量保护的原始成员名集合；undefined 表示无法确认，fail-safe 跳过淘汰。 */
  readProtectedMembers?: () => Promise<ReadonlySet<string> | undefined>
  loadState: () => Promise<PoolState | undefined>
  saveState: (state: PoolState) => Promise<void>
  readLiveness: () => Promise<PoolLivenessProbe>
  walk: (
    candidates: readonly string[],
    profileId: string,
    options?: { readonly maxDelayMs?: number }
  ) => Promise<PoolWalkOutcome>
  applyMembership: (profileId: string) => Promise<void>
  log: (message: string) => Promise<void>
}

export interface PoolRuntimeMemory {
  readonly fillRetryAtMs: number
}

export const INITIAL_POOL_MEMORY: PoolRuntimeMemory = { fillRetryAtMs: 0 }

export interface MaintenanceOutcome {
  readonly memory: PoolRuntimeMemory
  readonly changed: boolean
  readonly needsBootstrapRetry: boolean
  /** 存在已记 1 轮死亡（deadStrikes > 0）的成员，5 分钟后自动复查确认是否真死，避免死节点干晾 30 分钟。 */
  readonly hasPendingDeadCheck: boolean
  /** 池内成员刚冷启动尚缺首次实测历史，15 秒后补查一次避免错过首轮判活。 */
  readonly needsLivenessRecheck: boolean
}

interface RunContext {
  readonly ports: PoolPorts
  readonly catalog: PoolCatalog
  readonly byName: ReadonlyMap<string, PoolCatalogEntry>
  readonly evidence: ReadonlyMap<string, NodeEvidence> | undefined
  readonly resolvedCandidates: Map<string, PoolCandidate>
  rankedCache: readonly PoolCandidate[] | undefined
}

const sameMembers = (a: PoolState, b: PoolState): boolean => {
  const left = poolMemberNames(a)
  const right = poolMemberNames(b)
  return left.length === right.length && left.every((name, index) => name === right[index])
}

function isRuntimeStale(liveness: PoolLiveness | undefined, state: PoolState): boolean {
  const expected = poolMemberNames(state)
  if (!liveness) {
    return expected.length > 0
  }
  const actual = liveness.loaded ?? liveness.observed
  return actual.size !== expected.length || expected.some((name) => !actual.has(name))
}

const describeNames = (state: PoolState): string => `[${poolMemberNames(state).join(', ')}]`

const candidateOf = (context: RunContext, name: string): PoolCandidate | undefined =>
  context.resolvedCandidates.get(name) ?? context.byName.get(name)?.candidate

const memberCandidates = (context: RunContext, state: PoolState): PoolCandidate[] =>
  state.members.flatMap((member) => {
    const candidate = candidateOf(context, member.name)
    return candidate ? [candidate] : []
  })

const buildCandidateMap = (context: RunContext): Map<string, PoolCandidate> => {
  const map = new Map<string, PoolCandidate>()
  for (const [name, entry] of context.byName) {
    map.set(name, context.resolvedCandidates.get(name) ?? entry.candidate)
  }
  return map
}

async function ensureRankedWithDomains(
  context: RunContext,
  state: PoolState
): Promise<readonly PoolCandidate[]> {
  if (context.rankedCache) {
    return context.rankedCache
  }
  const rankedNames = await context.ports.rankCandidates(context.catalog, context.evidence, {
    isEmptyPool: state.members.length === 0
  })
  const baseRanked = rankedNames.flatMap((name) => {
    const entry = context.byName.get(name)
    return entry ? [entry.candidate] : []
  })
  if (context.ports.resolveDomains) {
    const targetNames = collectDnsPrefetchNames(state, baseRanked)
    const servers = [...targetNames].flatMap((name) => {
      const server = context.byName.get(name)?.record.server
      return typeof server === 'string' && server.trim().length > 0 ? [server] : []
    })
    const resolvedByHost = await context.ports.resolveDomains(servers).catch(() => new Map())
    applyResolvedDomainsToMap(
      targetNames,
      context.byName,
      resolvedByHost,
      context.resolvedCandidates
    )
  }
  context.rankedCache = baseRanked.map((item) => candidateOf(context, item.name) ?? item)
  return context.rankedCache
}

function admissionContextOf(context: RunContext): AdmissionContext {
  const checkCircuit = context.ports.isHostCircuitOpen
  return {
    profileId: context.catalog.profileId,
    now: () => context.ports.now(),
    ...(context.evidence ? { evidence: context.evidence } : {}),
    memberCandidates: (state) => memberCandidates(context, state),
    candidateOf: (name) => candidateOf(context, name),
    ...(checkCircuit
      ? {
          isHostCircuitOpen: (name: string): boolean => {
            const server = context.byName.get(name)?.record.server
            return typeof server === 'string' && server.trim().length > 0
              ? checkCircuit(server)
              : false
          }
        }
      : {}),
    ensureRankedWithDomains: (state) => ensureRankedWithDomains(context, state),
    walk: (candidates, profileId, options) => context.ports.walk(candidates, profileId, options),
    log: (message) => context.ports.log(message)
  }
}

async function observeLiveness(
  context: RunContext,
  state: PoolState,
  liveness: PoolLiveness | undefined
): Promise<PoolState> {
  if (!liveness) {
    return state
  }
  const { state: updated, evict } = recordLiveness(state, liveness.observed)
  if (evict.length === 0) {
    return updated
  }
  await context.ports.log(
    `evicted ${evict.join(', ')} (judged dead for ${DEAD_STRIKES_TO_EVICT} consecutive rounds)`
  )
  return evictMembers(updated, evict, context.ports.now())
}

async function readProtectedSet(ports: PoolPorts): Promise<ReadonlySet<string> | undefined> {
  return ports.readProtectedMembers
    ? ports.readProtectedMembers().catch(() => undefined)
    : new Set<string>()
}

/** 在位劣化安全淘汰与超标 UDP 受控收敛：常规 6h 冷却、健康不足 4 席或存在可收敛超标 UDP 时 1h 冷却，冷却一到复用全局唯一四档策略整批替换。 */
async function retireFrequentDeadIncumbent(
  context: RunContext,
  state: PoolState,
  liveness: PoolLiveness | undefined
): Promise<PoolState> {
  const { ports } = context
  const evidence = context.evidence ?? new Map<string, NodeEvidence>()
  const nowMs = ports.now()
  const candidateMap = buildCandidateMap(context)
  const admitCtx = admissionContextOf(context)
  const excessUdp = countExcessUdpMembers(state, candidateMap)
  const staticEligibleOpts = admitCtx.isHostCircuitOpen
    ? { isHostCircuitOpen: admitCtx.isHostCircuitOpen }
    : undefined
  if (
    !liveness ||
    (evidence.size === 0 && excessUdp === 0) ||
    !canAttemptIncumbentRetire(state, evidence, nowMs, candidateMap, staticEligibleOpts)
  ) {
    return state
  }
  const protectedMembers = await readProtectedSet(ports)
  const rawTargets = protectedMembers
    ? selectRetireTargets(
        state,
        liveness,
        evidence,
        protectedMembers,
        nowMs,
        candidateMap,
        staticEligibleOpts
      )
    : []
  if (rawTargets.length === 0) {
    return state
  }
  const allRanked = await ensureRankedWithDomains(context, removeMembers(state, [rawTargets[0].name]))
  const rankedEligibleOpts = {
    eligibleNames: new Set(allRanked.map((candidate) => candidate.name)),
    ...(admitCtx.isHostCircuitOpen ? { isHostCircuitOpen: admitCtx.isHostCircuitOpen } : {})
  }
  const hasLiveNonUdp = hasEligibleNonUdpReplacement(state, evidence, candidateMap, rankedEligibleOpts)
  const targets = hasLiveNonUdp
    ? rawTargets
    : rawTargets.filter((target) => target.reason !== 'excess-udp')
  if (targets.length === 0) {
    return state
  }
  const tiers = partitionCandidatesByTier(allRanked, evidence)
  const rejected = new Set<string>()
  const deferred = new Map<string, number>()
  const excluded = new Set(targets.map((item) => item.name))
  const planned: PlannedRetireReplacement[] = []
  let probeState = state
  for (const target of targets) {
    const withoutTarget = removeMembers(probeState, [target.name])
    const step = await admitSeatByTier(admitCtx, withoutTarget, tiers, excluded, rejected, deferred, {
      logAdmission: false,
      allowUdp: target.reason !== 'excess-udp',
      allowUdpFallback: target.reason !== 'excess-udp',
      allowDegradedOnEmpty: false
    })
    if (step.kind !== 'admitted') {
      const label = target.reason === 'excess-udp' ? 'excess UDP' : 'degraded'
      await ports.log(
        `deferred retiring ${label} member ${target.name} (${formatFrequentDeadDetail(target)}): no qualified replacement`
      )
      continue
    }
    excluded.add(step.node)
    probeState = admitMember(withoutTarget, step.node)
    planned.push({
      target,
      replacement: step.node,
      detail: step.detail,
      ...(step.usedUdpFallback ? { usedUdpFallback: true } : {})
    })
  }
  if (planned.length === 0) {
    return state
  }
  const { confirmed, deferred: activeDeferred } = splitConfirmedRetirePlans(
    planned,
    await readProtectedSet(ports),
    { state, candidateByName: candidateMap }
  )
  for (const item of activeDeferred) {
    const label = item.target.reason === 'excess-udp' ? 'excess UDP' : 'degraded'
    const reasonText =
      item.deferReason === 'udp-cap'
        ? `skipped to respect max UDP seats (${MAX_UDP_POOL_SEATS})`
        : 'became active during replacement probe'
    await ports.log(`deferred retiring ${label} member ${item.target.name}: ${reasonText}`)
  }
  if (confirmed.length === 0) {
    return state
  }
  for (const item of confirmed) {
    if (item.target.reason === 'excess-udp') {
      await ports.log(
        `retired excess UDP member ${item.target.name} (max_udp=${MAX_UDP_POOL_SEATS}, ${formatFrequentDeadDetail(item.target)}), replaced with ${item.replacement} (${item.detail})`
      )
    } else {
      await ports.log(
        `retired degraded member ${item.target.name} (${formatFrequentDeadDetail(item.target)}), replaced with ${item.replacement} (${item.detail})`
      )
    }
  }
  return applyConfirmedRetires(state, confirmed, nowMs)
}

const skippedOutcome = (memory: PoolRuntimeMemory): MaintenanceOutcome => ({
  memory,
  changed: false,
  needsBootstrapRetry: false,
  hasPendingDeadCheck: false,
  needsLivenessRecheck: false
})

/**
 * 一轮维护。订阅暂时读不到或为空、控制器不可达时整轮跳过：此时没有足够证据。
 * 成员集合变化（或内核里的池与状态不一致）才让内核重新采用配置；其余变化（计数、冷却）只落盘。
 */
export async function maintainCursorStablePool(
  ports: PoolPorts,
  memory: PoolRuntimeMemory
): Promise<MaintenanceOutcome> {
  const catalog = await ports.loadCatalog()
  if (!catalog || catalog.entries.length === 0) {
    return skippedOutcome(memory)
  }
  const probe = await ports.readLiveness()
  if (probe.kind === 'unreachable') {
    return skippedOutcome(memory)
  }
  const liveness = probe.kind === 'ok' ? probe.liveness : undefined
  const evidence = ports.loadEvidence
    ? await ports.loadEvidence().catch(() => undefined)
    : undefined

  const stored = await ports.loadState()
  const initial =
    stored?.profileId === catalog.profileId
      ? pruneRetired(stored, ports.now())
      : emptyPoolState(catalog.profileId)
  const context: RunContext = {
    ports,
    catalog,
    byName: new Map(catalog.entries.map((entry) => [entry.candidate.name, entry])),
    evidence,
    resolvedCandidates: new Map(),
    rankedCache: undefined
  }

  const vanished = initial.members
    .map((member) => member.name)
    .filter((name) => !context.byName.has(name))
  let state = removeMembers(initial, vanished)
  state = await observeLiveness(context, state, liveness)
  const filled = await fillSeats(admissionContextOf(context), state, memory.fillRetryAtMs)
  state = filled.state
  const hasHealthyShortfall = (current: PoolState): boolean =>
    evidence !== undefined &&
    countHealthyPoolMembers(current, evidence) < INCUMBENT_HEALTHY_SEAT_FLOOR
  const hasExcessUdp = (current: PoolState): boolean =>
    countExcessUdpMembers(current, buildCandidateMap(context)) > 0
  if (sameMembers(initial, state) || hasHealthyShortfall(state) || hasExcessUdp(state)) {
    state = await retireFrequentDeadIncumbent(context, state, liveness)
  }
  state = preserveMemberSlots(initial.members, state)

  const changed = !sameMembers(initial, state)
  if (state !== initial) {
    await ports.saveState(state)
  }
  if (changed || isRuntimeStale(liveness, initial)) {
    await ports.log(`pool members ${describeNames(state)}`)
    await ports.applyMembership(catalog.profileId)
  }
  const hasPendingDeadCheck = state.members.some((member) => member.deadStrikes > 0)
  const needsLivenessRecheck =
    (!changed || hasHealthyShortfall(state)) &&
    state.members.length > 0 &&
    liveness !== undefined &&
    state.members.some((member) => !liveness.observed.has(member.name))
  return {
    memory: { fillRetryAtMs: filled.fillRetryAtMs },
    changed,
    needsBootstrapRetry:
      state.members.length < CURSOR_STABLE_POOL_SIZE && filled.fillRetryAtMs === 0,
    hasPendingDeadCheck,
    needsLivenessRecheck
  }
}
