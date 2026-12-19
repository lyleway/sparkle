// [INPUT] 无本地依赖
// [OUTPUT] POOL_STATE_VERSION · PoolMemberState · PoolState · LivenessUpdate · DEAD_STRIKES_TO_EVICT · RETIRE_TTL_MS · emptyPoolState · parsePoolState · poolMemberNames · pruneRetired · recordLiveness · evictMembers · removeMembers · admitMember · preserveMemberSlots · markEvictionReload
// [POS] Cursor 稳定池的持久状态与纯转移：成员（按入池先后，即 fallback 优先级）、连续死亡计数、被淘汰节点的冷却记录。
// 不碰 IO 与时钟（时间由调用方传入），落盘在 cursorStablePoolStore，编排在 cursorStablePoolMaintainer。

export interface PoolMemberState {
  /** 订阅里的原始节点名（池内副本带前缀，见 cursorStablePoolCore::poolNodeNameOf）。 */
  readonly name: string
  /** 连续被观察到「内核判死」的轮数；任何一次存活即清零。 */
  readonly deadStrikes: number
}

/** 状态结构版本：不匹配的旧落盘整份丢弃，确保准入策略升级后重新建池。 */
export const POOL_STATE_VERSION = 4 as const

export interface PoolState {
  readonly version: typeof POOL_STATE_VERSION
  /** 成员只对产生它的订阅有意义：订阅切换后整份状态作废。 */
  readonly profileId: string
  /** 顺序即 fallback 优先级：先入池的在前，稳定优先于最优。 */
  readonly members: readonly PoolMemberState[]
  /** 被淘汰节点名 → 淘汰时刻，冷却期内不再入池，防止刚被换下的抖动节点通过准入后被反复收回。 */
  readonly retiredAtMs: Readonly<Record<string, number>>
  /** 最近一次因 24 小时频死在位淘汰触发整配置重载的时刻（毫秒）；用于跨重启 6 小时限频。 */
  readonly lastEvictionReloadAtMs?: number
}

/**
 * 连续三轮（首次判死后每 5 分钟复核一次，至少跨 10 分钟确认持续不通而非几分钟级服务重启）被内核判死才淘汰：
 * 6 席热备池（3 主用 + 3 专属热备）在单节点挂掉时已 0 秒热切且零撞车，这里给足观察耐心，避免单次短暂维护就把好节点踢出池。
 */
export const DEAD_STRIKES_TO_EVICT = 3

/** 被淘汰节点冷却 2 小时：避免刚踢出的抖动节点立刻反复进出，同时让偶发维护恢复的节点尽快公平回归验证（反复断连由台账 bad 禁赛 3 天拦截）。 */
export const RETIRE_TTL_MS = 2 * 60 * 60 * 1000

export function emptyPoolState(profileId: string): PoolState {
  return { version: POOL_STATE_VERSION, profileId, members: [], retiredAtMs: {} }
}

export function poolMemberNames(state: PoolState): string[] {
  return state.members.map((member) => member.name)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function parseMember(raw: unknown): PoolMemberState | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined
  }
  const { name, deadStrikes } = raw as Record<string, unknown>
  if (typeof name !== 'string' || name.length === 0 || !isNonNegativeInteger(deadStrikes)) {
    return undefined
  }
  return { name, deadStrikes }
}

/** 严格解析落盘内容：结构不符整份丢弃（等同没有状态，由维护流程重新建池），不做猜测式修复。 */
export function parsePoolState(raw: unknown): PoolState | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined
  }
  const { version, profileId, members, retiredAtMs, lastEvictionReloadAtMs } = raw as Record<
    string,
    unknown
  >
  if (
    version !== POOL_STATE_VERSION ||
    typeof profileId !== 'string' ||
    profileId.length === 0 ||
    !Array.isArray(members)
  ) {
    return undefined
  }
  if (typeof retiredAtMs !== 'object' || retiredAtMs === null || Array.isArray(retiredAtMs)) {
    return undefined
  }
  if (
    lastEvictionReloadAtMs !== undefined &&
    (typeof lastEvictionReloadAtMs !== 'number' ||
      !Number.isFinite(lastEvictionReloadAtMs) ||
      lastEvictionReloadAtMs < 0)
  ) {
    return undefined
  }
  const unique = new Map<string, PoolMemberState>()
  for (const rawMember of members) {
    const member = parseMember(rawMember)
    if (!member) {
      return undefined
    }
    unique.set(member.name, member)
  }
  const retired: Record<string, number> = {}
  for (const [name, atMs] of Object.entries(retiredAtMs)) {
    if (typeof atMs !== 'number' || !Number.isFinite(atMs)) {
      return undefined
    }
    retired[name] = atMs
  }
  return {
    version: POOL_STATE_VERSION,
    profileId,
    members: [...unique.values()],
    retiredAtMs: retired,
    ...(lastEvictionReloadAtMs !== undefined ? { lastEvictionReloadAtMs } : {})
  }
}

/**
 * 冷却只在一个 TTL 内有效。时间戳偏离当前时刻一个 TTL 以上说明写入时系统时钟是错的，
 * 否则这条记录要等到真实时间追上它才会过期。
 */
export function pruneRetired(state: PoolState, nowMs: number): PoolState {
  const entries = Object.entries(state.retiredAtMs)
  const kept = entries.filter(([, atMs]) => Math.abs(nowMs - atMs) < RETIRE_TTL_MS)
  if (kept.length === entries.length) {
    return state
  }
  return { ...state, retiredAtMs: Object.fromEntries(kept) }
}

export interface LivenessUpdate {
  state: PoolState
  /** 连续死亡轮数达到阈值、应当淘汰的成员。 */
  evict: string[]
}

/**
 * 记一轮存活观察（成员名 → 内核是否判活，只含内核已知的成员：刚入池、配置尚未重载的成员没有观察值，不记账）。
 * 被观察的成员里没有一个存活时不记账：这与「全部节点同时坏掉」无法区分，
 * 更可能是本机断网，拿它淘汰只会清空池子。
 */
export function recordLiveness(
  state: PoolState,
  observed: ReadonlyMap<string, boolean>
): LivenessUpdate {
  const anyAlive = state.members.some((member) => observed.get(member.name) === true)
  if (!anyAlive) {
    return { state, evict: [] }
  }
  const members = state.members.map((member) => {
    const alive = observed.get(member.name)
    if (alive === undefined) {
      return member
    }
    if (!alive) {
      return { ...member, deadStrikes: member.deadStrikes + 1 }
    }
    return member.deadStrikes === 0 ? member : { ...member, deadStrikes: 0 }
  })
  const evict = members
    .filter((member) => member.deadStrikes >= DEAD_STRIKES_TO_EVICT)
    .map((member) => member.name)
  const unchanged = members.every((member, index) => member === state.members[index])
  return { state: unchanged ? state : { ...state, members }, evict }
}

/** 移出成员并记入冷却；不在池内的名字也记冷却（例如准入后立刻被复核否决的节点）。 */
export function evictMembers(state: PoolState, names: readonly string[], nowMs: number): PoolState {
  if (names.length === 0) {
    return state
  }
  const gone = new Set(names)
  const retiredAtMs = { ...state.retiredAtMs }
  for (const name of gone) {
    retiredAtMs[name] = nowMs
  }
  return {
    ...state,
    members: state.members.filter((member) => !gone.has(member.name)),
    retiredAtMs
  }
}

/** 订阅里已不存在的成员直接移除：它不是被判劣，没有理由冷却（订阅短暂抖动后恢复时可以立刻回来）。 */
export function removeMembers(state: PoolState, names: readonly string[]): PoolState {
  if (names.length === 0) {
    return state
  }
  const gone = new Set(names)
  return { ...state, members: state.members.filter((member) => !gone.has(member.name)) }
}

/** 追加到队尾：新成员是后备，不抢在位节点的优先级。 */
export function admitMember(state: PoolState, name: string): PoolState {
  if (state.members.some((member) => member.name === name)) {
    return state
  }
  return { ...state, members: [...state.members, { name, deadStrikes: 0 }] }
}

/**
 * 淘汰并补位后就地回填腾出的槽位，防止存活老成员整体左移导致各 Cursor 组的主位/热备位错位。
 * 例：原 `[A, B, C, D]` 淘汰 `A` 并补入 `E` → 保持 `B/C/D` 留在槽位 1/2/3，`E` 填入空槽 0 → `[E, B, C, D]`。
 */
export function preserveMemberSlots(
  previousMembers: readonly PoolMemberState[],
  nextState: PoolState
): PoolState {
  if (previousMembers.length === 0 || nextState.members.length === 0) {
    return nextState
  }
  const nextByName = new Map(nextState.members.map((member) => [member.name, member]))
  const prevNames = new Set(previousMembers.map((member) => member.name))
  const newcomers = nextState.members.filter((member) => !prevNames.has(member.name))
  if (newcomers.length === 0) {
    return nextState
  }
  let newcomerCursor = 0
  const reordered: PoolMemberState[] = []
  for (const prev of previousMembers) {
    const surviving = nextByName.get(prev.name)
    if (surviving) {
      reordered.push(surviving)
    } else if (newcomerCursor < newcomers.length) {
      reordered.push(newcomers[newcomerCursor])
      newcomerCursor += 1
    }
  }
  while (newcomerCursor < newcomers.length) {
    reordered.push(newcomers[newcomerCursor])
    newcomerCursor += 1
  }
  const unchanged =
    reordered.length === nextState.members.length &&
    reordered.every((member, index) => member === nextState.members[index])
  return unchanged ? nextState : { ...nextState, members: reordered }
}

/** 记录一次因 24 小时频死在位淘汰触发整配置重载的时刻（供跨重启冷却限频）。 */
export function markEvictionReload(state: PoolState, nowMs: number): PoolState {
  return { ...state, lastEvictionReloadAtMs: nowMs }
}
