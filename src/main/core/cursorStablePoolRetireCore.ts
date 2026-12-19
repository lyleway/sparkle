// [INPUT] cursorNodeEvidenceCore::NodeEvidence/SHORT_LIVED_EVICTION_THRESHOLD/DAILY_EVICTION_THRESHOLD/SOLID_MAX_EVICTIONS_72H/ISOLATED_DISCONNECT_RETIRE_THRESHOLD/ISOLATED_DISCONNECT_DEGRADED_THRESHOLD/GOOD_MAX_FAILURE_RATE/isHealthyReplacementEvidence (POS: 节点稳定度台账评分与短期熔断阈值) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Sparkle Cursor 专用组清单) ·
//         cursorStablePoolCore::applyResolvedDomains/PoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态)
// [OUTPUT] INCUMBENT_EVICTION_RETIRE_THRESHOLD · INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD · INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD · INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD · INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD · INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS · INCUMBENT_HEALTHY_SEAT_FLOOR · DNS_PREFETCH_LIMIT · FrequentDeadTarget · PlannedRetireReplacement · isFrequentDeadEvidence · countHealthyPoolMembers · isEvictionReloadCoolingDown · canAttemptIncumbentRetire · pickFrequentDeadIncumbents · selectRetireTargets · splitConfirmedRetirePlans · applyConfirmedRetires · formatFrequentDeadDetail · filterHealthyReplacementCandidates · collectDnsPrefetchNames · applyResolvedDomainsToMap
// [POS] Cursor 稳定池在位劣化安全淘汰与按需 DNS 预取的纯决策逻辑：常规池内健康席位 ≥ 3 时守住 6 小时重载冷却、单轮最多淘汰 1 席；健康席位 < 3（被迫共用单点风险）时启用 1 小时紧急冷却并允许单次重载批量替换全部空闲 `bad` 席位；
//       筛选满足确凿劣化条件、未受活跃流保护且移除后仍保留至少 1 个存活成员的在位节点，并过滤仅允许 Bucket 0/1/2 优质或未测候选作为替补防拿烂换烂；同时收集/合并需预解析真实 IP 故障域的少量入围节点。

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

/** 滚动 24 小时强换达到该次数且含短命死亡、同时 Wilson 上界已突破稳健红线（> 0.5%）时，允许清退占坑热备，不误伤上界 ≤ 0.5% 的高流量劳模。 */
export const INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD = 3

/** 滚动 72 小时单节点孤立真实业务断连达到该次数时，允许在安全闸门保护下清退专杀长连接的节点。 */
export const INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD = ISOLATED_DISCONNECT_RETIRE_THRESHOLD

/** 滚动 24 小时单节点孤立真实业务断连达到该次数且 Wilson 上界突破 0.5% 时，允许在安全闸门保护下提前清退，严保低上界高流量劳模。 */
export const INCUMBENT_DEGRADED_DISCONNECT_RETIRE_THRESHOLD = ISOLATED_DISCONNECT_DEGRADED_THRESHOLD

/** 常规频死在位淘汰触发整配置重载的最短间隔（6 小时），避免频繁重载切断 provider 组连接。 */
export const INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 池内健康席位低于 3 席（被迫共用单点风险）时的紧急淘汰重载最短间隔（1 小时），尽快补齐 3 个独立健康席位。 */
export const INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS = 60 * 60 * 1000

/** 独立支撑全部 Cursor 专用组所需的最低健康席位数（3 席）；低于此底线即进入紧急清退模式。 */
export const INCUMBENT_HEALTHY_SEAT_FLOOR = CURSOR_DEDICATED_GROUP_NAMES.length

/** 单轮按需解析真实 IP 故障域时预取的排名前 N 候选上限（控制 DNS 并发规模）。 */
export const DNS_PREFETCH_LIMIT = 24

export interface FrequentDeadTarget {
  readonly name: string
  readonly tier: NodeEvidence['tier']
  readonly shortLivedEvictions24h: number
  readonly evictions24h: number
  readonly evictions72h: number
  readonly clientDisconnects24h: number
  readonly clientDisconnects72h: number
}

/**
 * 节点是否达到在位安全淘汰的确凿劣化门槛（零误杀新节点、纯探针抖动与低上界高流量劳模）：
 * 1. 台账已硬判 `bad`（含 24h 短命 ≥ 2、24h 联合事故 ≥ 4、24h 单节点孤立断连 ≥ 3 或统计学 95% 置信度确认劣于 0.5%）；
 * 2. 滚动 72 小时联合事故（强换 + 孤立断连，5 分钟互斥去重）> `SOLID_MAX_EVICTIONS_72H`（≥ 4 次）且 Wilson 上界已突破 `GOOD_MAX_FAILURE_RATE`（0.5%，清退跨天慢性频死老油条，严保上界 ≤ 0.5% 的高流量劳模）；
 * 3. 滚动 24 小时强换 ≥ 3 次且含短命死亡（≥ 1），同时 Wilson 上界已超 `GOOD_MAX_FAILURE_RATE`（0.5%，严守不误伤高流量劳模）；
 * 4. 滚动 72 小时单节点孤立真实断连 ≥ 3 次且 Wilson 上界已超 `GOOD_MAX_FAILURE_RATE`（0.5%），或 24 小时存在至少 1 次孤立真实断连且联合事故（强换 + 孤立断连）≥ 2 次同时 Wilson 上界已超 0.5%（堵死断连与强换分记两本账的夹缝盲区，同时绝不误杀纯探针抖动与低上界高流量劳模；24 小时内 ≥ 3 次急性长流杀手已由条件 1 `tier === 'bad'` 直接兜底）。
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
  if (
    ev.tier === 'bad' ||
    shortLived24h >= INCUMBENT_EVICTION_RETIRE_THRESHOLD ||
    disruptions24h >= INCUMBENT_DAILY_EVICTION_RETIRE_THRESHOLD ||
    (disruptions72h > SOLID_MAX_EVICTIONS_72H && ev.upperBound > GOOD_MAX_FAILURE_RATE) ||
    (disconnects72h >= INCUMBENT_ISOLATED_DISCONNECT_RETIRE_THRESHOLD &&
      ev.upperBound > GOOD_MAX_FAILURE_RATE)
  ) {
    return true
  }
  return (
    (evictions24h >= INCUMBENT_DEGRADED_DAILY_EVICTION_THRESHOLD &&
      shortLived24h >= 1 &&
      ev.upperBound > GOOD_MAX_FAILURE_RATE) ||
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

/** 按优先级筛出达到确凿劣化门槛、未受活跃流保护、且整批移除后仍至少留 1 个存活成员的在位淘汰目标列表。 */
export function pickFrequentDeadIncumbents(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  protectedMembers: ReadonlySet<string>,
  options?: { readonly maxTargets?: number; readonly badOnly?: boolean }
): FrequentDeadTarget[] {
  if (state.members.length < 2) {
    return []
  }
  const maxTargets = options?.maxTargets ?? 1
  if (maxTargets <= 0) {
    return []
  }
  const ranked = state.members
    .map((member, index) => {
      const ev = evidence.get(member.name)
      return {
        name: member.name,
        index,
        ev,
        tier: ev?.tier ?? ('unknown' as const),
        shortLivedEvictions24h: ev?.shortLivedEvictions24h ?? 0,
        evictions24h: ev?.evictions24h ?? 0,
        evictions72h: ev?.evictions72h ?? 0,
        clientDisconnects24h: ev?.clientDisconnects24h ?? 0,
        clientDisconnects72h: ev?.clientDisconnects72h ?? 0
      }
    })
    .filter((item) => {
      if (!isFrequentDeadEvidence(item.ev)) {
        return false
      }
      if (options?.badOnly && item.tier !== 'bad') {
        return false
      }
      return !protectedMembers.has(item.name)
    })
    .sort(
      (a, b) =>
        Number(b.tier === 'bad') - Number(a.tier === 'bad') ||
        b.shortLivedEvictions24h - a.shortLivedEvictions24h ||
        b.clientDisconnects24h - a.clientDisconnects24h ||
        b.evictions24h + b.clientDisconnects24h - (a.evictions24h + a.clientDisconnects24h) ||
        b.clientDisconnects72h - a.clientDisconnects72h ||
        b.evictions72h + b.clientDisconnects72h - (a.evictions72h + a.clientDisconnects72h) ||
        b.index - a.index
    )
  let remainingAlive = state.members.filter(
    (member) => liveness.observed.get(member.name) === true
  ).length
  const selected: FrequentDeadTarget[] = []
  for (const item of ranked) {
    const isAlive = liveness.observed.get(item.name) === true
    if (remainingAlive === 0 || (isAlive && remainingAlive <= 1)) {
      continue
    }
    if (isAlive) {
      remainingAlive -= 1
    }
    selected.push({
      name: item.name,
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

/** 本轮是否满足冷却与劣化候选前置条件（避免冷却期或无劣化成员时多余查询控制器连接）。 */
export function canAttemptIncumbentRetire(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>,
  nowMs: number
): boolean {
  const cooldownMs =
    countHealthyPoolMembers(state, evidence) < INCUMBENT_HEALTHY_SEAT_FLOOR
      ? INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS
      : INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  return (
    !isEvictionReloadCoolingDown(state, nowMs, cooldownMs) &&
    state.members.some((member) => isFrequentDeadEvidence(evidence.get(member.name)))
  )
}

/** 根据当前池健康席位是否跌破 3 席底线决定本轮淘汰冷却与目标列表：常规 6h 单席，紧急 1h 批量清退全部空闲 `bad` 席位。 */
export function selectRetireTargets(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  protectedMembers: ReadonlySet<string>,
  nowMs: number
): FrequentDeadTarget[] {
  const emergency = countHealthyPoolMembers(state, evidence) < INCUMBENT_HEALTHY_SEAT_FLOOR
  const cooldownMs = emergency
    ? INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS
    : INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  if (isEvictionReloadCoolingDown(state, nowMs, cooldownMs)) {
    return []
  }
  if (emergency) {
    const badBatch = pickFrequentDeadIncumbents(state, liveness, evidence, protectedMembers, {
      maxTargets: state.members.length - 1,
      badOnly: true
    })
    if (badBatch.length > 0) {
      return badBatch
    }
  }
  return pickFrequentDeadIncumbents(state, liveness, evidence, protectedMembers, { maxTargets: 1 })
}

/** 在位安全淘汰仅允许换入 Bucket 0/1/2 的优质或未测候选，杜绝拿另一个 Bucket 3 劣化节点顶替。 */
export function filterHealthyReplacementCandidates(
  ranked: readonly PoolCandidate[],
  evidence: ReadonlyMap<string, NodeEvidence>
): PoolCandidate[] {
  return ranked.filter((candidate) => isHealthyReplacementEvidence(evidence.get(candidate.name)))
}

/** 收集本轮需要解析真实公网 IP 的节点名（当前池成员 + 排名前 N 候选）。 */
export function collectDnsPrefetchNames(
  state: PoolState,
  ranked: readonly PoolCandidate[]
): Set<string> {
  const targetNames = new Set<string>(state.members.map((member) => member.name))
  for (const candidate of ranked.slice(0, DNS_PREFETCH_LIMIT)) {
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
