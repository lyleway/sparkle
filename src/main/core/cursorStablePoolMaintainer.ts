// [INPUT] autoSelectQualityWalk::WalkOutcome (POS: 候选遍历：按序逐个验证候选节点) ·
//         cursorStablePoolCore::CURSOR_STABLE_POOL_SIZE/PoolCatalogEntry/PoolCandidate/PoolLiveness/planPoolAdmissions (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolState (POS: Cursor 稳定池的持久状态与纯转移) ·
//         sparkleNodeQualityCore::ReviewState/ThroughputReading/classifyIncumbent/startReview/isReviewDue/advanceReview (POS: `自动选择` 节点质量闸门的纯决策层)
// [OUTPUT] PoolCatalog · PoolPorts · PoolRuntimeMemory · MaintenanceOutcome · INITIAL_POOL_MEMORY · maintainCursorStablePool
// [POS] Cursor 稳定池的维护编排：对账订阅与成员 → 记存活 → 复查在位节点吞吐 → 补位，成员集合变化时落盘并让内核采用新配置。
// 探测、订阅读取、控制器与时钟全部由端口注入，本模块不碰 IO，行为可以脱离 mihomo 直接测试。
// 原则：宁可不动也不乱动。没有证据（探测设施不可用、全员同时失联、订阅暂空）一律不淘汰、不改成员；
// 淘汰与补位都会触发整配置重载，所以只在有明确证据时发生，且从不主动关闭已有连接（切断流式响应会让 Cursor 重试并重复计费）。

import type { WalkOutcome } from './autoSelectQualityWalk'
import {
  CURSOR_STABLE_POOL_SIZE,
  planPoolAdmissions,
  type PoolCandidate,
  type PoolCatalogEntry,
  type PoolLiveness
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
import {
  advanceReview,
  classifyIncumbent,
  isReviewDue,
  startReview,
  type ReviewState,
  type ThroughputReading
} from './sparkleNodeQualityCore'

/**
 * 首次读数劣化后同一轮内的复测间隔：两次读数需相隔 45 秒以上、5 分钟以内才算确认（见 advanceReview），
 * 而维护周期是半小时，不在本轮内复测就永远凑不齐确认窗口。
 */
const CONFIRM_GAP_MS = 50_000

/** 一整轮候选都不达标后的补位冷静期：网络差时不要每个周期都重测同一批候选。 */
const FILL_RETRY_COOLDOWN_MS = 2 * 60 * 60 * 1000

export interface PoolCatalog {
  readonly profileId: string
  readonly entries: readonly PoolCatalogEntry[]
}

export interface PoolPorts {
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** 当前订阅的可入池节点；没有订阅或读取失败时为 undefined。 */
  loadCatalog: () => Promise<PoolCatalog | undefined>
  /** 按地区优先级与延迟排好的候选名，只含已知存活、未沉底、未锁区的节点。 */
  rankCandidates: (catalog: PoolCatalog) => Promise<readonly string[]>
  loadState: () => Promise<PoolState | undefined>
  saveState: (state: PoolState) => Promise<void>
  /** 池在内核里的运行状态；池组尚未载入配置（或控制器不可达）时为 undefined。 */
  readLiveness: () => Promise<PoolLiveness | undefined>
  /** 依次验证候选（地区 → 下载吞吐 → 对照站点），返回第一个达标者。 */
  walk: (candidates: readonly string[]) => Promise<WalkOutcome>
  /** 记下被比较证据判劣的节点，与 `自动选择` 共享这份沉底记录。 */
  markSunk: (names: readonly string[]) => Promise<void>
  /** 在位节点的下载吞吐读数。 */
  measureActive: (node: string) => Promise<ThroughputReading>
  /** 成员集合变化后重新生成配置并让内核采用。 */
  applyMembership: (profileId: string) => Promise<void>
  log: (message: string) => Promise<void>
}

/** 进程内记忆：重启后重新开始，不落盘。 */
export interface PoolRuntimeMemory {
  /** 在位节点的复查计时。 */
  readonly review: ReviewState | undefined
  /** 此刻之前不再尝试补位。 */
  readonly fillRetryAtMs: number
}

export const INITIAL_POOL_MEMORY: PoolRuntimeMemory = { review: undefined, fillRetryAtMs: 0 }

export interface MaintenanceOutcome {
  readonly memory: PoolRuntimeMemory
  /** 本轮是否改变了成员集合或顺序。 */
  readonly changed: boolean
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

interface ReviewResult {
  readonly state: PoolState
  readonly review: ReviewState | undefined
}

/** 复查正在承载新连接的成员：质量以小时级速度退化，只测在位节点，后备节点不消耗流量。 */
async function reviewActive(
  context: RunContext,
  state: PoolState,
  memory: PoolRuntimeMemory,
  active: string | undefined
): Promise<ReviewResult> {
  const { ports } = context
  if (!active || !state.members.some((member) => member.name === active)) {
    return { state, review: undefined }
  }
  const review = memory.review?.node === active ? memory.review : startReview(active, ports.now())
  if (!isReviewDue(review, ports.now())) {
    return { state, review }
  }

  let outcome = advanceReview(
    review,
    classifyIncumbent(await ports.measureActive(active)),
    ports.now()
  )
  if (!outcome.degraded && outcome.state.firstDegradedAtMs > 0) {
    await ports.sleep(CONFIRM_GAP_MS)
    outcome = advanceReview(
      outcome.state,
      classifyIncumbent(await ports.measureActive(active)),
      ports.now()
    )
  }
  if (!outcome.degraded) {
    return { state, review: outcome.state }
  }
  await ports.log(`evicted ${active} (download throughput degraded, confirmed by two readings)`)
  return { state: evictMembers(state, [active], ports.now()), review: undefined }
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

async function admitNext(
  context: RunContext,
  state: PoolState,
  ranked: readonly PoolCandidate[],
  rejected: Set<string>
): Promise<AdmitStep> {
  const { ports } = context
  let walked = false
  // 先只收新故障域的节点；没有合格者再放宽到同域，宁可同域凑满也不留空位。
  for (const relaxDomain of [false, true]) {
    const candidates = planPoolAdmissions({
      ranked,
      members: memberCandidates(context, state),
      excluded: new Set([...Object.keys(state.retiredAtMs), ...rejected]),
      relaxDomain
    })
    if (candidates.length === 0) {
      continue
    }
    walked = true
    const outcome = await ports.walk(candidates)
    if (outcome.kind === 'passed') {
      // 只有找到了达标者才沉底落选者（比较证据）：没有替代时沉底只会让候选池更差。
      await ports.markSunk(outcome.rejected.map((item) => item.node))
      await ports.log(`admitted ${outcome.node} (${outcome.detail})`)
      return { kind: 'admitted', state: admitMember(state, outcome.node) }
    }
    if (outcome.kind !== 'exhausted') {
      return { kind: 'blocked' }
    }
    for (const item of outcome.rejected) {
      rejected.add(item.node)
    }
  }
  return walked ? { kind: 'exhausted' } : { kind: 'empty' }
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
  const ranked = (await ports.rankCandidates(context.catalog)).flatMap((name) => {
    const entry = byName.get(name)
    return entry ? [entry.candidate] : []
  })
  const rejected = new Set<string>()
  let state = initial
  while (state.members.length < CURSOR_STABLE_POOL_SIZE) {
    const step = await admitNext(context, state, ranked, rejected)
    if (step.kind === 'admitted') {
      state = step.state
      continue
    }
    if (step.kind === 'exhausted') {
      await ports.log(
        `no candidate qualified, filling paused for a while (${state.members.length}/${CURSOR_STABLE_POOL_SIZE} seats)`
      )
      return { state, fillRetryAtMs: ports.now() + FILL_RETRY_COOLDOWN_MS }
    }
    return { state, fillRetryAtMs: 0 }
  }
  return { state, fillRetryAtMs: 0 }
}

/**
 * 一轮维护。订阅暂时读不到或为空时整轮跳过：此时「成员不在订阅里」没有证据价值。
 * 成员集合变化（或内核里的池与状态不一致）才让内核重新采用配置；其余变化（计数、冷却）只落盘。
 */
export async function maintainCursorStablePool(
  ports: PoolPorts,
  memory: PoolRuntimeMemory
): Promise<MaintenanceOutcome> {
  const catalog = await ports.loadCatalog()
  if (!catalog || catalog.entries.length === 0) {
    return { memory, changed: false }
  }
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

  const liveness = await ports.readLiveness()
  const vanished = initial.members
    .map((member) => member.name)
    .filter((name) => !context.byName.has(name))
  let state = removeMembers(initial, vanished)
  state = await observeLiveness(context, state, liveness)
  const reviewed = await reviewActive(context, state, memory, liveness?.active)
  const filled = await fillSeats(context, reviewed.state, memory.fillRetryAtMs)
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
    memory: { review: reviewed.review, fillRetryAtMs: filled.fillRetryAtMs },
    changed
  }
}
