// [INPUT] cursorNodeEvidenceCore::NodeEvidence/SHORT_LIVED_EVICTION_THRESHOLD/DAILY_EVICTION_THRESHOLD/SOLID_MAX_EVICTIONS_72H/ISOLATED_DISCONNECT_RETIRE_THRESHOLD/ISOLATED_DISCONNECT_DEGRADED_THRESHOLD/GOOD_MAX_FAILURE_RATE/isHealthyReplacementEvidence (POS: 节点稳定度台账评分与短期熔断阈值) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Sparkle Cursor 专用组清单) ·
//         cursorStablePoolCore::MAX_UDP_POOL_SEATS/applyResolvedDomains/countUdpPoolMembers/PoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池纯逻辑与 UDP 席位上限) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态)
// [OUTPUT] INCUMBENT_EVICTION_RETIRE_THRESHOLD · INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD · INCUMBENT_SHORT_LIVED_DISRUPTION_RETIRE_THRESHOLD · INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD · INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD · INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS · INCUMBENT_HEALTHY_SEAT_FLOOR · DNS_PREFETCH_LIMIT · IncumbentRetireReason · FrequentDeadTarget · PlannedRetireReplacement · isFrequentDeadEvidence · countHealthyPoolMembers · countExcessUdpMembers · hasEligibleNonUdpReplacement · isEvictionReloadCoolingDown · canAttemptIncumbentRetire · pickFrequentDeadIncumbents · pickExcessUdpIncumbents · selectRetireTargets · splitConfirmedRetirePlans · applyConfirmedRetires · formatFrequentDeadDetail · filterHealthyReplacementCandidates · collectDnsPrefetchNames · applyResolvedDomainsToMap
// [POS] Cursor 稳定池在位劣化安全淘汰、超标 UDP 受控收敛与按需 DNS 预取的纯决策逻辑：常规池内健康席位 ≥ 3 且未超 UDP 上限时守住 6 小时重载冷却、单轮最多淘汰 1 席；健康席位 < 3 或池内 UDP 席位超 MAX_UDP_POOL_SEATS 时启用 1 小时紧急冷却，单次重载批量清退空闲 bad 与超标 UDP 席位（超标 UDP 仅在订阅存在可用非 UDP 替补时才收敛）；
//       同时过滤仅允许 Bucket 0/1/2 优质或未测候选作为替补防拿烂换烂，并在 UDP 已满上限时优先预解析排名前列的非 UDP 候选真实 IP 故障域。

import {
  DAILY_EVICTION_THRESHOLD,
  GOOD_MAX_FAILURE_RATE,
  isHealthyReplacementEvidence,
  ISOLATED_DISCONNECT_DEGRADED_THRESHOLD,
  ISOLATED_DISCONNECT_RETIRE_THRESHOLD,
  SHORT_LIVED_EVICTION_THRESHOLD,
  SOLID_MAX_EVICTIONS_72H,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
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
  type PoolState
} from './cursorStablePoolState'

/** 滚动 24 小时内短命死亡（真实在位 < 45 分钟即挂）达到该次数时，允许在安全闸门保护下淘汰该在位成员（与选拔短期 bad 熔断共用同一阈值）。 */
export const INCUMBENT_EVICTION_RETIRE_THRESHOLD = SHORT_LIVED_EVICTION_THRESHOLD

/** 滚动 24 小时内无论存活时长累计强换达到该次数时，同样允许在安全闸门保护下淘汰该在位成员（堵死慢性频死老节点）。 */
export const INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD = DAILY_EVICTION_THRESHOLD

/** 滚动 24 小时已出现短命死亡（≥ 1）且联合实损事故（强换 + 孤立断连）达到该次数时，无视短连接分母 `upperBound` 直接允许清退占坑热备，不误杀单次短命偶发波动。 */
export const INCUMBENT_SHORT_LIVED_DISRUPTION_RETIRE_THRESHOLD = 2

/** 滚动 72 小时单节点孤立真实业务断连达到该次数时，无视短连接分母 `upperBound` 直接允许在安全闸门保护下清退专杀长连接的节点。 */
export const INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD = ISOLATED_DISCONNECT_RETIRE_THRESHOLD

/** 滚动 24 小时无短命死亡但存在孤立真实业务断连且联合实损事故达到该次数同时 Wilson 上界突破 0.5% 时，允许在安全闸门保护下提前清退中小样本脆节点，保留低上界高流量劳模的偶发非短命日内波动容忍。 */
export const INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD = ISOLATED_DISCONNECT_DEGRADED_THRESHOLD

/** 常规频死在位淘汰触发整配置重载的最短间隔（6 小时），避免频繁重载切断 provider 组连接。 */
export const INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 池内健康席位低于 3 席（被迫共用单点风险）时的紧急淘汰重载最短间隔（1 小时），尽快补齐 3 个独立健康席位。 */
export const INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS = 60 * 60 * 1000

/** 独立支撑全部 Cursor 专用组所需的最低健康席位数（3 席）；低于此底线即进入紧急清退模式。 */
export const INCUMBENT_HEALTHY_SEAT_FLOOR = CURSOR_DEDICATED_GROUP_NAMES.length

/** 单轮按需解析真实 IP 故障域时预取的排名前 N 候选上限（控制 DNS 并发规模）。 */
export const DNS_PREFETCH_LIMIT = 24

export type IncumbentRetireReason = 'degraded' | 'excess-udp'

export interface FrequentDeadTarget {
  readonly name: string
  readonly reason: IncumbentRetireReason
  readonly tier: NodeEvidence['tier']
  readonly shortLivedEvictions24h: number
  readonly evictions24h: number
  readonly evictions72h: number
  readonly clientDisconnects24h: number
  readonly clientDisconnects72h: number
}

/**
 * 节点是否达到在位安全淘汰的确凿劣化门槛（仅认真实业务实损，零误杀纯探针抖动、单次偶发故障与薄样本新节点）：
 * 1. 台账已硬判 `bad`（含 24h 短命 ≥ 2、24h 联合事故 ≥ 4、24h 单节点孤立断连 ≥ 3 或统计学 95% 置信度确认劣于 0.5%）；
 * 2. 滚动 72 小时联合实损事故（强换 + 孤立断连，5 分钟互斥去重）> `SOLID_MAX_EVICTIONS_72H`（≥ 4 次）或 72 小时单节点孤立真实断连 ≥ `INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD`（≥ 3 次），无视短连接分母 `upperBound` 豁免，彻底堵死高流量老节点靠万级短连接稀释掩盖跨天频断；
 * 3. 滚动 24 小时已出现短命死亡（≥ 1）且联合实损事故 ≥ `INCUMBENT_SHORT_LIVED_DISRUPTION_RETIRE_THRESHOLD`（≥ 2 次），无视短连接分母 `upperBound` 豁免（单次短命仅降出准稳健档不误杀，再叠加第 2 次实损即纳入安全淘汰）；
 * 4. 滚动 24 小时无短命死亡但存在至少 1 次孤立真实断连且联合实损事故 ≥ `INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD`（≥ 2 次）同时 Wilson 上界已超 `GOOD_MAX_FAILURE_RATE`（0.5%，提前清退中小样本脆节点，保留低上界高流量劳模的偶发非短命日内波动容忍）。
 */
export function isFrequentDeadEvidence(ev: NodeEvidence | undefined): boolean {
  if (!ev) {
    return false
  }
  const shortLived24h = ev.shortLivedEvictions24h ?? 0
  const evictions24h = ev.evictions24h ?? 0
  const evictions72h = ev.evictions72h ?? 0
  const disconnects24h = ev.clientDisconnects24h ?? 0
  const disconnects72h = ev.clientDisconnects72h ?? 0
  const disruptions24h = evictions24h + disconnects24h
  const disruptions72h = evictions72h + disconnects72h
  return (
    ev.tier === 'bad' ||
    shortLived24h >= INCUMBENT_EVICTION_RETIRE_THRESHOLD ||
    disruptions24h >= INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD ||
    disruptions72h > SOLID_MAX_EVICTIONS_72H ||
    disconnects72h >= INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD ||
    (shortLived24h >= 1 &&
      disruptions24h >= INCUMBENT_SHORT_LIVED_DISRUPTION_RETIRE_THRESHOLD) ||
    (disconnects24h >= 1 &&
      disruptions24h >= INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD &&
      ev.upperBound > GOOD_MAX_FAILURE_RATE)
  )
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
  if (!candidateByName) {
    return 0
  }
  const members = state.members.flatMap((member) => {
    const candidate = candidateByName.get(member.name)
    return candidate ? [candidate] : []
  })
  return Math.max(0, countUdpPoolMembers(members) - MAX_UDP_POOL_SEATS)
}

/** 判断订阅池外是否存在未在冷却中且属于 Bucket 0/1/2 的非 UDP 替补候选（纯 UDP 订阅直接跳过超标 UDP 收敛，零探测零噪音）。 */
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
    if (
      candidate.transport !== 'udp' &&
      !memberNames.has(candidate.name) &&
      !(candidate.name in state.retiredAtMs) &&
      isHealthyReplacementEvidence(evidence.get(candidate.name))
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
  readonly shortLivedEvictions24h: number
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
      shortLivedEvictions24h: ev?.shortLivedEvictions24h ?? 0,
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
      shortLivedEvictions24h: item.shortLivedEvictions24h,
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

/** 按优先级筛出达到确凿劣化门槛、未受活跃流保护、且整批移除后仍至少留 1 个存活成员的在位淘汰目标列表。 */
export function pickFrequentDeadIncumbents(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  protectedMembers: ReadonlySet<string>,
  options?: {
    readonly maxTargets?: number
    readonly badOnly?: boolean
    readonly candidateByName?: ReadonlyMap<string, PoolCandidate>
  }
): FrequentDeadTarget[] {
  const maxTargets = options?.maxTargets ?? 1
  if (state.members.length < 2 || maxTargets <= 0) {
    return []
  }
  const preferUdp = countExcessUdpMembers(state, options?.candidateByName) > 0
  const ranked = buildRetireRows(state, evidence, options?.candidateByName)
    .filter(
      (item) =>
        isFrequentDeadEvidence(item.ev) &&
        (!options?.badOnly || item.tier === 'bad') &&
        !protectedMembers.has(item.name)
    )
    .sort(
      (a, b) =>
        Number(b.tier === 'bad') - Number(a.tier === 'bad') ||
        b.shortLivedEvictions24h - a.shortLivedEvictions24h ||
        b.clientDisconnects24h - a.clientDisconnects24h ||
        b.evictions24h + b.clientDisconnects24h - (a.evictions24h + a.clientDisconnects24h) ||
        b.clientDisconnects72h - a.clientDisconnects72h ||
        b.evictions72h + b.clientDisconnects72h - (a.evictions72h + a.clientDisconnects72h) ||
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

export interface PlannedRetireReplacement {
  readonly target: FrequentDeadTarget
  readonly replacement: string
  readonly detail: string
}

export function splitConfirmedRetirePlans(
  planned: readonly PlannedRetireReplacement[],
  recheckedProtected: ReadonlySet<string> | undefined
): {
  readonly confirmed: readonly PlannedRetireReplacement[]
  readonly deferred: readonly PlannedRetireReplacement[]
} {
  const confirmed: PlannedRetireReplacement[] = []
  const deferred: PlannedRetireReplacement[] = []
  for (const item of planned) {
    if (recheckedProtected && !recheckedProtected.has(item.target.name)) {
      confirmed.push(item)
    } else {
      deferred.push(item)
    }
  }
  return { confirmed, deferred }
}

export function applyConfirmedRetires(
  state: PoolState,
  confirmed: readonly PlannedRetireReplacement[],
  nowMs: number
): PoolState {
  let nextState = evictMembers(
    state,
    confirmed.map((item) => item.target.name),
    nowMs
  )
  for (const item of confirmed) {
    nextState = admitMember(nextState, item.replacement)
  }
  return markEvictionReload(nextState, nowMs)
}

export function formatFrequentDeadDetail(target: FrequentDeadTarget): string {
  return `tier=${target.tier}, short=${target.shortLivedEvictions24h}, ev24h=${target.evictions24h}, ev72h=${target.evictions72h}, disc24h=${target.clientDisconnects24h}, disc72h=${target.clientDisconnects72h}`
}

/** 本轮是否满足冷却与劣化或超标 UDP 收敛前置条件（避免冷却期或无候选时多余查询控制器连接）。 */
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
 * - 常规（健康席位 ≥ 3 且未超 UDP 上限）：守 6h 冷却、单轮最多淘汰 1 席劣化成员；
 * - 紧急（健康席位 < 3 或 UDP 席位超 MAX_UDP_POOL_SEATS 且存在可用 TCP 替补）：守 1h 冷却，单次重载批量清退空闲 `bad` 席位与冗余超标 UDP 席位。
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
  let degraded: FrequentDeadTarget[] = []
  if (healthyShortfall) {
    degraded = pickFrequentDeadIncumbents(state, liveness, evidence, protectedMembers, {
      maxTargets: state.members.length - 1,
      badOnly: true,
      candidateByName
    })
  }
  if (degraded.length === 0) {
    degraded = pickFrequentDeadIncumbents(state, liveness, evidence, protectedMembers, {
      maxTargets: 1,
      candidateByName
    })
  }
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

/** 在位安全淘汰仅允许换入 Bucket 0/1/2 的优质或未测候选，杜绝拿另一个 Bucket 3 劣化节点顶替。 */
export function filterHealthyReplacementCandidates(
  ranked: readonly PoolCandidate[],
  evidence: ReadonlyMap<string, NodeEvidence>
): PoolCandidate[] {
  return ranked.filter((candidate) => isHealthyReplacementEvidence(evidence.get(candidate.name)))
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
