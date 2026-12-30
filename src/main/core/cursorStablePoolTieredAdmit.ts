// [INPUT] cursorStablePoolAdmit::AdmitOptions/AdmitStep/AdmissionContext/admitNext (POS: 单列表分批准入与熔断探测编排) ·
//         cursorStablePoolCore::CURSOR_STABLE_POOL_SIZE/PoolCandidate (POS: Cursor 稳定池容量与候选建模) ·
//         cursorStablePoolPolicy::CandidateTierPartition/partitionCandidatesByTier (POS: Cursor 稳定池全局唯一的纯质量优先分层策略真源) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态) ·
//         proxyTransportOutageCore::HOST_CIRCUIT_OPEN_MS (POS: 物理入口短路熔断避让时长)
// [OUTPUT] TieredAdmitOptions · admitSeatByTier · fillSeats
// [POS] Cursor 稳定池全局唯一的纯质量优先单调准入与空席补位编排（纯依赖注入、零 IO、协议无关）：
//       1) 空席补位（`fillSeats`）与在位淘汰替换（`retireFrequentDeadIncumbent`）共用同一入口 `admitSeatByTier`，从结构上消灭双轨策略分裂；
//       2) 严格三档质量单调序：Tier 1 Bucket 0/1/2 且探活干净候选 → Tier 2 近 72h 零实损零宕机低体检超时且失败率 ≤ 5% 老牌候选 → Tier 3（仅空池全灭防饿死）其余非 `bad` 候选 → Tier 4（仅空池全部健康非熔断档位无解后）按同序回退 5m 熔断入口候选。

import {
  admitNext,
  type AdmissionContext,
  type AdmitOptions,
  type AdmitStep
} from './cursorStablePoolAdmit'
import { CURSOR_STABLE_POOL_SIZE, type PoolCandidate } from './cursorStablePoolCore'
import { partitionCandidatesByTier, type CandidateTierPartition } from './cursorStablePoolPolicy'
import type { PoolState } from './cursorStablePoolState'
import { HOST_CIRCUIT_OPEN_MS } from './proxyTransportOutageCore'

const FILL_RETRY_COOLDOWN_MS = 2 * 60 * 60 * 1000
const FILL_EMPTY_RETRY_COOLDOWN_MS = 10 * 60 * 1000

export interface TieredAdmitOptions {
  readonly logAdmission?: boolean
  /** 仅空池防饿死兜底置 true：Tiers 1–2 全灭时回退其余非 `bad` 候选（非空池严禁拿垃圾/劣化候选污染好池）。 */
  readonly allowDegradedOnEmpty?: boolean
}

async function runTieredStep(
  context: AdmissionContext,
  state: PoolState,
  list: readonly PoolCandidate[],
  extraExcluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  options: AdmitOptions
): Promise<AdmitStep | undefined> {
  if (list.length === 0) return undefined
  return admitNext(context, state, list, extraExcluded, rejected, deferred, options)
}

/**
 * 全局唯一的单席纯质量优先单调准入入口（空席补位 `fillSeats` 与在位淘汰替换 `retireFrequentDeadIncumbent` 严格共用）：
 * 1) Tier 1：Bucket 0/1/2 且探活历史干净的优质候选；
 * 2) Tier 2：近 72h 零实损零宕机低体检超时非 `bad` 且失败率 ≤ 5% 的干净老牌候选；
 * 3) Tier 3（仅空池且 `allowDegradedOnEmpty`）：其余非 `bad` 兜底，防极端订阅永久空池；
 * 4) Tier 4（仅空池且上述全部健康非熔断档位均无解）：按 `primary → fallback → degraded` 顺序回退 5m 熔断入口候选。
 */
export async function admitSeatByTier(
  context: AdmissionContext,
  state: PoolState,
  tiers: CandidateTierPartition,
  extraExcluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  options: TieredAdmitOptions = {}
): Promise<AdmitStep> {
  const logAdmission = options.logAdmission ?? true
  const allowDegradedOnEmpty = Boolean(options.allowDegradedOnEmpty && state.members.length === 0)
  let walked = false
  let sawCircuitBlocked = false
  const absorb = (step: AdmitStep | undefined): AdmitStep | undefined => {
    if (!step) return undefined
    if (step.kind === 'admitted' || step.kind === 'blocked') return step
    if (step.kind === 'exhausted') walked = true
    if (step.kind === 'circuit-blocked') sawCircuitBlocked = true
    return undefined
  }

  const normalLists: readonly (readonly PoolCandidate[])[] = [
    tiers.primary,
    tiers.fallback,
    ...(allowDegradedOnEmpty ? [tiers.degraded] : [])
  ]
  for (const list of normalLists) {
    const done = absorb(
      await runTieredStep(context, state, list, extraExcluded, rejected, deferred, {
        logAdmission,
        allowCircuitOpenFallback: false
      })
    )
    if (done) return done
  }

  // 空池防饿死最终兜底：仅当全部健康非熔断档位均无解时，才按严格同序回退尝试 5m 熔断入口候选
  if (state.members.length === 0 && context.isHostCircuitOpen) {
    for (const list of normalLists) {
      if (!list.some((c) => context.isHostCircuitOpen!(c.name) && !rejected.has(c.name))) {
        continue
      }
      const doneCircuit = absorb(
        await runTieredStep(context, state, list, extraExcluded, rejected, deferred, {
          logAdmission,
          allowCircuitOpenFallback: true
        })
      )
      if (doneCircuit) return doneCircuit
    }
  }

  if (sawCircuitBlocked && !walked) return { kind: 'circuit-blocked' }
  return { kind: walked ? 'exhausted' : 'empty' }
}

/** 按全局唯一纯质量优先单调策略（垃圾节点禁入、非空池拒收劣化候选）把空缺席位补齐至 {@link CURSOR_STABLE_POOL_SIZE}。 */
export async function fillSeats(
  context: AdmissionContext,
  initial: PoolState,
  fillRetryAtMs: number
): Promise<{ readonly state: PoolState; readonly fillRetryAtMs: number }> {
  if (initial.members.length >= CURSOR_STABLE_POOL_SIZE || context.now() < fillRetryAtMs) {
    return { state: initial, fillRetryAtMs }
  }
  const [ranked, probeQuality] = await Promise.all([
    context.ensureRankedWithDomains(initial),
    context.ensureProbeQuality ? context.ensureProbeQuality() : Promise.resolve(context.probeQuality)
  ])
  const tiers = partitionCandidatesByTier(ranked, context.evidence ?? new Map(), probeQuality)
  const rejected = new Set<string>()
  const deferred = new Map<string, number>()
  const emptyExtra = new Set<string>()
  let state = initial
  while (state.members.length < CURSOR_STABLE_POOL_SIZE) {
    const step = await admitSeatByTier(context, state, tiers, emptyExtra, rejected, deferred, {
      logAdmission: true,
      allowDegradedOnEmpty: state.members.length === 0
    })
    if (step.kind === 'admitted') {
      state = step.state
      continue
    }
    if (step.kind === 'exhausted') {
      const cooldownMs =
        state.members.length === 0 ? FILL_EMPTY_RETRY_COOLDOWN_MS : FILL_RETRY_COOLDOWN_MS
      await context.log(
        `no candidate qualified, filling paused for ${cooldownMs / 60_000}m (${state.members.length}/${CURSOR_STABLE_POOL_SIZE} seats)`
      )
      return { state, fillRetryAtMs: context.now() + cooldownMs }
    }
    if (step.kind === 'circuit-blocked') {
      await context.log(
        `remaining candidates on open host circuits, filling paused for ${HOST_CIRCUIT_OPEN_MS / 60_000}m (${state.members.length}/${CURSOR_STABLE_POOL_SIZE} seats)`
      )
      return { state, fillRetryAtMs: context.now() + HOST_CIRCUIT_OPEN_MS }
    }
    return { state, fillRetryAtMs: 0 }
  }
  return { state, fillRetryAtMs: 0 }
}
