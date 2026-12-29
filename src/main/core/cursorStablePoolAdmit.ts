// [INPUT] cursorNodeEvidenceCore::NodeEvidence (POS: 节点稳定度台账证据类型) ·
//         cursorStablePoolCore::CURSOR_POOL_MAX_ADMISSION_DELAY_MS/CURSOR_POOL_MAX_CANDIDATES/CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT/MAX_UDP_POOL_SEATS/countUdpPoolMembers/hasRemainingNonUdpCandidates/planPoolAdmissions/PoolCandidate/PoolWalkOutcome (POS: Cursor 稳定池候选规划与 UDP/TCP 上限不变量) ·
//         cursorStablePoolState::admitMember/PoolState (POS: 稳定池状态转移)
// [OUTPUT] AdmitStep · AdmitOptions · AdmissionContext · admitNext
// [POS] Cursor 稳定池单列表分批准入与熔断探测编排（纯依赖注入、零 IO，供 `cursorStablePoolTieredAdmit` 四档策略调用）：
//       1) 严守 UDP/QUIC 上限：先按批试不同 IP 域候选，再试同域候选（单席预算 CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT = 16）；
//       2) 慢速非 UDP 兜底：在放宽 UDP 上限之前，先启用已延后的慢速非 UDP 候选；
//       3) 软 UDP 兜底门禁：仅在 allowUdpFallback=true 且列表内已无任何剩余未测/已延后非 UDP 候选时才放宽 MAX_UDP_POOL_SEATS 并标记 `usedUdpFallback: true`。

import type { NodeEvidence } from './cursorNodeEvidenceCore'
import {
  CURSOR_POOL_MAX_ADMISSION_DELAY_MS,
  CURSOR_POOL_MAX_CANDIDATES,
  CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT,
  MAX_UDP_POOL_SEATS,
  countUdpPoolMembers,
  hasRemainingNonUdpCandidates,
  planPoolAdmissions,
  type PoolCandidate,
  type PoolWalkOutcome
} from './cursorStablePoolCore'
import { admitMember, type PoolState } from './cursorStablePoolState'

export type AdmitStep =
  | {
      readonly kind: 'admitted'
      readonly node: string
      readonly detail: string
      readonly state: PoolState
      readonly usedUdpFallback?: boolean
    }
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'circuit-blocked' }
  | { readonly kind: 'blocked' }

export interface AdmitOptions {
  readonly logAdmission?: boolean
  /** 默认 true（仅当全订阅无剩余可用非 UDP 候选时才允许软放宽 UDP）；超标 UDP 收敛场景置 false，严禁拿 UDP 顶替 UDP。 */
  readonly allowUdpFallback?: boolean
  /** 空池且非熔断候选耗尽时是否允许在本调用内回退至 5 分钟短路熔断物理入口（默认 true；四档外层编排在健康档置 false，待全部健康档耗尽后再做熔断兜底）。 */
  readonly allowCircuitOpenFallback?: boolean
}

export interface AdmissionContext {
  readonly profileId: string
  readonly now: () => number
  readonly evidence?: ReadonlyMap<string, NodeEvidence>
  readonly memberCandidates: (state: PoolState) => PoolCandidate[]
  readonly candidateOf: (name: string) => PoolCandidate | undefined
  /** 可选：判断候选所属物理入口是否处于 5 分钟双端口短路熔断期（非空池严格避让，空池兜底允许回退防饿死）。 */
  readonly isHostCircuitOpen?: (candidateName: string) => boolean
  readonly ensureRankedWithDomains: (state: PoolState) => Promise<readonly PoolCandidate[]>
  readonly walk: (
    candidates: readonly string[],
    profileId: string,
    options?: { readonly maxDelayMs?: number }
  ) => Promise<PoolWalkOutcome>
  readonly log: (message: string) => Promise<void>
}

interface PassResult {
  readonly step: AdmitStep
  readonly walked: boolean
  readonly consumed: number
}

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

async function runBatchedPass(
  context: AdmissionContext,
  state: PoolState,
  members: readonly PoolCandidate[],
  ranked: readonly PoolCandidate[],
  baseExcluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  params: {
    readonly relaxDomain: boolean
    readonly relaxUdp: boolean
    readonly maxDelayMs: number | undefined
    readonly budget: number
    readonly logAdmission: boolean
  }
): Promise<PassResult> {
  let remaining = params.budget
  let walked = false
  let consumed = 0
  const attempted = new Set<string>()
  while (remaining > 0) {
    const candidates = planPoolAdmissions({
      ranked,
      members,
      excluded: new Set([
        ...baseExcluded,
        ...rejected,
        ...attempted,
        ...(params.maxDelayMs === undefined ? [] : deferred.keys())
      ]),
      relaxDomain: params.relaxDomain,
      relaxUdp: params.relaxUdp,
      limit: Math.min(CURSOR_POOL_MAX_CANDIDATES, remaining)
    })
    if (candidates.length === 0) {
      break
    }
    for (const name of candidates) {
      attempted.add(name)
    }
    walked = true
    consumed += candidates.length
    remaining -= candidates.length
    const outcome = await context.walk(
      candidates,
      context.profileId,
      params.maxDelayMs === undefined ? undefined : { maxDelayMs: params.maxDelayMs }
    )
    absorbWalkRejections(outcome, rejected, deferred)
    if (outcome.kind === 'passed') {
      deferred.delete(outcome.node)
      if (params.logAdmission) {
        await context.log(`admitted ${outcome.node} (${outcome.detail})`)
      }
      return {
        step: {
          kind: 'admitted',
          node: outcome.node,
          detail: outcome.detail,
          state: admitMember(state, outcome.node),
          ...(params.relaxUdp ? { usedUdpFallback: true } : {})
        },
        walked,
        consumed
      }
    }
    if (outcome.kind !== 'exhausted') {
      return { step: { kind: 'blocked' }, walked, consumed }
    }
  }
  return { step: { kind: walked ? 'exhausted' : 'empty' }, walked, consumed }
}

async function runDomainTiers(
  context: AdmissionContext,
  state: PoolState,
  members: readonly PoolCandidate[],
  ranked: readonly PoolCandidate[],
  baseExcluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  params: {
    readonly relaxUdp: boolean
    readonly maxDelayMs: number | undefined
    readonly budget: number
    readonly logAdmission: boolean
  }
): Promise<{ readonly step: AdmitStep; readonly walked: boolean }> {
  let remaining = params.budget
  let walked = false
  for (const relaxDomain of [false, true]) {
    if (remaining <= 0) {
      break
    }
    const res = await runBatchedPass(
      context,
      state,
      members,
      ranked,
      baseExcluded,
      rejected,
      deferred,
      {
        relaxDomain,
        relaxUdp: params.relaxUdp,
        maxDelayMs: params.maxDelayMs,
        budget: remaining,
        logAdmission: params.logAdmission
      }
    )
    walked = walked || res.walked
    remaining -= res.consumed
    if (res.step.kind === 'admitted' || res.step.kind === 'blocked') {
      return { step: res.step, walked }
    }
  }
  return { step: { kind: walked ? 'exhausted' : 'empty' }, walked }
}

const isNonUdp = (candidate: PoolCandidate): boolean => candidate.transport !== 'udp'

function buildDeferredCandidates(
  context: AdmissionContext,
  deferred: ReadonlyMap<string, number>,
  allowedNames: ReadonlySet<string>,
  filter?: (candidate: PoolCandidate) => boolean
): PoolCandidate[] {
  return [...deferred.entries()]
    .sort((a, b) => a[1] - b[1])
    .flatMap(([name]) => {
      if (!allowedNames.has(name)) {
        return []
      }
      const candidate = context.candidateOf(name)
      return candidate && (!filter || filter(candidate)) ? [candidate] : []
    })
}

async function admitNextWithExcluded(
  context: AdmissionContext,
  state: PoolState,
  members: readonly PoolCandidate[],
  ranked: readonly PoolCandidate[],
  baseExcluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  options: { readonly logAdmission: boolean; readonly allowUdpFallback: boolean }
): Promise<AdmitStep> {
  const { logAdmission, allowUdpFallback } = options
  const rankedNames = new Set(ranked.map((candidate) => candidate.name))
  const memberNameSet = new Set(members.map((member) => member.name))
  let walked = false

  const strictFast = await runDomainTiers(
    context,
    state,
    members,
    ranked,
    baseExcluded,
    rejected,
    deferred,
    {
      relaxUdp: false,
      maxDelayMs: CURSOR_POOL_MAX_ADMISSION_DELAY_MS,
      budget: CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT,
      logAdmission
    }
  )
  walked = walked || strictFast.walked
  if (strictFast.step.kind === 'admitted' || strictFast.step.kind === 'blocked') {
    return strictFast.step
  }

  const udpCapped = countUdpPoolMembers(members) >= MAX_UDP_POOL_SEATS
  const strictDeferredRanked = buildDeferredCandidates(
    context,
    deferred,
    rankedNames,
    udpCapped ? isNonUdp : undefined
  )
  if (strictDeferredRanked.length > 0) {
    const strictDeferred = await runDomainTiers(
      context,
      state,
      members,
      strictDeferredRanked,
      baseExcluded,
      rejected,
      deferred,
      {
        relaxUdp: false,
        maxDelayMs: undefined,
        budget: CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT,
        logAdmission
      }
    )
    walked = walked || strictDeferred.walked
    if (strictDeferred.step.kind === 'admitted' || strictDeferred.step.kind === 'blocked') {
      return strictDeferred.step
    }
  }

  // 软 UDP 兜底硬门禁：仅当 UDP 确已触顶、调用方允许回退，且全目录所有非 UDP 候选已真实耗尽（含已延后慢速非 UDP）时才放宽。
  const allTriedNonUdp = new Set([...baseExcluded, ...rejected, ...deferred.keys()])
  const hasDeferredNonUdp =
    buildDeferredCandidates(
      context,
      deferred,
      rankedNames,
      (candidate) =>
        isNonUdp(candidate) &&
        !baseExcluded.has(candidate.name) &&
        !rejected.has(candidate.name) &&
        !memberNameSet.has(candidate.name)
    ).length > 0
  if (
    !udpCapped ||
    !allowUdpFallback ||
    hasDeferredNonUdp ||
    hasRemainingNonUdpCandidates(ranked, members, allTriedNonUdp)
  ) {
    return { kind: walked ? 'exhausted' : 'empty' }
  }

  const udpFast = await runDomainTiers(
    context,
    state,
    members,
    ranked,
    baseExcluded,
    rejected,
    deferred,
    {
      relaxUdp: true,
      maxDelayMs: CURSOR_POOL_MAX_ADMISSION_DELAY_MS,
      budget: CURSOR_POOL_MAX_CANDIDATES,
      logAdmission
    }
  )
  walked = walked || udpFast.walked
  if (udpFast.step.kind === 'admitted' || udpFast.step.kind === 'blocked') {
    return udpFast.step
  }

  const udpDeferredRanked = buildDeferredCandidates(context, deferred, rankedNames)
  if (udpDeferredRanked.length > 0) {
    const udpDeferred = await runDomainTiers(
      context,
      state,
      members,
      udpDeferredRanked,
      baseExcluded,
      rejected,
      deferred,
      {
        relaxUdp: true,
        maxDelayMs: undefined,
        budget: CURSOR_POOL_MAX_CANDIDATES,
        logAdmission
      }
    )
    walked = walked || udpDeferred.walked
    if (udpDeferred.step.kind === 'admitted' || udpDeferred.step.kind === 'blocked') {
      return udpDeferred.step
    }
  }

  return { kind: walked ? 'exhausted' : 'empty' }
}

/**
 * 为单个席位按三档严格顺序选取并验证下一名合格成员：
 * 1) 严守 UDP 上限的快速轮（不同域 → 同域，预算 `CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT`）；
 * 2) 严守 UDP 上限的已延后慢速非 UDP 兜底轮；
 * 3) 仅当允许 UDP 软回退且全订阅已无任何剩余未测/已延后非 UDP 候选时，才放宽 UDP 上限（快速轮 → 慢速兜底轮）；
 * 物理入口处于 5 分钟双端口短路熔断期的候选默认全程避让，仅空池应急冷建且其余全部耗尽时软回退防饿死。
 */
export async function admitNext(
  context: AdmissionContext,
  state: PoolState,
  ranked: readonly PoolCandidate[],
  extraExcluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  options: AdmitOptions = {}
): Promise<AdmitStep> {
  const logAdmission = options.logAdmission ?? true
  const allowUdpFallback = options.allowUdpFallback ?? true
  const allowCircuitOpenFallback = options.allowCircuitOpenFallback ?? true
  const members = context.memberCandidates(state)
  const memberNames = new Set(state.members.map((member) => member.name))
  const baseExcluded = new Set([...Object.keys(state.retiredAtMs), ...extraExcluded])
  const circuitOpenExcluded = new Set(baseExcluded)
  let hasCircuitOpen = false
  if (context.isHostCircuitOpen) {
    for (const candidate of ranked) {
      if (
        !baseExcluded.has(candidate.name) &&
        !memberNames.has(candidate.name) &&
        !rejected.has(candidate.name) &&
        context.isHostCircuitOpen(candidate.name)
      ) {
        circuitOpenExcluded.add(candidate.name)
        hasCircuitOpen = true
      }
    }
  }

  const primary = await admitNextWithExcluded(
    context,
    state,
    members,
    ranked,
    circuitOpenExcluded,
    rejected,
    deferred,
    { logAdmission, allowUdpFallback }
  )
  if (
    primary.kind === 'admitted' ||
    primary.kind === 'blocked' ||
    !hasCircuitOpen ||
    state.members.length > 0 ||
    !allowCircuitOpenFallback
  ) {
    if (
      primary.kind === 'empty' &&
      hasCircuitOpen &&
      (state.members.length > 0 || !allowCircuitOpenFallback)
    ) {
      return { kind: 'circuit-blocked' }
    }
    return primary
  }
  const fallback = await admitNextWithExcluded(
    context,
    state,
    members,
    ranked,
    baseExcluded,
    rejected,
    deferred,
    { logAdmission, allowUdpFallback }
  )
  if (fallback.kind === 'empty' && primary.kind === 'exhausted') {
    return primary
  }
  return fallback
}
