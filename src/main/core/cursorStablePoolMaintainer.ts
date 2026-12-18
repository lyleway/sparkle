// [INPUT] cursorNodeEvidenceCore::NodeEvidence (POS: 节点稳定度台账的评分与排序纯逻辑) ·
//         cursorStablePoolCore::CURSOR_STABLE_POOL_SIZE/CURSOR_POOL_MAX_ADMISSION_DELAY_MS/planPoolAdmissions/PoolCatalogEntry/PoolCandidate/PoolLiveness/PoolWalkOutcome (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolRetireCore (POS: 在位劣化安全淘汰与按需 DNS 预取纯决策) ·
//         cursorStablePoolState (POS: Cursor 稳定池的持久状态与纯转移)
// [OUTPUT] INCUMBENT_EVICTION_RETIRE_THRESHOLD · INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD · INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD · INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS · PoolCatalog · PoolLivenessProbe · PoolPorts · PoolRuntimeMemory · MaintenanceOutcome · INITIAL_POOL_MEMORY · maintainCursorStablePool
// [POS] Cursor 稳定池的维护编排：刷新稳定度台账 → 对账订阅与成员 → 记存活 → 真实 IP 故障域去重 + 全协议公平按稳定度→延迟补位 →
//       带三道安全闸门（目标节点无活跃连接双复核保护 + 常规 6h 单席 / 健康席位不足 3 席时 1h 紧急批量替换全部空闲 `bad` 席位 + 先验 Bucket 0/1/2 优质/未测替补再淘汰）的在位劣化安全淘汰；成员集合变化时落盘并让内核采用新配置。
// 探测、订阅读取、DNS 解析、控制器与时钟全部由端口注入，本模块不碰 IO，行为可以脱离 mihomo 直接测试。

import type { NodeEvidence } from './cursorNodeEvidenceCore'
import {
  CURSOR_POOL_MAX_ADMISSION_DELAY_MS,
  CURSOR_STABLE_POOL_SIZE,
  planPoolAdmissions,
  type PoolCandidate,
  type PoolCatalogEntry,
  type PoolLiveness,
  type PoolWalkOutcome
} from './cursorStablePoolCore'
import {
  applyConfirmedRetires,
  applyResolvedDomainsToMap,
  canAttemptIncumbentRetire,
  collectDnsPrefetchNames,
  countHealthyPoolMembers,
  filterHealthyReplacementCandidates,
  formatFrequentDeadDetail,
  INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD,
  INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD,
  INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RETIRE_THRESHOLD,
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

export {
  INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD,
  INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD,
  INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS,
  INCUMBENT_EVICTION_RETIRE_THRESHOLD
}

const FILL_RETRY_COOLDOWN_MS = 2 * 60 * 60 * 1000
const FILL_EMPTY_RETRY_COOLDOWN_MS = 10 * 60 * 1000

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

type AdmitStep =
  | { kind: 'admitted'; node: string; detail: string; state: PoolState }
  | { kind: 'exhausted' }
  | { kind: 'empty' }
  | { kind: 'blocked' }

function absorbWalkRejections(
  outcome: PoolWalkOutcome,
  rejected: Set<string>,
  deferred: Map<string, number>
): void {
  for (const node of outcome.rejected) {
    rejected.add(node)
    deferred.delete(node)
  }
  for (const item of outcome.deferred ?? []) {
    if (!rejected.has(item.node) && !deferred.has(item.node)) {
      deferred.set(item.node, item.minDelayMs)
    }
  }
}

async function admitFromCandidates(
  context: RunContext,
  state: PoolState,
  ranked: readonly PoolCandidate[],
  excluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  maxDelayMs: number | undefined,
  logAdmission: boolean
): Promise<AdmitStep> {
  const members = memberCandidates(context, state)
  let walked = false
  // 先只收新真实 IP 故障域的节点；没有合格者再放宽到同域，宁可同域凑满也不留空位。
  for (const relaxDomain of [false, true]) {
    const candidates = planPoolAdmissions({
      ranked,
      members,
      excluded: new Set([...excluded, ...rejected]),
      relaxDomain
    })
    if (candidates.length === 0) {
      continue
    }
    walked = true
    const outcome = await context.ports.walk(
      candidates,
      context.catalog.profileId,
      maxDelayMs === undefined ? undefined : { maxDelayMs }
    )
    absorbWalkRejections(outcome, rejected, deferred)
    if (outcome.kind === 'passed') {
      deferred.delete(outcome.node)
      if (logAdmission) {
        await context.ports.log(`admitted ${outcome.node} (${outcome.detail})`)
      }
      return {
        kind: 'admitted',
        node: outcome.node,
        detail: outcome.detail,
        state: admitMember(state, outcome.node)
      }
    }
    if (outcome.kind !== 'exhausted') {
      return { kind: 'blocked' }
    }
  }
  return walked ? { kind: 'exhausted' } : { kind: 'empty' }
}

async function admitNext(
  context: RunContext,
  state: PoolState,
  ranked: readonly PoolCandidate[],
  extraExcluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  logAdmission = true
): Promise<AdmitStep> {
  const fastStep = await admitFromCandidates(
    context,
    state,
    ranked,
    new Set([...Object.keys(state.retiredAtMs), ...extraExcluded, ...deferred.keys()]),
    rejected,
    deferred,
    CURSOR_POOL_MAX_ADMISSION_DELAY_MS,
    logAdmission
  )
  if (fastStep.kind === 'admitted' || fastStep.kind === 'blocked' || deferred.size === 0) {
    return fastStep
  }
  const deferredRanked = [...deferred.entries()]
    .sort((a, b) => a[1] - b[1])
    .flatMap(([name]) => {
      const candidate = candidateOf(context, name)
      return candidate ? [candidate] : []
    })
  return admitFromCandidates(
    context,
    state,
    deferredRanked,
    new Set([...Object.keys(state.retiredAtMs), ...extraExcluded]),
    rejected,
    deferred,
    undefined,
    logAdmission
  )
}

async function fillSeats(
  context: RunContext,
  initial: PoolState,
  fillRetryAtMs: number
): Promise<{ readonly state: PoolState; readonly fillRetryAtMs: number }> {
  const { ports } = context
  if (initial.members.length >= CURSOR_STABLE_POOL_SIZE || ports.now() < fillRetryAtMs) {
    return { state: initial, fillRetryAtMs }
  }
  const ranked = await ensureRankedWithDomains(context, initial)
  const rejected = new Set<string>()
  const deferred = new Map<string, number>()
  const emptyExtra = new Set<string>()
  let state = initial
  while (state.members.length < CURSOR_STABLE_POOL_SIZE) {
    const step = await admitNext(context, state, ranked, emptyExtra, rejected, deferred)
    if (step.kind === 'admitted') {
      state = step.state
      continue
    }
    if (step.kind === 'exhausted') {
      const cooldownMs =
        state.members.length === 0 ? FILL_EMPTY_RETRY_COOLDOWN_MS : FILL_RETRY_COOLDOWN_MS
      await ports.log(
        `no candidate qualified, filling paused for ${cooldownMs / 60_000}m (${state.members.length}/${CURSOR_STABLE_POOL_SIZE} seats)`
      )
      return { state, fillRetryAtMs: ports.now() + cooldownMs }
    }
    return { state, fillRetryAtMs: 0 }
  }
  return { state, fillRetryAtMs: 0 }
}

async function readProtectedSet(ports: PoolPorts): Promise<ReadonlySet<string> | undefined> {
  return ports.readProtectedMembers
    ? ports.readProtectedMembers().catch(() => undefined)
    : new Set<string>()
}

/** 在位劣化安全淘汰：常规健康席位 ≥ 3 守 6h 单席冷却；健康席位 < 3 时启用 1h 紧急冷却并单次重载批量替换全部空闲 `bad` 席位。 */
async function retireFrequentDeadIncumbent(
  context: RunContext,
  state: PoolState,
  liveness: PoolLiveness | undefined
): Promise<PoolState> {
  const { ports, evidence } = context
  const nowMs = ports.now()
  if (!evidence?.size || !liveness || !canAttemptIncumbentRetire(state, evidence, nowMs)) {
    return state
  }
  const protectedMembers = await readProtectedSet(ports)
  const targets = protectedMembers
    ? selectRetireTargets(state, liveness, evidence, protectedMembers, nowMs)
    : []
  if (targets.length === 0) {
    return state
  }
  const ranked = filterHealthyReplacementCandidates(
    await ensureRankedWithDomains(context, removeMembers(state, [targets[0].name])),
    evidence
  )
  const rejected = new Set<string>()
  const deferred = new Map<string, number>()
  const excluded = new Set(targets.map((item) => item.name))
  const planned: PlannedRetireReplacement[] = []
  let probeState = state
  for (const target of targets) {
    const withoutTarget = removeMembers(probeState, [target.name])
    const step = await admitNext(
      context,
      withoutTarget,
      ranked,
      excluded,
      rejected,
      deferred,
      false
    )
    if (step.kind !== 'admitted') {
      await ports.log(
        `deferred retiring degraded member ${target.name} (${formatFrequentDeadDetail(target)}): no qualified replacement`
      )
      continue
    }
    excluded.add(step.node)
    probeState = admitMember(withoutTarget, step.node)
    planned.push({ target, replacement: step.node, detail: step.detail })
  }
  if (planned.length === 0) {
    return state
  }
  const { confirmed, deferred: activeDeferred } = splitConfirmedRetirePlans(
    planned,
    await readProtectedSet(ports)
  )
  for (const item of activeDeferred) {
    await ports.log(
      `deferred retiring degraded member ${item.target.name}: became active during replacement probe`
    )
  }
  if (confirmed.length === 0) {
    return state
  }
  for (const item of confirmed) {
    await ports.log(
      `retired degraded member ${item.target.name} (${formatFrequentDeadDetail(item.target)}), replaced with ${item.replacement} (${item.detail})`
    )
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
  const filled = await fillSeats(context, state, memory.fillRetryAtMs)
  state = filled.state
  const hasHealthyShortfall = (current: PoolState): boolean =>
    evidence !== undefined &&
    countHealthyPoolMembers(current, evidence) < INCUMBENT_HEALTHY_SEAT_FLOOR
  if (sameMembers(initial, state) || hasHealthyShortfall(state)) {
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
