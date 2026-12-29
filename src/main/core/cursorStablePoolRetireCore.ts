// [INPUT] cursorNodeEvidenceCore::NodeEvidence/isHealthyReplacementEvidence (POS: 节点稳定度台账评分与健康替补门槛) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Sparkle Cursor 专用组清单) ·
//         cursorStablePoolCore::MAX_UDP_POOL_SEATS/applyResolvedDomains/countUdpPoolMembers/PoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池纯逻辑与 UDP 席位上限) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态)
// [OUTPUT] INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS · INCUMBENT_HEALTHY_SEAT_FLOOR · DNS_PREFETCH_LIMIT · MAX_TCP_FALLBACK_FAILURE_RATE · IncumbentRetireReason · RetireDeferReason · FrequentDeadTarget · PlannedRetireReplacement · DeferredRetireReplacement · RetireConfirmContext · isFrequentDeadEvidence · isCleanFallbackTcpEvidence · countHealthyPoolMembers · countExcessUdpMembers · hasEligibleNonUdpReplacement · isEvictionReloadCoolingDown · canAttemptIncumbentRetire · pickFrequentDeadIncumbents · pickExcessUdpIncumbents · selectRetireTargets · splitConfirmedRetirePlans · applyConfirmedRetires · formatFrequentDeadDetail · filterHealthyReplacementCandidates · filterCleanFallbackTcpCandidates · collectDnsPrefetchNames · applyResolvedDomainsToMap
// [POS] Cursor 稳定池在位劣化安全淘汰、超标 UDP 受控收敛与按需 DNS 预取的纯决策逻辑：
//       1) 淘汰与禁入 100% 合一为单一事实源（`isFrequentDeadEvidence(ev) === (ev?.tier === 'bad')`）；
//       2) 常规（健康席位 ≥ 4 即保底 3 主 + 1 热备且未超 UDP 上限）守 6h 冷却，健康席位 < 4 或存在超标 UDP（且订阅有可用非 UDP 替补）守 1h 紧急冷却；
//       3) 冷却一到，单次重载整批清退全部未受在位选路保护的 `bad` 席位与超标 UDP 席位（至少保底 1 个存活成员，提交前二次复核选路与 UDP 上限单调性），替补严格遵循「Bucket 0/1/2 TCP → 72h 零实损零宕机非 bad 且失败率 ≤ 5% 的老牌 TCP → 至多 1 席 Bucket 0/1/2 UDP → 全订阅无可用 TCP 才应急 UDP」，杜绝未测 UDP 挤掉零断连健康 TCP，同时对含 72h 实损/宕机或高失败率 Bucket 3 节点继续严格拒收防拿烂换烂。

import { isHealthyReplacementEvidence, type NodeEvidence } from './cursorNodeEvidenceCore'
import { CURSOR_DEDICATED_GROUP_NAMES } from './cursorProxyGroup'
import {
  applyResolvedDomains,
  countUdpPoolMembers,
  MAX_UDP_POOL_SEATS,
  type PoolCandidate,
  type PoolCatalogEntry,
  type PoolLiveness
} from './cursorStablePoolCore'
import {
  admitMember,
  evictMembers,
  markEvictionReload,
  removeMembers,
  type PoolState
} from './cursorStablePoolState'

/** 常规在位淘汰触发整配置重载的最短间隔（6 小时），避免频繁重载切断非 Cursor provider 组连接。 */
export const INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 池内健康席位低于 4 席（0 健康热备）或存在超标 UDP 席位时的紧急淘汰重载最短间隔（1 小时）。 */
export const INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS = 60 * 60 * 1000

/** 6 席稳定池保底健康席位数（3 主用 + 至少 1 席健康热备 = 4）；低于此底线进入 1 小时紧急清退冷却。 */
export const INCUMBENT_HEALTHY_SEAT_FLOOR = CURSOR_DEDICATED_GROUP_NAMES.length + 1

/** 单轮按需解析真实 IP 故障域时预取的排名前 N 候选上限（控制 DNS 并发规模）。 */
export const DNS_PREFETCH_LIMIT = 24

/** 当 Bucket 0/1/2 TCP 耗尽时，允许作为 TCP 兜底替补（严格优先于 UDP）的近 72h 零实损零宕机非 `bad` TCP 长期失败率上限（5%）。 */
export const MAX_TCP_FALLBACK_FAILURE_RATE = 0.05

export type IncumbentRetireReason = 'degraded' | 'excess-udp'

export interface FrequentDeadTarget {
  readonly name: string
  readonly reason: IncumbentRetireReason
  readonly tier: NodeEvidence['tier']
  readonly evictions24h: number
  readonly evictions72h: number
  readonly clientDisconnects24h: number
  readonly clientDisconnects72h: number
}

/** 节点是否达到在位安全淘汰与无损疏散的统一劣化门槛（与台账 `bad` 硬禁赛 100% 合一，零回流乒乓）。 */
export function isFrequentDeadEvidence(ev: NodeEvidence | undefined): boolean {
  return ev?.tier === 'bad'
}

/** 近 72h 零实损、零宕机波段、非 `bad` 且长期失败率 ≤ 5% 的干净老牌 TCP 兜底候选（Bucket 0/1/2 TCP 耗尽时优先于任意 UDP）。 */
export function isCleanFallbackTcpEvidence(ev: NodeEvidence | undefined): boolean {
  if (!ev) return true
  if (ev.tier === 'bad') return false
  const losses72h = (ev.evictions72h ?? 0) + (ev.clientDisconnects72h ?? 0)
  return losses72h === 0 && (ev.outages72h ?? 0) === 0 && ev.failureRate <= MAX_TCP_FALLBACK_FAILURE_RATE
}

/** 统计当前稳定池中未达到确凿劣化门槛的健康席位数（与实时防撞/自愈复用同一 `isFrequentDeadEvidence` 口径）。 */
export function countHealthyPoolMembers(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>
): number {
  return state.members.filter((member) => !isFrequentDeadEvidence(evidence.get(member.name))).length
}

/** 统计当前稳定池中超出 {@link MAX_UDP_POOL_SEATS} 上限的冗余 UDP/QUIC 席位数。 */
export function countExcessUdpMembers(
  state: PoolState,
  candidateByName?: ReadonlyMap<string, PoolCandidate>
): number {
  if (!candidateByName) return 0
  const members = state.members.flatMap((m) => {
    const c = candidateByName.get(m.name)
    return c ? [c] : []
  })
  return Math.max(0, countUdpPoolMembers(members) - MAX_UDP_POOL_SEATS)
}

/** 判断订阅池外是否存在未在冷却中且属于 Bucket 0/1/2 或近 72h 零实损零宕机干净兜底的非 UDP 替补候选（纯 UDP 订阅直接跳过超标 UDP 收敛，零探测零噪音）。 */
export function hasEligibleNonUdpReplacement(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>,
  candidateByName?: ReadonlyMap<string, PoolCandidate>
): boolean {
  if (!candidateByName) {
    return false
  }
  const memberNames = new Set(state.members.map((member) => member.name))
  for (const candidate of candidateByName.values()) {
    const ev = evidence.get(candidate.name)
    if (
      candidate.transport !== 'udp' &&
      !memberNames.has(candidate.name) &&
      !(candidate.name in state.retiredAtMs) &&
      (isHealthyReplacementEvidence(ev) || isCleanFallbackTcpEvidence(ev))
    ) {
      return true
    }
  }
  return false
}

/** 是否仍在频死重载冷却期内（支持常规 6 小时与健康席位不足时的 1 小时紧急冷却，绝对差值防御时钟倒拨）。 */
export function isEvictionReloadCoolingDown(
  state: PoolState,
  nowMs: number,
  cooldownMs: number = INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
): boolean {
  return (
    state.lastEvictionReloadAtMs !== undefined &&
    Math.abs(nowMs - state.lastEvictionReloadAtMs) < cooldownMs
  )
}

interface RankedRetireRow {
  readonly name: string
  readonly index: number
  readonly ev: NodeEvidence | undefined
  readonly isUdp: boolean
  readonly tier: NodeEvidence['tier']
  readonly evictions24h: number
  readonly evictions72h: number
  readonly clientDisconnects24h: number
  readonly clientDisconnects72h: number
}

function buildRetireRows(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>,
  candidateByName?: ReadonlyMap<string, PoolCandidate>
): RankedRetireRow[] {
  return state.members.map((member, index) => {
    const ev = evidence.get(member.name)
    return {
      name: member.name,
      index,
      ev,
      isUdp: candidateByName?.get(member.name)?.transport === 'udp',
      tier: ev?.tier ?? ('unknown' as const),
      evictions24h: ev?.evictions24h ?? 0,
      evictions72h: ev?.evictions72h ?? 0,
      clientDisconnects24h: ev?.clientDisconnects24h ?? 0,
      clientDisconnects72h: ev?.clientDisconnects72h ?? 0
    }
  })
}

function takeTargetsKeepingOneAlive(
  rows: readonly RankedRetireRow[],
  liveness: PoolLiveness,
  initialRemainingAlive: number,
  maxTargets: number,
  reason: IncumbentRetireReason
): FrequentDeadTarget[] {
  let remainingAlive = initialRemainingAlive
  const selected: FrequentDeadTarget[] = []
  for (const item of rows) {
    const isAlive = liveness.observed.get(item.name) === true
    if (remainingAlive === 0 || (isAlive && remainingAlive <= 1)) {
      continue
    }
    if (isAlive) {
      remainingAlive -= 1
    }
    selected.push({
      name: item.name,
      reason,
      tier: item.tier,
      evictions24h: item.evictions24h,
      evictions72h: item.evictions72h,
      clientDisconnects24h: item.clientDisconnects24h,
      clientDisconnects72h: item.clientDisconnects72h
    })
    if (selected.length >= maxTargets) {
      break
    }
  }
  return selected
}

/** 按优先级筛出达到确凿劣化门槛、未受在位选路保护、且整批移除后仍至少留 1 个存活成员的在位淘汰目标列表。 */
export function pickFrequentDeadIncumbents(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  protectedMembers: ReadonlySet<string>,
  options?: {
    readonly maxTargets?: number
    readonly candidateByName?: ReadonlyMap<string, PoolCandidate>
  }
): FrequentDeadTarget[] {
  const maxTargets = options?.maxTargets ?? Math.max(0, state.members.length - 1)
  if (state.members.length < 2 || maxTargets <= 0) {
    return []
  }
  const preferUdp = countExcessUdpMembers(state, options?.candidateByName) > 0
  const ranked = buildRetireRows(state, evidence, options?.candidateByName)
    .filter((item) => isFrequentDeadEvidence(item.ev) && !protectedMembers.has(item.name))
    .sort(
      (a, b) =>
        b.evictions24h + b.clientDisconnects24h - (a.evictions24h + a.clientDisconnects24h) ||
        b.evictions72h + b.clientDisconnects72h - (a.evictions72h + a.clientDisconnects72h) ||
        b.clientDisconnects72h - a.clientDisconnects72h ||
        (preferUdp ? Number(b.isUdp) - Number(a.isUdp) : 0) ||
        b.index - a.index
    )
  const remainingAlive = state.members.filter(
    (member) => liveness.observed.get(member.name) === true
  ).length
  return takeTargetsKeepingOneAlive(ranked, liveness, remainingAlive, maxTargets, 'degraded')
}

/** 筛出超出 {@link MAX_UDP_POOL_SEATS} 上限的空闲冗余 UDP 席位（优先清退劣化/非金牌/高实损/靠后席位，保留最优 1 席 UDP 且至少保底 1 个存活成员）。 */
export function pickExcessUdpIncumbents(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  candidateByName: ReadonlyMap<string, PoolCandidate>,
  protectedMembers: ReadonlySet<string>,
  options?: { readonly excludeNames?: ReadonlySet<string>; readonly maxTargets?: number }
): FrequentDeadTarget[] {
  const excess = countExcessUdpMembers(state, candidateByName)
  const excluded = options?.excludeNames ?? new Set<string>()
  const limit = Math.min(excess, options?.maxTargets ?? excess)
  if (state.members.length < 2 || limit <= 0) {
    return []
  }
  const remainingAlive = state.members.filter(
    (member) => !excluded.has(member.name) && liveness.observed.get(member.name) === true
  ).length
  const ranked = buildRetireRows(state, evidence, candidateByName)
    .filter(
      (item) => item.isUdp && !excluded.has(item.name) && !protectedMembers.has(item.name)
    )
    .sort(
      (a, b) =>
        Number(isFrequentDeadEvidence(b.ev)) - Number(isFrequentDeadEvidence(a.ev)) ||
        Number(a.tier === 'proven') - Number(b.tier === 'proven') ||
        b.evictions72h + b.clientDisconnects72h - (a.evictions72h + a.clientDisconnects72h) ||
        (b.ev?.upperBound ?? 1) - (a.ev?.upperBound ?? 1) ||
        b.index - a.index
    )
  return takeTargetsKeepingOneAlive(ranked, liveness, remainingAlive, limit, 'excess-udp')
}

export type RetireDeferReason = 'became-active' | 'udp-cap'

export interface PlannedRetireReplacement {
  readonly target: FrequentDeadTarget
  readonly replacement: string
  readonly detail: string
  /** 仅当 `admitNext` 耗尽全部健康非 UDP 候选后显式通过 Tier-3 软 UDP 兜底准入时为 true。 */
  readonly usedUdpFallback?: boolean
}

export interface DeferredRetireReplacement extends PlannedRetireReplacement {
  readonly deferReason: RetireDeferReason
}

export interface RetireConfirmContext {
  readonly state: PoolState
  readonly candidateByName: ReadonlyMap<string, PoolCandidate>
}

export function splitConfirmedRetirePlans(
  planned: readonly PlannedRetireReplacement[],
  recheckedProtected: ReadonlySet<string> | undefined,
  context?: RetireConfirmContext
): {
  readonly confirmed: readonly PlannedRetireReplacement[]
  readonly deferred: readonly DeferredRetireReplacement[]
} {
  const activeSafe: PlannedRetireReplacement[] = []
  const deferred: DeferredRetireReplacement[] = []
  for (const item of planned) {
    if (recheckedProtected && !recheckedProtected.has(item.target.name)) {
      activeSafe.push(item)
    } else {
      deferred.push({ ...item, deferReason: 'became-active' })
    }
  }
  if (!context || activeSafe.length === 0) {
    return { confirmed: activeSafe, deferred }
  }
  const isUdp = (name: string): boolean => context.candidateByName.get(name)?.transport === 'udp'
  const netUdpDelta = (item: PlannedRetireReplacement): number =>
    Number(isUdp(item.replacement)) - Number(isUdp(item.target.name))
  // 若本轮有「清退 UDP 换入 TCP」计划因并发变活跃被跳过，不仅 UDP 配额未释放、其预占的健康 TCP 也已空出，禁止顺延突破 UDP 上限
  const hadProtectedUdpReduction = deferred.some(
    (item) => isUdp(item.target.name) && !isUdp(item.replacement)
  )
  // 先处理净减 UDP 的替换，再处理 UDP 净增替换，确保并发跳过某 UDP 淘汰目标时不会令剩余 UDP 替补突破 MAX_UDP_POOL_SEATS
  const ordered = [...activeSafe].sort((a, b) => netUdpDelta(a) - netUdpDelta(b))
  let runningUdp = countUdpPoolMembers(
    context.state.members.flatMap((member) => {
      const candidate = context.candidateByName.get(member.name)
      return candidate ? [candidate] : []
    })
  )
  const confirmed: PlannedRetireReplacement[] = []
  for (const item of ordered) {
    const targetUdp = isUdp(item.target.name)
    const replacementUdp = isUdp(item.replacement)
    const nextUdp = runningUdp - Number(targetUdp) + Number(replacementUdp)
    const allowTier3Fallback =
      item.target.reason === 'degraded' &&
      item.usedUdpFallback === true &&
      !hadProtectedUdpReduction
    if (
      (item.target.reason === 'excess-udp' && replacementUdp) ||
      (replacementUdp && !targetUdp && nextUdp > MAX_UDP_POOL_SEATS && !allowTier3Fallback)
    ) {
      deferred.push({ ...item, deferReason: 'udp-cap' })
      continue
    }
    runningUdp = nextUdp
    confirmed.push(item)
  }
  return { confirmed, deferred }
}

export function applyConfirmedRetires(
  state: PoolState,
  confirmed: readonly PlannedRetireReplacement[],
  nowMs: number
): PoolState {
  // 仅真正劣化的淘汰目标写入 2h 防抖冷却 `retiredAtMs`；健康的超标 UDP 收敛直接移除，不误扣失败冷却。
  const degradedNames = confirmed
    .filter((item) => item.target.reason === 'degraded')
    .map((item) => item.target.name)
  const nonDegradedNames = confirmed
    .filter((item) => item.target.reason !== 'degraded')
    .map((item) => item.target.name)
  let nextState = evictMembers(state, degradedNames, nowMs)
  nextState = removeMembers(nextState, nonDegradedNames)
  for (const item of confirmed) {
    nextState = admitMember(nextState, item.replacement)
  }
  return markEvictionReload(nextState, nowMs)
}

export function formatFrequentDeadDetail(target: FrequentDeadTarget): string {
  return `tier=${target.tier}, ev24h=${target.evictions24h}, ev72h=${target.evictions72h}, disc24h=${target.clientDisconnects24h}, disc72h=${target.clientDisconnects72h}`
}

/** 本轮是否满足冷却与劣化或超标 UDP 收敛前置条件（避免冷却期或无候选时多余查询控制器）。 */
export function canAttemptIncumbentRetire(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>,
  nowMs: number,
  candidateByName?: ReadonlyMap<string, PoolCandidate>
): boolean {
  const needsUdpConvergence =
    countExcessUdpMembers(state, candidateByName) > 0 &&
    hasEligibleNonUdpReplacement(state, evidence, candidateByName)
  const emergency =
    countHealthyPoolMembers(state, evidence) < INCUMBENT_HEALTHY_SEAT_FLOOR || needsUdpConvergence
  const cooldownMs = emergency
    ? INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS
    : INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  return (
    !isEvictionReloadCoolingDown(state, nowMs, cooldownMs) &&
    (needsUdpConvergence ||
      state.members.some((member) => isFrequentDeadEvidence(evidence.get(member.name))))
  )
}

/**
 * 决策本轮在位安全淘汰与超标 UDP 收敛目标列表：
 * - 常规（健康席位 ≥ 4 且未超 UDP 上限）守 6h 冷却，紧急（健康席位 < 4 或存在超标 UDP 且有可用 TCP 替补）守 1h 冷却；
 * - 冷却一到，单次重载整批清退全部未受在位选路保护的 `bad` 席位与冗余超标 UDP 席位（一次重载清净，避免逐个淘汰放大重载次数）。
 */
export function selectRetireTargets(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  protectedMembers: ReadonlySet<string>,
  nowMs: number,
  candidateByName?: ReadonlyMap<string, PoolCandidate>
): FrequentDeadTarget[] {
  const excessUdp = countExcessUdpMembers(state, candidateByName)
  const needsUdpConvergence =
    excessUdp > 0 && hasEligibleNonUdpReplacement(state, evidence, candidateByName)
  const healthyShortfall = countHealthyPoolMembers(state, evidence) < INCUMBENT_HEALTHY_SEAT_FLOOR
  const cooldownMs =
    healthyShortfall || needsUdpConvergence
      ? INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS
      : INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  if (isEvictionReloadCoolingDown(state, nowMs, cooldownMs)) {
    return []
  }
  const degraded = pickFrequentDeadIncumbents(state, liveness, evidence, protectedMembers, {
    maxTargets: state.members.length - 1,
    candidateByName
  })
  if (!needsUdpConvergence || !candidateByName) {
    return degraded
  }
  const degradedUdpCount = degraded.filter(
    (target) => candidateByName.get(target.name)?.transport === 'udp'
  ).length
  const remainingExcess = excessUdp - degradedUdpCount
  if (remainingExcess <= 0) {
    return degraded
  }
  const excludeNames = new Set(degraded.map((target) => target.name))
  const excessTargets = pickExcessUdpIncumbents(
    state,
    liveness,
    evidence,
    candidateByName,
    protectedMembers,
    { excludeNames, maxTargets: remainingExcess }
  )
  return [...degraded, ...excessTargets]
}

/** 在位安全淘汰优先换入 Bucket 0/1/2 的优质或未测候选。 */
export function filterHealthyReplacementCandidates(
  ranked: readonly PoolCandidate[],
  evidence: ReadonlyMap<string, NodeEvidence>
): PoolCandidate[] {
  return ranked.filter((candidate) => isHealthyReplacementEvidence(evidence.get(candidate.name)))
}

/** 筛出未进入 Bucket 0/1/2、但近 72h 零实损零宕机且长期失败率 ≤ 5% 的干净非 UDP（TCP）兜底候选（严格排在任意 UDP 之前）。 */
export function filterCleanFallbackTcpCandidates(
  ranked: readonly PoolCandidate[],
  evidence: ReadonlyMap<string, NodeEvidence>
): PoolCandidate[] {
  return ranked.filter((candidate) => {
    if (candidate.transport === 'udp') return false
    const ev = evidence.get(candidate.name)
    return !isHealthyReplacementEvidence(ev) && isCleanFallbackTcpEvidence(ev)
  })
}

/** 收集本轮需要解析真实公网 IP 的节点名（当前池成员 + 排名前 N 候选；UDP 已达上限时优先预解析非 UDP 候选避免配额被 UDP 占满）。 */
export function collectDnsPrefetchNames(
  state: PoolState,
  ranked: readonly PoolCandidate[],
  memberCandidates?: readonly PoolCandidate[]
): Set<string> {
  const targetNames = new Set<string>(state.members.map((member) => member.name))
  const udpCapped =
    memberCandidates !== undefined && countUdpPoolMembers(memberCandidates) >= MAX_UDP_POOL_SEATS
  const ordered = udpCapped
    ? [
        ...ranked.filter((candidate) => candidate.transport !== 'udp'),
        ...ranked.filter((candidate) => candidate.transport === 'udp')
      ]
    : ranked
  for (const candidate of ordered.slice(0, DNS_PREFETCH_LIMIT)) {
    targetNames.add(candidate.name)
  }
  return targetNames
}

/** 提取需解析的去重非空 server 列表，并把真实 IP 解析结果合并写入候选映射。 */
export function applyResolvedDomainsToMap(
  targetNames: ReadonlySet<string>,
  byName: ReadonlyMap<string, PoolCatalogEntry>,
  resolvedByHost: ReadonlyMap<string, readonly string[]>,
  targetMap: Map<string, PoolCandidate>
): void {
  if (resolvedByHost.size === 0) {
    return
  }
  for (const name of targetNames) {
    const entry = byName.get(name)
    const server = typeof entry?.record.server === 'string' ? entry.record.server : undefined
    if (entry) {
      targetMap.set(name, applyResolvedDomains(entry.candidate, server, resolvedByHost))
    }
  }
}
