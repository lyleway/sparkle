// [INPUT] cursorNodeEvidenceCore::MAX_HEALTHY_HEAD_TIMEOUTS_72H/NodeEvidence (POS: 节点稳定度台账评分与体检超时阈值) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Sparkle Cursor 专用组清单) ·
//         cursorStablePoolCore::applyResolvedDomains/PoolCandidate/PoolCatalogEntry/PoolLiveness (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态) ·
//         proxyProbeQualityCore::ProbeQualitySummary (POS: 节点实时探活历史质量判定)
// [OUTPUT] INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS · INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS · INCUMBENT_HEALTHY_SEAT_FLOOR · IncumbentRetireReason · RetireDeferReason · FrequentDeadTarget · PlannedRetireReplacement · DeferredRetireReplacement · isFrequentDeadEvidence · countHealthyPoolMembers · isEvictionReloadCoolingDown · canAttemptIncumbentRetire · pickFrequentDeadIncumbents · selectRetireTargets · splitConfirmedRetirePlans · applyConfirmedRetires · formatFrequentDeadDetail · applyResolvedDomainsToMap
// [POS] Cursor 稳定池在位劣化安全淘汰纯决策逻辑（协议无关、质量唯一准绳）：
//       1) 淘汰与禁入严格合一：`isFrequentDeadEvidence(ev, probeQuality)` 覆盖 `tier === 'bad'`、在位实时探活高频超时/极端尖峰（`poorForIncumbent`）以及近 72h 实损叠加高频体检超时（> 3）或传输宕机波段（`outages72h >= 1`），确保淘汰条件 ⊆ 准入拒收条件（零回流乒乓且绝不误杀单次偶发新节点）；
//       2) 常规（健康席位 ≥ 4 即保底 3 主 + 1 热备）守 6h 冷却，健康席位 < 4 进入 1h 紧急冷却；
//       3) 冷却一到，单次重载整批清退全部未受在位选路保护的劣化席位（至少保底 1 个存活成员，提交前二次复核选路保护），具体候选准入统一委托 `cursorStablePoolPolicy` + `cursorStablePoolTieredAdmit::admitSeatByTier`。

import { MAX_HEALTHY_HEAD_TIMEOUTS_72H, type NodeEvidence } from './cursorNodeEvidenceCore'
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
import type { ProbeQualitySummary } from './proxyProbeQualityCore'

/** 常规在位淘汰触发整配置重载的最短间隔（6 小时），避免频繁重载切断非 Cursor provider 组连接。 */
export const INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 池内健康席位低于 4 席（0 健康热备）时的紧急淘汰重载最短间隔（1 小时）。 */
export const INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS = 60 * 60 * 1000

/** 6 席稳定池保底健康席位数（3 主用 + 至少 1 席健康热备 = 4）；低于此底线进入 1 小时紧急清退冷却。 */
export const INCUMBENT_HEALTHY_SEAT_FLOOR = CURSOR_DEDICATED_GROUP_NAMES.length + 1

export type IncumbentRetireReason = 'degraded'

export interface FrequentDeadTarget {
  readonly name: string
  readonly reason: IncumbentRetireReason
  readonly tier: NodeEvidence['tier']
  readonly evictions24h: number
  readonly evictions72h: number
  readonly clientDisconnects24h: number
  readonly clientDisconnects72h: number
  readonly headTimeouts72h?: number
  readonly probeTimeouts?: number
  readonly probeSamples?: number
  readonly probeMaxDelayMs?: number
}

/**
 * 节点是否达到在位安全淘汰与无损疏散的统一劣化门槛（满足 淘汰 ⊆ 准入拒收，零回流乒乓）：
 * 1) 离线台账硬判 `bad`（含高危强切下界 ≥ 3%、小样本全败、极端高失败率 ≥ 15% 与双维 24h/72h 频发）；
 * 2) 实时探活历史显著滑坡（`poorForIncumbent`：超时 ≥ 2 且超时率 ≥ 20%，或出现 ≥ 4000ms 极端卡死尖峰）；
 * 3) 近 72h 已有真实业务实损（强切或断连 ≥ 1）且同时伴随独立底层基础设施劣化（高频体检超时 > 3 次或传输宕机波段 ≥ 1）。
 */
export function isFrequentDeadEvidence(
  ev: NodeEvidence | undefined,
  probeQuality?: ProbeQualitySummary
): boolean {
  if (ev?.tier === 'bad') {
    return true
  }
  if (probeQuality?.poorForIncumbent) {
    return true
  }
  if (!ev) {
    return false
  }
  const losses72h = (ev.evictions72h ?? 0) + (ev.clientDisconnects72h ?? 0)
  return (
    losses72h >= 1 &&
    ((ev.headTimeouts72h ?? 0) > MAX_HEALTHY_HEAD_TIMEOUTS_72H || (ev.outages72h ?? 0) >= 1)
  )
}

/** 统计当前稳定池中未达到确凿劣化门槛的健康席位数（与实时防撞/自愈复用同一 `isFrequentDeadEvidence` 口径）。 */
export function countHealthyPoolMembers(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>,
  probeQuality?: ReadonlyMap<string, ProbeQualitySummary>
): number {
  return state.members.filter(
    (member) => !isFrequentDeadEvidence(evidence.get(member.name), probeQuality?.get(member.name))
  ).length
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
  readonly probeQuality: ProbeQualitySummary | undefined
  readonly tier: NodeEvidence['tier']
  readonly evictions24h: number
  readonly evictions72h: number
  readonly clientDisconnects24h: number
  readonly clientDisconnects72h: number
  readonly headTimeouts72h: number
}

function buildRetireRows(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>,
  probeQuality?: ReadonlyMap<string, ProbeQualitySummary>
): RankedRetireRow[] {
  return state.members.map((member, index) => {
    const ev = evidence.get(member.name)
    return {
      name: member.name,
      index,
      ev,
      probeQuality: probeQuality?.get(member.name),
      tier: ev?.tier ?? ('unknown' as const),
      evictions24h: ev?.evictions24h ?? 0,
      evictions72h: ev?.evictions72h ?? 0,
      clientDisconnects24h: ev?.clientDisconnects24h ?? 0,
      clientDisconnects72h: ev?.clientDisconnects72h ?? 0,
      headTimeouts72h: ev?.headTimeouts72h ?? 0
    }
  })
}

function takeTargetsKeepingOneAlive(
  rows: readonly RankedRetireRow[],
  liveness: PoolLiveness,
  initialRemainingAlive: number,
  maxTargets: number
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
      reason: 'degraded',
      tier: item.tier,
      evictions24h: item.evictions24h,
      evictions72h: item.evictions72h,
      clientDisconnects24h: item.clientDisconnects24h,
      clientDisconnects72h: item.clientDisconnects72h,
      ...(item.headTimeouts72h > 0 ? { headTimeouts72h: item.headTimeouts72h } : {}),
      ...(item.probeQuality?.poorForIncumbent
        ? {
            probeTimeouts: item.probeQuality.timeouts,
            probeSamples: item.probeQuality.samples,
            probeMaxDelayMs: item.probeQuality.maxDelayMs
          }
        : {})
    })
    if (selected.length >= maxTargets) {
      break
    }
  }
  return selected
}

/** 按严重程度筛出达到确凿劣化门槛、未受在位选路保护、且整批移除后仍至少留 1 个存活成员的在位淘汰目标列表。 */
export function pickFrequentDeadIncumbents(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  protectedMembers: ReadonlySet<string>,
  options?: {
    readonly maxTargets?: number
    readonly probeQuality?: ReadonlyMap<string, ProbeQualitySummary>
  }
): FrequentDeadTarget[] {
  const maxTargets = options?.maxTargets ?? Math.max(0, state.members.length - 1)
  if (state.members.length < 2 || maxTargets <= 0) {
    return []
  }
  const ranked = buildRetireRows(state, evidence, options?.probeQuality)
    .filter((item) => isFrequentDeadEvidence(item.ev, item.probeQuality) && !protectedMembers.has(item.name))
    .sort(
      (a, b) =>
        Number(b.tier === 'bad') - Number(a.tier === 'bad') ||
        b.evictions24h + b.clientDisconnects24h - (a.evictions24h + a.clientDisconnects24h) ||
        b.evictions72h + b.clientDisconnects72h - (a.evictions72h + a.clientDisconnects72h) ||
        b.clientDisconnects72h - a.clientDisconnects72h ||
        (b.probeQuality?.timeoutRate ?? 0) - (a.probeQuality?.timeoutRate ?? 0) ||
        b.headTimeouts72h - a.headTimeouts72h ||
        b.index - a.index
    )
  const remainingAlive = state.members.filter(
    (member) => liveness.observed.get(member.name) === true
  ).length
  return takeTargetsKeepingOneAlive(ranked, liveness, remainingAlive, maxTargets)
}

export type RetireDeferReason = 'became-active'

export interface PlannedRetireReplacement {
  readonly target: FrequentDeadTarget
  readonly replacement: string
  readonly detail: string
}

export interface DeferredRetireReplacement extends PlannedRetireReplacement {
  readonly deferReason: RetireDeferReason
}

export function splitConfirmedRetirePlans(
  planned: readonly PlannedRetireReplacement[],
  recheckedProtected: ReadonlySet<string> | undefined
): {
  readonly confirmed: readonly PlannedRetireReplacement[]
  readonly deferred: readonly DeferredRetireReplacement[]
} {
  const confirmed: PlannedRetireReplacement[] = []
  const deferred: DeferredRetireReplacement[] = []
  for (const item of planned) {
    if (recheckedProtected && !recheckedProtected.has(item.target.name)) {
      confirmed.push(item)
    } else {
      deferred.push({ ...item, deferReason: 'became-active' })
    }
  }
  return { confirmed, deferred }
}

export function applyConfirmedRetires(
  state: PoolState,
  confirmed: readonly PlannedRetireReplacement[],
  nowMs: number
): PoolState {
  const degradedNames = confirmed.map((item) => item.target.name)
  let nextState = evictMembers(state, degradedNames, nowMs)
  for (const item of confirmed) {
    nextState = admitMember(nextState, item.replacement)
  }
  return markEvictionReload(nextState, nowMs)
}

export function formatFrequentDeadDetail(target: FrequentDeadTarget): string {
  const parts = [
    `tier=${target.tier}`,
    `ev24h=${target.evictions24h}`,
    `ev72h=${target.evictions72h}`,
    `disc24h=${target.clientDisconnects24h}`,
    `disc72h=${target.clientDisconnects72h}`
  ]
  if (target.headTimeouts72h) {
    parts.push(`headTO72h=${target.headTimeouts72h}`)
  }
  if (target.probeSamples !== undefined && target.probeTimeouts !== undefined) {
    parts.push(`probeTO=${target.probeTimeouts}/${target.probeSamples}`)
  }
  if (target.probeMaxDelayMs && target.probeMaxDelayMs >= 4000) {
    parts.push(`maxDelay=${target.probeMaxDelayMs}ms`)
  }
  return parts.join(', ')
}

/** 本轮是否满足冷却与劣化淘汰前置条件（避免冷却期或无劣化席位时多余查询控制器）。 */
export function canAttemptIncumbentRetire(
  state: PoolState,
  evidence: ReadonlyMap<string, NodeEvidence>,
  nowMs: number,
  probeQuality?: ReadonlyMap<string, ProbeQualitySummary>
): boolean {
  const emergency =
    countHealthyPoolMembers(state, evidence, probeQuality) < INCUMBENT_HEALTHY_SEAT_FLOOR
  const cooldownMs = emergency
    ? INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS
    : INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  return (
    !isEvictionReloadCoolingDown(state, nowMs, cooldownMs) &&
    state.members.some((member) =>
      isFrequentDeadEvidence(evidence.get(member.name), probeQuality?.get(member.name))
    )
  )
}

/**
 * 决策本轮在位安全淘汰目标列表：
 * - 常规（健康席位 ≥ 4）守 6h 冷却，紧急（健康席位 < 4）守 1h 冷却；
 * - 冷却一到，单次重载整批清退全部未受在位选路保护的劣化席位（一次重载清净，避免逐个淘汰放大重载次数）。
 */
export function selectRetireTargets(
  state: PoolState,
  liveness: PoolLiveness,
  evidence: ReadonlyMap<string, NodeEvidence>,
  protectedMembers: ReadonlySet<string>,
  nowMs: number,
  probeQuality?: ReadonlyMap<string, ProbeQualitySummary>
): FrequentDeadTarget[] {
  const healthyShortfall =
    countHealthyPoolMembers(state, evidence, probeQuality) < INCUMBENT_HEALTHY_SEAT_FLOOR
  const cooldownMs = healthyShortfall
    ? INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS
    : INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS
  if (isEvictionReloadCoolingDown(state, nowMs, cooldownMs)) {
    return []
  }
  return pickFrequentDeadIncumbents(state, liveness, evidence, protectedMembers, {
    maxTargets: state.members.length - 1,
    probeQuality
  })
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
