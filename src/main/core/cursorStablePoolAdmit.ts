// [INPUT] cursorNodeEvidenceCore::NodeEvidence (POS: 节点稳定度台账证据类型) ·
//         cursorStablePoolCore::CURSOR_POOL_MAX_ADMISSION_DELAY_MS/CURSOR_POOL_MAX_CANDIDATES/CURSOR_POOL_MAX_PROBES_PER_SEAT/planPoolAdmissions/PoolCandidate/PoolWalkOutcome (POS: Cursor 稳定池候选规划与故障域去重不变量) ·
//         cursorStablePoolState::admitMember/PoolState (POS: 稳定池状态转移) ·
//         proxyProbeQualityCore::ProbeQualitySummary (POS: 节点准入前按目标 URL 隔离的实时探活历史质量评估纯逻辑)
// [OUTPUT] AdmitStep · AdmitOptions · AdmissionContext · admitNext
// [POS] Cursor 稳定池单列表分批准入与熔断探测编排（纯依赖注入、零 IO，供 `cursorStablePoolTieredAdmit` 质量分层策略调用）：
//       1) 快速轮（不同真实 IP 域 → 同域，延迟 ≤ 800ms，单席预算 `CURSOR_POOL_MAX_PROBES_PER_SEAT` = 16）；
//       2) 慢速兜底轮（仅在当前档 `rankedNames` 交集内按实测延迟升序启用已延后候选，杜绝跨档泄漏）；
//       3) 物理入口处于 5 分钟双端口短路熔断期的候选默认全程避让，按 `allowCircuitOpenFallback` 严格控制空池应急回退时机。

import type { NodeEvidence } from './cursorNodeEvidenceCore'
import {
  CURSOR_POOL_MAX_ADMISSION_DELAY_MS,
  CURSOR_POOL_MAX_CANDIDATES,
  CURSOR_POOL_MAX_PROBES_PER_SEAT,
  planPoolAdmissions,
  type PoolCandidate,
  type PoolWalkOutcome
} from './cursorStablePoolCore'
import { admitMember, type PoolState } from './cursorStablePoolState'
import type { ProbeQualitySummary } from './proxyProbeQualityCore'

export type AdmitStep =
  | {
      readonly kind: 'admitted'
      readonly node: string
      readonly detail: string
      readonly state: PoolState
    }
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'circuit-blocked' }
  | { readonly kind: 'blocked' }

export interface AdmitOptions {
  readonly logAdmission?: boolean
  /** 空池且非熔断候选耗尽时是否允许在本调用内回退至 5 分钟短路熔断物理入口（默认 true；外层分层编排在健康档置 false，待全部健康档耗尽后再做熔断兜底）。 */
  readonly allowCircuitOpenFallback?: boolean
}

export interface AdmissionContext {
  readonly profileId: string
  readonly now: () => number
  readonly evidence?: ReadonlyMap<string, NodeEvidence>
  readonly probeQuality?: ReadonlyMap<string, ProbeQualitySummary>
  /** 可选：仅在真正需要准入补位或替换时按需加载一次实时探活质量（稳态满席 0 额外查询）。 */
  readonly ensureProbeQuality?: () => Promise<ReadonlyMap<string, ProbeQualitySummary> | undefined>
  readonly memberCandidates: (state: PoolState) => PoolCandidate[]
  readonly candidateOf: (name: string) => PoolCandidate | undefined
  /** 可选：判断候选所属物理入口是否处于 5 分钟双端口短路熔断期（非空池严格避让，空池全部健康档耗尽后允许回退防饿死）。 */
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
          state: admitMember(state, outcome.node)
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

function buildDeferredCandidates(
  context: AdmissionContext,
  deferred: ReadonlyMap<string, number>,
  allowedNames: ReadonlySet<string>
): PoolCandidate[] {
  return [...deferred.entries()]
    .sort((a, b) => a[1] - b[1])
    .flatMap(([name]) => {
      if (!allowedNames.has(name)) {
        return []
      }
      const candidate = context.candidateOf(name)
      return candidate ? [candidate] : []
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
  options: { readonly logAdmission: boolean }
): Promise<AdmitStep> {
  const { logAdmission } = options
  const rankedNames = new Set(ranked.map((candidate) => candidate.name))
  let walked = false

  const fast = await runDomainTiers(context, state, members, ranked, baseExcluded, rejected, deferred, {
    maxDelayMs: CURSOR_POOL_MAX_ADMISSION_DELAY_MS,
    budget: CURSOR_POOL_MAX_PROBES_PER_SEAT,
    logAdmission
  })
  walked = walked || fast.walked
  if (fast.step.kind === 'admitted' || fast.step.kind === 'blocked') {
    return fast.step
  }

  const deferredRanked = buildDeferredCandidates(context, deferred, rankedNames)
  if (deferredRanked.length > 0) {
    const slow = await runDomainTiers(
      context,
      state,
      members,
      deferredRanked,
      baseExcluded,
      rejected,
      deferred,
      {
        maxDelayMs: undefined,
        budget: CURSOR_POOL_MAX_PROBES_PER_SEAT,
        logAdmission
      }
    )
    walked = walked || slow.walked
    if (slow.step.kind === 'admitted' || slow.step.kind === 'blocked') {
      return slow.step
    }
  }

  return { kind: walked ? 'exhausted' : 'empty' }
}

/**
 * 为单个席位按两步顺序选取并验证下一名合格成员：
 * 1) 快速轮（不同真实 IP 域 → 同域，延迟 ≤ 800ms，预算 `CURSOR_POOL_MAX_PROBES_PER_SEAT`）；
 * 2) 慢速兜底轮（仅限当前档 `rankedNames` 交集内的已延后候选）；
 * 物理入口处于 5 分钟双端口短路熔断期的候选默认全程避让，仅空池且允许回退时兜底防饿死。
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
    { logAdmission }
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
    { logAdmission }
  )
  if (fallback.kind === 'empty' && primary.kind === 'exhausted') {
    return primary
  }
  return fallback
}
