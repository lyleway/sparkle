// [INPUT] cursorStablePoolCore::CURSOR_STABLE_POOL_SIZE/CURSOR_POOL_MAX_ADMISSION_DELAY_MS/PoolCatalogEntry/PoolCandidate/PoolLiveness/PoolWalkOutcome/planPoolAdmissions (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolState (POS: Cursor 稳定池的持久状态与纯转移)
// [OUTPUT] PoolCatalog · PoolLivenessProbe · PoolPorts · PoolRuntimeMemory · MaintenanceOutcome · INITIAL_POOL_MEMORY · maintainCursorStablePool
// [POS] Cursor 稳定池的维护编排：对账订阅与成员 → 记存活 → 补位，成员集合变化时落盘并让内核采用新配置。
// 探测、订阅读取、控制器与时钟全部由端口注入，本模块不碰 IO，行为可以脱离 mihomo 直接测试。
// 原则：宁可不动也不乱动。没有证据（控制器不可达、探测设施不可用、全员同时失联、订阅暂空）一律不淘汰、不改成员；
// 淘汰只有「连续两轮被内核判死」与「订阅下架」，补位结果也不回写 `自动选择` 的沉底缓存，各组故障隔离；
// 且从不主动关闭已有连接（切断流式响应会让 Cursor 重试并重复计费）。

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
  admitMember,
  DEAD_STRIKES_TO_EVICT,
  emptyPoolState,
  evictMembers,
  poolMemberNames,
  pruneRetired,
  recordLiveness,
  removeMembers,
  type PoolState
} from './cursorStablePoolState'

/** 池已有成员时一整轮候选都不达标后的补位冷静期：网络差时不要每个周期都重测同一批候选。 */
const FILL_RETRY_COOLDOWN_MS = 2 * 60 * 60 * 1000

/** 池还是空的（尚未建成）时缩短冷静期：冷启动遇短暂波动后尽快重试，不能空池干等两小时。 */
const FILL_EMPTY_RETRY_COOLDOWN_MS = 10 * 60 * 1000

export interface PoolCatalog {
  readonly profileId: string
  readonly entries: readonly PoolCatalogEntry[]
}

export type PoolLivenessProbe =
  | { readonly kind: 'ok'; readonly liveness: PoolLiveness }
  /** 控制器可达，但池组尚未载入内核配置。 */
  | { readonly kind: 'missing' }
  /** 控制器不可达：本轮缺乏运行态证据，跳过而不当成池未载入。 */
  | { readonly kind: 'unreachable' }

export interface PoolPorts {
  now: () => number
  /** 当前订阅的可入池节点；没有订阅或读取失败时为 undefined。 */
  loadCatalog: () => Promise<PoolCatalog | undefined>
  /** 按稳定度证据与延迟排好的候选名（不含任何地区偏置）。 */
  rankCandidates: (catalog: PoolCatalog) => Promise<readonly string[]>
  loadState: () => Promise<PoolState | undefined>
  saveState: (state: PoolState) => Promise<void>
  /** 池在内核里的运行状态；区分「组不在内核」与「控制器不可达」。 */
  readLiveness: () => Promise<PoolLivenessProbe>
  /** 依次直测候选对 `api2.cursor.sh` 的可达性、稳态延迟红线与有效带宽底线，返回第一个通过者。 */
  walk: (
    candidates: readonly string[],
    profileId: string,
    options?: { readonly maxDelayMs?: number }
  ) => Promise<PoolWalkOutcome>
  /** 成员集合变化后重新生成配置并让内核采用。 */
  applyMembership: (profileId: string) => Promise<void>
  log: (message: string) => Promise<void>
}

/** 进程内记忆：重启后重新开始，不落盘。 */
export interface PoolRuntimeMemory {
  /** 此刻之前不再尝试补位。 */
  readonly fillRetryAtMs: number
}

export const INITIAL_POOL_MEMORY: PoolRuntimeMemory = { fillRetryAtMs: 0 }

export interface MaintenanceOutcome {
  readonly memory: PoolRuntimeMemory
  /** 本轮是否改变了成员集合或顺序。 */
  readonly changed: boolean
  /** 池仍未满席且未进入补位冷静期（如冷启动尚缺延迟样本），运行时可短间隔重试而不干等 30 分钟。 */
  readonly needsBootstrapRetry: boolean
}

interface RunContext {
  readonly ports: PoolPorts
  readonly catalog: PoolCatalog
  readonly byName: ReadonlyMap<string, PoolCatalogEntry>
}

function sameMembers(a: PoolState, b: PoolState): boolean {
  const left = poolMemberNames(a)
  const right = poolMemberNames(b)
  return left.length === right.length && left.every((name, index) => name === right[index])
}

/** 内核里的池与状态不一致（上次采用失败、被外部重载等）：成员集合没变也要重新采用。 */
function isRuntimeStale(liveness: PoolLiveness | undefined, state: PoolState): boolean {
  const expected = poolMemberNames(state)
  if (!liveness) {
    return expected.length > 0
  }
  return (
    liveness.observed.size !== expected.length ||
    expected.some((name) => !liveness.observed.has(name))
  )
}

const describeNames = (state: PoolState): string => `[${poolMemberNames(state).join(', ')}]`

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
  const { ports } = context
  await ports.log(
    `evicted ${evict.join(', ')} (judged dead for ${DEAD_STRIKES_TO_EVICT} consecutive rounds)`
  )
  return evictMembers(updated, evict, ports.now())
}

type AdmitStep =
  | { kind: 'admitted'; state: PoolState }
  /** 候选都验证过了，没有一个达标。 */
  | { kind: 'exhausted' }
  /** 本轮没有可验证的候选（探测目标还没有存活样本等），不是节点质量问题。 */
  | { kind: 'empty' }
  /** 探测设施不可用或被取消：不能据此判断任何节点。 */
  | { kind: 'blocked' }

function memberCandidates(context: RunContext, state: PoolState): PoolCandidate[] {
  return state.members.flatMap((member) => {
    const entry = context.byName.get(member.name)
    return entry ? [entry.candidate] : []
  })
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

async function admitFromCandidates(
  context: RunContext,
  state: PoolState,
  ranked: readonly PoolCandidate[],
  excluded: ReadonlySet<string>,
  rejected: Set<string>,
  deferred: Map<string, number>,
  maxDelayMs: number | undefined
): Promise<AdmitStep> {
  const { ports } = context
  let walked = false
  // 先只收新故障域的节点；没有合格者再放宽到同域，宁可同域凑满也不留空位。
  for (const relaxDomain of [false, true]) {
    const candidates = planPoolAdmissions({
      ranked,
      members: memberCandidates(context, state),
      excluded: new Set([...excluded, ...rejected]),
      relaxDomain
    })
    if (candidates.length === 0) {
      continue
    }
    walked = true
    const outcome = await ports.walk(
      candidates,
      context.catalog.profileId,
      maxDelayMs === undefined ? undefined : { maxDelayMs }
    )
    absorbWalkRejections(outcome, rejected, deferred)
    if (outcome.kind === 'passed') {
      deferred.delete(outcome.node)
      await ports.log(`admitted ${outcome.node} (${outcome.detail})`)
      return { kind: 'admitted', state: admitMember(state, outcome.node) }
    }
    if (outcome.kind !== 'exhausted') {
      return { kind: 'blocked' }
    }
  }
  return walked ? { kind: 'exhausted' } : { kind: 'empty' }
}

function deferredCandidatesByDelay(
  context: RunContext,
  deferred: ReadonlyMap<string, number>
): PoolCandidate[] {
  return [...deferred.entries()]
    .sort((a, b) => a[1] - b[1])
    .flatMap(([name]) => {
      const entry = context.byName.get(name)
      return entry ? [entry.candidate] : []
    })
}

async function admitNext(
  context: RunContext,
  state: PoolState,
  ranked: readonly PoolCandidate[],
  rejected: Set<string>,
  deferred: Map<string, number>
): Promise<AdmitStep> {
  // 常规轮排除已延后慢节点，避免跨席重复直测；仅在快速候选耗尽后才按延迟升序放宽兜底。
  const fastStep = await admitFromCandidates(
    context,
    state,
    ranked,
    new Set([...Object.keys(state.retiredAtMs), ...deferred.keys()]),
    rejected,
    deferred,
    CURSOR_POOL_MAX_ADMISSION_DELAY_MS
  )
  if (fastStep.kind === 'admitted' || fastStep.kind === 'blocked' || deferred.size === 0) {
    return fastStep
  }
  return admitFromCandidates(
    context,
    state,
    deferredCandidatesByDelay(context, deferred),
    new Set(Object.keys(state.retiredAtMs)),
    rejected,
    deferred,
    undefined
  )
}

interface FillResult {
  readonly state: PoolState
  readonly fillRetryAtMs: number
}

async function fillSeats(
  context: RunContext,
  initial: PoolState,
  fillRetryAtMs: number
): Promise<FillResult> {
  const { ports, byName } = context
  if (initial.members.length >= CURSOR_STABLE_POOL_SIZE || ports.now() < fillRetryAtMs) {
    return { state: initial, fillRetryAtMs }
  }
  const rankedNames = await ports.rankCandidates(context.catalog)
  const ranked = rankedNames.flatMap((name) => {
    const entry = byName.get(name)
    return entry ? [entry.candidate] : []
  })
  const rejected = new Set<string>()
  const deferred = new Map<string, number>()
  let state = initial
  while (state.members.length < CURSOR_STABLE_POOL_SIZE) {
    const step = await admitNext(context, state, ranked, rejected, deferred)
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
    return { memory, changed: false, needsBootstrapRetry: false }
  }
  const probe = await ports.readLiveness()
  if (probe.kind === 'unreachable') {
    return { memory, changed: false, needsBootstrapRetry: false }
  }
  const liveness = probe.kind === 'ok' ? probe.liveness : undefined

  const stored = await ports.loadState()
  const initial =
    stored?.profileId === catalog.profileId
      ? pruneRetired(stored, ports.now())
      : emptyPoolState(catalog.profileId)
  const context: RunContext = {
    ports,
    catalog,
    byName: new Map(catalog.entries.map((entry) => [entry.candidate.name, entry]))
  }

  const vanished = initial.members
    .map((member) => member.name)
    .filter((name) => !context.byName.has(name))
  let state = removeMembers(initial, vanished)
  state = await observeLiveness(context, state, liveness)
  const filled = await fillSeats(context, state, memory.fillRetryAtMs)
  state = filled.state

  const changed = !sameMembers(initial, state)
  if (state !== initial) {
    await ports.saveState(state)
  }
  if (changed || isRuntimeStale(liveness, initial)) {
    await ports.log(`pool members ${describeNames(state)}`)
    await ports.applyMembership(catalog.profileId)
  }
  return {
    memory: { fillRetryAtMs: filled.fillRetryAtMs },
    changed,
    needsBootstrapRetry:
      state.members.length < CURSOR_STABLE_POOL_SIZE && filled.fillRetryAtMs === 0
  }
}
