// [INPUT] cursorNodeEvidenceCore::NodeEvidence (POS: 节点稳定度台账的评分与排序纯逻辑) ·
//         cursorStablePoolAdmit::AdmissionContext/admitNext/fillSeats (POS: 三档渐进准入与 UDP 软回退门禁) ·
//         cursorStablePoolCore::CURSOR_STABLE_POOL_SIZE/MAX_UDP_POOL_SEATS/PoolCandidate/PoolCatalogEntry/PoolLiveness/PoolWalkOutcome (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolRetireCore (POS: 在位劣化安全淘汰、超标 UDP 受控收敛与按需 DNS 预取纯决策) ·
//         cursorStablePoolState (POS: Cursor 稳定池的持久状态与纯转移)
// [OUTPUT] INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS · INCUMBENT_HEALTHY_SEAT_FLOOR · PoolCatalog · PoolLivenessProbe · PoolPorts · PoolRuntimeMemory · MaintenanceOutcome · INITIAL_POOL_MEMORY · maintainCursorStablePool
// [POS] Cursor 稳定池的维护编排：刷新稳定度台账 → 对账订阅与成员 → 记存活 → 三档渐进补位至 6 席（真实 IP 去重 + 严守 UDP/QUIC 1 席上限，仅在全订阅非 UDP 确实耗尽时软回退）→
//       带三道安全闸门（目标节点未在任一 Cursor 组在位选路双复核 + 常规 6h / 健康不足 4 席或存在超标 UDP 时 1h 冷却整批替换 + 先验 Bucket 0/1/2 优质/未测替补并复核 UDP 上限单调性）的在位劣化淘汰与超标 UDP 受控收敛；成员集合变化时落盘并让内核采用新配置。
// 探测、订阅读取、DNS 解析、控制器与时钟全部由端口注入，本模块不碰 IO，行为可以脱离 mihomo 直接测试。

import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { admitNext, fillSeats, type AdmissionContext, type AdmitStep } from './cursorStablePoolAdmit'
import {
  CURSOR_STABLE_POOL_SIZE,
  MAX_UDP_POOL_SEATS,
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
  countExcessUdpMembers,
  countHealthyPoolMembers,
  filterCleanFallbackTcpCandidates,
  filterHealthyReplacementCandidates,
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
    const targetNames = collectDnsPrefetchNames(state, baseRanked, memberCandidates(context, state))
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

interface RetireReplacementTiers {
  readonly primaryTcp: readonly PoolCandidate[]
  readonly fallbackTcp: readonly PoolCandidate[]
  readonly primaryUdp: readonly PoolCandidate[]
}

/**
 * 单席替换严格四档单调准入：
 * 1) Bucket 0/1/2 干净 TCP；
 * 2) 近 72h 零实损零宕机非 bad 且失败率 ≤ 5% 的干净老牌 TCP（严防未测 UDP 挤掉低延迟健康 TCP）；
 * 3) 仅非 `excess-udp` 场景才尝试 Bucket 0/1/2 UDP（传全量已试 TCP 列表给 `admitNext` 守住单席预算门禁：未超 1 席走常规兜底，真耗尽全部干净 TCP 才走 Tier-3 应急）。
 */
async function admitRetireReplacement(
  admitCtx: AdmissionContext,
  withoutTarget: PoolState,
  tiers: RetireReplacementTiers,
  excluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  allowUdpFallback: boolean
): Promise<AdmitStep> {
  if (tiers.primaryTcp.length > 0) {
    const step = await admitNext(admitCtx, withoutTarget, tiers.primaryTcp, excluded, rejected, deferred, {
      logAdmission: false,
      allowUdpFallback: false
    })
    if (step.kind === 'admitted' || step.kind === 'blocked') {
      return step
    }
  }
  if (tiers.fallbackTcp.length > 0) {
    const step = await admitNext(admitCtx, withoutTarget, tiers.fallbackTcp, excluded, rejected, deferred, {
      logAdmission: false,
      allowUdpFallback: false
    })
    if (step.kind === 'admitted' || step.kind === 'blocked') {
      return step
    }
  }
  if (!allowUdpFallback || tiers.primaryUdp.length === 0) {
    return { kind: 'exhausted' }
  }
  return admitNext(
    admitCtx,
    withoutTarget,
    [...tiers.primaryTcp, ...tiers.fallbackTcp, ...tiers.primaryUdp],
    excluded,
    rejected,
    deferred,
    { logAdmission: false, allowUdpFallback: true }
  )
}

/** 在位劣化安全淘汰与超标 UDP 受控收敛：常规 6h 冷却、健康不足 4 席或存在超标 UDP 时 1h 冷却，冷却一到整批替换全部未占用坏席位与超标 UDP。 */
async function retireFrequentDeadIncumbent(
  context: RunContext,
  state: PoolState,
  liveness: PoolLiveness | undefined
): Promise<PoolState> {
  const { ports } = context
  const evidence = context.evidence ?? new Map<string, NodeEvidence>()
  const nowMs = ports.now()
  const candidateMap = buildCandidateMap(context)
  const excessUdp = countExcessUdpMembers(state, candidateMap)
  if (
    !liveness ||
    (evidence.size === 0 && excessUdp === 0) ||
    !canAttemptIncumbentRetire(state, evidence, nowMs, candidateMap)
  ) {
    return state
  }
  const protectedMembers = await readProtectedSet(ports)
  const targets = protectedMembers
    ? selectRetireTargets(state, liveness, evidence, protectedMembers, nowMs, candidateMap)
    : []
  if (targets.length === 0) {
    return state
  }
  const allRanked = await ensureRankedWithDomains(context, removeMembers(state, [targets[0].name]))
  const primaryRanked = filterHealthyReplacementCandidates(allRanked, evidence)
  const tiers: RetireReplacementTiers = {
    primaryTcp: primaryRanked.filter((candidate) => candidate.transport !== 'udp'),
    fallbackTcp: filterCleanFallbackTcpCandidates(allRanked, evidence),
    primaryUdp: primaryRanked.filter((candidate) => candidate.transport === 'udp')
  }
  const admitCtx = admissionContextOf(context)
  const rejected = new Set<string>()
  const deferred = new Map<string, number>()
  const excluded = new Set(targets.map((item) => item.name))
  const planned: PlannedRetireReplacement[] = []
  let probeState = state
  for (const target of targets) {
    const withoutTarget = removeMembers(probeState, [target.name])
    const step = await admitRetireReplacement(
      admitCtx,
      withoutTarget,
      tiers,
      excluded,
      rejected,
      deferred,
      target.reason !== 'excess-udp'
    )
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
