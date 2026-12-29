// [INPUT] cursorStablePoolAdmit::AdmitOptions/AdmitStep/AdmissionContext/admitNext (POS: 单列表分批准入与熔断探测编排) ·
//         cursorStablePoolCore::CURSOR_STABLE_POOL_SIZE/PoolCandidate (POS: Cursor 稳定池容量与候选建模) ·
//         cursorStablePoolPolicy::CandidateTierPartition/hasRemainingCleanTcpCandidates/partitionCandidatesByTier (POS: Cursor 稳定池全局唯一的候选分层与 TCP 优先策略真源) ·
//         cursorStablePoolState::PoolState (POS: Cursor 稳定池状态) ·
//         proxyTransportOutageCore::HOST_CIRCUIT_OPEN_MS (POS: 物理入口短路熔断避让时长)
// [OUTPUT] TieredAdmitOptions · admitSeatByTier · fillSeats
// [POS] Cursor 稳定池全局唯一的四档单调准入与空席补位编排（纯依赖注入、零 IO）：
//       1) 空席补位（`fillSeats`）与在位淘汰替换（`retireFrequentDeadIncumbent`）共用同一入口 `admitSeatByTier`，从结构上消灭双轨策略分裂；
//       2) 严格四档单调序：Tier 1 Bucket 0/1/2 TCP → Tier 2 近 72h 零实损零宕机非 bad 且失败率 ≤ 5% 老牌 TCP → 硬预算守门（仍有未测/已延后干净 TCP 时绝不让 UDP 插队）→ Tier 3 Bucket 0/1/2 UDP → Tier 4（仅空池全灭防饿死）其余非 bad 候选。

import {
  admitNext,
  type AdmissionContext,
  type AdmitOptions,
  type AdmitStep
} from './cursorStablePoolAdmit'
import { CURSOR_STABLE_POOL_SIZE, type PoolCandidate } from './cursorStablePoolCore'
import {
  hasRemainingCleanTcpCandidates,
  partitionCandidatesByTier,
  type CandidateTierPartition
} from './cursorStablePoolPolicy'
import type { PoolState } from './cursorStablePoolState'
import { HOST_CIRCUIT_OPEN_MS } from './proxyTransportOutageCore'

const FILL_RETRY_COOLDOWN_MS = 2 * 60 * 60 * 1000
const FILL_EMPTY_RETRY_COOLDOWN_MS = 10 * 60 * 1000

export interface TieredAdmitOptions {
  readonly logAdmission?: boolean
  /** 是否允许尝试 UDP 候选（超标 UDP 收敛 `excess-udp` 置 false，严禁拿 UDP 顶替 UDP）。 */
  readonly allowUdp?: boolean
  /** UDP 触顶且全量干净 TCP 均耗尽时，是否允许软放宽 `MAX_UDP_POOL_SEATS` 应急兜底。 */
  readonly allowUdpFallback?: boolean
  /** 仅空池防饿死兜底置 true：Tiers 1–3 全灭时回退其余非 `bad` 候选（非空池严禁拿劣化 Bucket 3 污染好池）。 */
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
 * 全局唯一的单席四档单调准入入口（空席补位 `fillSeats` 与在位淘汰替换 `retireFrequentDeadIncumbent` 严格共用）：
 * 1) Tier 1：Bucket 0/1/2 非 UDP（TCP）；
 * 2) Tier 2：近 72h 零实损零宕机非 `bad` 且失败率 ≤ 5% 的干净老牌 TCP；
 * 3) 硬守门禁：只要非熔断的干净 TCP 中仍有未测/已延后候选（例如 16 探预算封顶），立即停止，绝不让 UDP 插队；
 * 4) Tier 3（仅 `allowUdp !== false`）：Bucket 0/1/2 UDP（干净 TCP 仅因 5m 入口熔断暂停时严禁软破 UDP 上限）；
 * 5) Tier 4（仅空池且 `allowDegradedOnEmpty`）：其余非 `bad` 兜底（TCP 仍严先于 UDP），防极端订阅永久空池。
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
  const allowUdp = options.allowUdp ?? true
  const allowUdpFallback = options.allowUdpFallback ?? true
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
  const cleanTcpAll = [...tiers.primaryTcp, ...tiers.fallbackTcp]
  const done1 = absorb(
    await runTieredStep(context, state, tiers.primaryTcp, extraExcluded, rejected, deferred, {
      logAdmission,
      allowUdpFallback: false,
      allowCircuitOpenFallback: false
    })
  )
  if (done1) return done1
  const done2 = absorb(
    await runTieredStep(context, state, tiers.fallbackTcp, extraExcluded, rejected, deferred, {
      logAdmission,
      allowUdpFallback: false,
      allowCircuitOpenFallback: false
    })
  )
  if (done2) return done2

  const members = context.memberCandidates(state)
  const memberNames = new Set(state.members.map((member) => member.name))
  const cleanTcpNames = new Set(cleanTcpAll.map((c) => c.name))
  const circuitOpenCleanTcp = context.isHostCircuitOpen
    ? cleanTcpAll.filter((c) => context.isHostCircuitOpen!(c.name)).map((c) => c.name)
    : []
  const circuitOpenCleanTcpSet = new Set(circuitOpenCleanTcp)
  const triedCleanTcp = new Set([
    ...Object.keys(state.retiredAtMs),
    ...extraExcluded,
    ...rejected,
    ...deferred.keys(),
    ...circuitOpenCleanTcp
  ])
  const hasDeferredCleanTcp = [...deferred.keys()].some(
    (name) =>
      cleanTcpNames.has(name) &&
      !memberNames.has(name) &&
      !extraExcluded.has(name) &&
      !(name in state.retiredAtMs) &&
      !rejected.has(name) &&
      !circuitOpenCleanTcpSet.has(name)
  )
  if (hasDeferredCleanTcp || hasRemainingCleanTcpCandidates(tiers, members, triedCleanTcp)) {
    return { kind: walked ? 'exhausted' : 'empty' }
  }

  if (allowUdp && tiers.primaryUdp.length > 0) {
    const done3 = absorb(
      await runTieredStep(
        context,
        state,
        [...cleanTcpAll, ...tiers.primaryUdp],
        extraExcluded,
        rejected,
        deferred,
        {
          logAdmission,
          allowUdpFallback: allowUdpFallback && !sawCircuitBlocked,
          allowCircuitOpenFallback: false
        }
      )
    )
    if (done3) return done3
  }

  if (allowDegradedOnEmpty) {
    const done4a = absorb(
      await runTieredStep(context, state, tiers.degradedTcp, extraExcluded, rejected, deferred, {
        logAdmission,
        allowUdpFallback: false,
        allowCircuitOpenFallback: false
      })
    )
    if (done4a) return done4a
    if (allowUdp && tiers.degradedUdp.length > 0) {
      const done4b = absorb(
        await runTieredStep(
          context,
          state,
          [...tiers.degradedTcp, ...tiers.degradedUdp],
          extraExcluded,
          rejected,
          deferred,
          { logAdmission, allowUdpFallback, allowCircuitOpenFallback: false }
        )
      )
      if (done4b) return done4b
    }
  }

  // 空池防饿死最终兜底：仅当全部健康非熔断档位（Tiers 1–4）均无解时，才按严格同序回退尝试 5m 熔断入口候选
  if (state.members.length === 0 && context.isHostCircuitOpen) {
    const fallbackLists: readonly (readonly PoolCandidate[])[] = [
      tiers.primaryTcp,
      tiers.fallbackTcp,
      ...(allowUdp ? [tiers.primaryUdp] : []),
      ...(allowDegradedOnEmpty ? [tiers.degradedTcp] : []),
      ...(allowDegradedOnEmpty && allowUdp ? [tiers.degradedUdp] : [])
    ]
    for (const list of fallbackLists) {
      if (!list.some((c) => context.isHostCircuitOpen!(c.name) && !rejected.has(c.name))) {
        continue
      }
      const doneCircuit = absorb(
        await runTieredStep(context, state, list, extraExcluded, rejected, deferred, {
          logAdmission,
          allowUdpFallback,
          allowCircuitOpenFallback: true
        })
      )
      if (doneCircuit) return doneCircuit
    }
  }

  if (sawCircuitBlocked && !walked) return { kind: 'circuit-blocked' }
  return { kind: walked ? 'exhausted' : 'empty' }
}

/** 按全局唯一四档单调策略（TCP 严格先于 UDP、非空池拒收劣化 Bucket 3）把空缺席位补齐至 {@link CURSOR_STABLE_POOL_SIZE}。 */
export async function fillSeats(
  context: AdmissionContext,
  initial: PoolState,
  fillRetryAtMs: number
): Promise<{ readonly state: PoolState; readonly fillRetryAtMs: number }> {
  if (initial.members.length >= CURSOR_STABLE_POOL_SIZE || context.now() < fillRetryAtMs) {
    return { state: initial, fillRetryAtMs }
  }
  const ranked = await context.ensureRankedWithDomains(initial)
  const tiers = partitionCandidatesByTier(ranked, context.evidence ?? new Map())
  const rejected = new Set<string>()
  const deferred = new Map<string, number>()
  const emptyExtra = new Set<string>()
  let state = initial
  while (state.members.length < CURSOR_STABLE_POOL_SIZE) {
    const step = await admitSeatByTier(context, state, tiers, emptyExtra, rejected, deferred, {
      logAdmission: true,
      allowUdp: true,
      allowUdpFallback: true,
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
