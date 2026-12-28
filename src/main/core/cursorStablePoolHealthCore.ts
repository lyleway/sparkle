// [INPUT] cursorNodeEvidenceCore::sortByEvidence/NodeEvidence (POS: 节点稳定度台账证据排序纯逻辑) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] CURSOR_HEALTH_SETTLE_MS · CURSOR_HEALTH_WINDOW_MS · CURSOR_HEALTH_DIAL_BURST_WINDOW_MS · CURSOR_HEALTH_DIAL_BURST_THRESHOLD · CURSOR_HEALTH_MIN_DEGRADED_FAILURES · CURSOR_HEALTH_FAST_PROBE_FAILURES · CURSOR_HEALTH_QUARANTINE_MS · CURSOR_HEALTH_JITTER_QUARANTINE_MS · CursorDegradedReason · CursorHealthVerdict · CursorActiveSnapshot · CursorPoolHealthTracker · sortPoolMembersByEvidence · createCursorPoolHealthTracker · formatContinuousDuration · formatCursorUptimeTooltip · withPoolDeadStrikes
// [POS] Cursor 稳定池三组独立实时数据面自愈与连续运行时长纯逻辑（零 IO、零时钟、全内存）：
//       1) 跟踪各 Cursor 专用组当前激活出口的连续在位起点（换节点或内核重置即归零）；
//       2) 在站稳期（60s）后对内核拨号失败按 15 秒突发窗去重：单次突发 ≥ 2 条时立刻下发 `probe-now` 触发两轮独立复测（2–3 秒瞬抖零误切，真死秒切），
//          2 分钟内同时满足跨 ≥ 3 个独立突发窗且累计 ≥ 6 条原始失败时下发 `degraded` 绕过探针兜底（既防 3 条零星分散失败误切，又防单次并发放大，同时捕获探针绿灯但数据面黑洞）；
//       3) 结合离线台账劣化名单与 15 分钟隔离期优先挑选健康且未被兄弟组占用的池内备选供无重载改选（永不死锁）。

import { sortByEvidence, type NodeEvidence } from './cursorNodeEvidenceCore'
import { originalNodeNameOf } from './cursorStablePoolCore'

/** 新出口上岗后的站稳期：旧出口在途连接拖到超时才记下的拨号失败不应算到新出口头上。 */
export const CURSOR_HEALTH_SETTLE_MS = 60_000

/** 实时劣化观察窗口（2 分钟）：既能及时捕获持续拨号失败，又不会把零星偶发错误攒成误切。 */
export const CURSOR_HEALTH_WINDOW_MS = 120_000

/** 拨号突发去重窗口（15 秒）：同一场 2–3 秒瞬抖里并发多条 socket 超时只计为 1 个独立故障窗。 */
export const CURSOR_HEALTH_DIAL_BURST_WINDOW_MS = 15_000

/** 观察窗口内累计达到这么多独立拨号突发窗（且总失败数达底线）即判持续数据面劣化，绕过探针直接切走。 */
export const CURSOR_HEALTH_DIAL_BURST_THRESHOLD = 3

/** 判持续数据面劣化所需的 2 分钟内最低原始拨号失败总数：防止 3 次零星单条失败（1+1+1）绕过探针误切健康节点。 */
export const CURSOR_HEALTH_MIN_DEGRADED_FAILURES = 6

/** 单个 15 秒突发窗内原始拨号失败达到此次数即触发一次非阻塞两轮独立复测，实现真死秒级止损。 */
export const CURSOR_HEALTH_FAST_PROBE_FAILURES = 2

/** 被数据面守卫换下或双次复测判死的出口隔离 15 分钟，防止在席位之间乒乓震荡。 */
export const CURSOR_HEALTH_QUARANTINE_MS = 15 * 60_000

/** 跨组共享抖动期被迫避让的短隔离时长（3 分钟）：避免 26s 共享抖动误把健康节点打入 15 分钟冷宫。 */
export const CURSOR_HEALTH_JITTER_QUARANTINE_MS = 3 * 60_000

const MAX_BURST_WINDOWS = 16
const MAX_RAW_FAILURES = 64

export type CursorDegradedReason = 'dial-failures'

export type CursorHealthVerdict =
  | {
      readonly kind: 'degraded'
      readonly degraded: true
      readonly node: string
      readonly reason: CursorDegradedReason
      readonly count: number
    }
  | {
      readonly kind: 'probe-now'
      readonly degraded: false
      readonly node: string
      readonly reason: 'dial-burst'
      readonly count: number
    }

export interface CursorActiveSnapshot {
  /** 当前组激活成员名（池内带前缀名或原名）；未观测到时为空串。 */
  readonly activeNode: string
  /** 当前成员对应的订阅原名；未观测到时为空串。 */
  readonly originalName: string
  /** 本次连续在位起始时间戳（毫秒）；0 表示尚未建立观测。 */
  readonly sinceMs: number
  /** 最近一次真实换节点切入当前出口的时间戳（毫秒）；首次冷观测或重置后为 0（区别于 GUI 重启后的初始观测）。 */
  readonly switchedAtMs: number
}

export interface CursorPoolHealthTracker {
  /** 观测当前激活出口；节点变化时重置连续时长并清空旧节点实时故障计数。 */
  observeActive: (node: string, nowMs: number) => void
  /** 获取当前连续在位快照（纯内存读）。 */
  snapshot: () => CursorActiveSnapshot
  /** 记录一次内核拨号失败；单窗突发触发 `probe-now`，跨窗持续劣化触发 `degraded`。 */
  recordDialFailure: (nowMs: number) => CursorHealthVerdict | undefined
  /**
   * 挑选池内替代候选（永不死锁）：
   * 1) 健康 + 未隔离 + 空闲；2) 健康 + 未隔离 + 兄弟占用；
   * 3) 台账劣化 + 未隔离 + 空闲；4) 台账劣化 + 未隔离 + 兄弟占用；
   * 5) 冷却中空闲（健康优先、再按最早到期）；6) 冷却中兄弟占用（健康优先、再按最早到期）。
   * 传入 `isUdpOriginalName` 时，同健康档位内严格 TCP 优先于 UDP（健康 UDP 仍优先于 `bad` TCP）。
   */
  pickReplacements: (
    allMembers: readonly string[],
    failedNode: string,
    nowMs: number,
    occupiedBySiblings?: ReadonlySet<string>,
    degradedOriginalNames?: ReadonlySet<string>,
    evidence?: ReadonlyMap<string, NodeEvidence>,
    isUdpOriginalName?: (originalName: string) => boolean
  ) => string[]
  /** 判断某节点当前是否处于 15 分钟隔离期内（顺带清理过期或时钟回拨条目）。 */
  isQuarantined: (node: string, nowMs: number) => boolean
  /** 标记某节点进入冷却隔离（默认 15 分钟；抖动期避让可传短隔离，上限钳制在 15 分钟），避免兄弟组立刻切回刚挂掉的节点。 */
  quarantine: (node: string, nowMs: number, durationMs?: number) => void
  /** 抖动复核确认原节点已恢复时清空实时拨号突发窗，同时保留当前在位连续运行时长。 */
  clearDialFailures: () => void
  /** 完成无重载切换后：隔离旧节点（默认 15 分钟，抖动期可传短隔离）并立即把连续计时切到新节点。 */
  markSwitched: (fromNode: string, toNode: string, nowMs: number, quarantineMs?: number) => void
  /** 内核重启或控制器断联时清空当前连续计时与实时计数。 */
  reset: () => void
}

function pruneTimestamps(timestamps: number[], nowMs: number, maxLen: number): void {
  const cutoff = nowMs - CURSOR_HEALTH_WINDOW_MS
  while (timestamps.length > 0 && timestamps[0] < cutoff) {
    timestamps.shift()
  }
  if (timestamps.length > maxLen) {
    timestamps.splice(0, timestamps.length - maxLen)
  }
}

/**
 * 按订阅原名复用 {@link sortByEvidence} 重排带 `稳定池·` 前缀的成员列表；
 * 传入 `isUdpOriginalName` 时执行四档保序分区（健康 TCP > 健康 UDP > 异常 TCP > 异常 UDP），无证据时仍保序把 TCP 排在 UDP 前，永不丢元素。
 */
export function sortPoolMembersByEvidence(
  members: readonly string[],
  evidence?: ReadonlyMap<string, NodeEvidence>,
  isUdpOriginalName?: (originalName: string) => boolean
): string[] {
  if (members.length < 2) {
    return [...members]
  }
  const hasEvidence = evidence !== undefined && evidence.size > 0
  if (!hasEvidence && !isUdpOriginalName) {
    return [...members]
  }
  const byOriginal = new Map<string, string[]>()
  const originalNames: string[] = []
  for (const member of members) {
    const key = originalNodeNameOf(member) ?? member
    const list = byOriginal.get(key)
    if (list) {
      list.push(member)
    } else {
      byOriginal.set(key, [member])
      originalNames.push(key)
    }
  }
  const rankedNames = hasEvidence ? sortByEvidence(originalNames, evidence) : originalNames
  let finalNames = rankedNames
  if (isUdpOriginalName) {
    const healthyTcp: string[] = []
    const healthyUdp: string[] = []
    const badTcp: string[] = []
    const badUdp: string[] = []
    for (const name of rankedNames) {
      const isBad = evidence?.get(name)?.tier === 'bad'
      const isUdp = isUdpOriginalName(name)
      if (isBad) {
        ;(isUdp ? badUdp : badTcp).push(name)
      } else {
        ;(isUdp ? healthyUdp : healthyTcp).push(name)
      }
    }
    finalNames = [...healthyTcp, ...healthyUdp, ...badTcp, ...badUdp]
  }
  const ordered: string[] = []
  for (const name of finalNames) {
    const list = byOriginal.get(name)
    if (list) {
      ordered.push(...list)
    }
  }
  return ordered
}

export function createCursorPoolHealthTracker(): CursorPoolHealthTracker {
  let activeNode = ''
  let sinceMs = 0
  let switchedAtMs = 0
  let burstWindows: number[] = []
  let rawFailures: number[] = []
  let currentBurstRawCount = 0
  let currentBurstProbed = false
  const quarantinedUntil = new Map<string, number>()

  function clearEvents(): void {
    burstWindows = []
    rawFailures = []
    currentBurstRawCount = 0
    currentBurstProbed = false
  }

  function isSettled(nowMs: number): boolean {
    return activeNode.length > 0 && sinceMs > 0 && nowMs - sinceMs >= CURSOR_HEALTH_SETTLE_MS
  }

  function observeActive(node: string, nowMs: number): void {
    if (!node) {
      return
    }
    if (node !== activeNode) {
      if (activeNode.length > 0) {
        switchedAtMs = nowMs
      }
      activeNode = node
      sinceMs = nowMs
      clearEvents()
    }
  }

  function snapshot(): CursorActiveSnapshot {
    return {
      activeNode,
      originalName: activeNode ? (originalNodeNameOf(activeNode) ?? activeNode) : '',
      sinceMs,
      switchedAtMs
    }
  }

  function recordDialFailure(nowMs: number): CursorHealthVerdict | undefined {
    if (!isSettled(nowMs)) {
      return undefined
    }
    const lastBurst = burstWindows[burstWindows.length - 1]
    if (lastBurst === undefined || nowMs < lastBurst) {
      burstWindows = [nowMs]
      rawFailures = [nowMs]
      currentBurstRawCount = 1
      currentBurstProbed = false
    } else if (nowMs - lastBurst >= CURSOR_HEALTH_DIAL_BURST_WINDOW_MS) {
      burstWindows.push(nowMs)
      rawFailures.push(nowMs)
      currentBurstRawCount = 1
      currentBurstProbed = false
    } else {
      rawFailures.push(nowMs)
      currentBurstRawCount += 1
    }
    pruneTimestamps(burstWindows, nowMs, MAX_BURST_WINDOWS)
    pruneTimestamps(rawFailures, nowMs, MAX_RAW_FAILURES)
    if (
      burstWindows.length >= CURSOR_HEALTH_DIAL_BURST_THRESHOLD &&
      rawFailures.length >= CURSOR_HEALTH_MIN_DEGRADED_FAILURES
    ) {
      return {
        kind: 'degraded',
        degraded: true,
        node: activeNode,
        reason: 'dial-failures',
        count: rawFailures.length
      }
    }
    if (!currentBurstProbed && currentBurstRawCount >= CURSOR_HEALTH_FAST_PROBE_FAILURES) {
      currentBurstProbed = true
      return {
        kind: 'probe-now',
        degraded: false,
        node: activeNode,
        reason: 'dial-burst',
        count: currentBurstRawCount
      }
    }
    return undefined
  }

  function isQuarantined(node: string, nowMs: number): boolean {
    const until = quarantinedUntil.get(node)
    if (until === undefined) {
      return false
    }
    if (until <= nowMs || until - nowMs > CURSOR_HEALTH_QUARANTINE_MS) {
      quarantinedUntil.delete(node)
      return false
    }
    return true
  }

  function pickReplacements(
    allMembers: readonly string[],
    failedNode: string,
    nowMs: number,
    occupiedBySiblings?: ReadonlySet<string>,
    degradedOriginalNames?: ReadonlySet<string>,
    evidence?: ReadonlyMap<string, NodeEvidence>,
    isUdpOriginalName?: (originalName: string) => boolean
  ): string[] {
    for (const [node, until] of quarantinedUntil) {
      // 时钟回拨（until 远超一个隔离期）或已到期一律清除
      if (until <= nowMs || until - nowMs > CURSOR_HEALTH_QUARANTINE_MS) {
        quarantinedUntil.delete(node)
      }
    }
    const orderedMembers = sortPoolMembersByEvidence(allMembers, evidence, isUdpOriginalName)
    const evidenceRank = new Map<string, number>()
    for (let i = 0; i < orderedMembers.length; i += 1) {
      evidenceRank.set(orderedMembers[i], i)
    }
    const healthyFreshFree: string[] = []
    const healthyFreshOccupied: string[] = []
    const degradedFreshFree: string[] = []
    const degradedFreshOccupied: string[] = []
    const coolingFree: { node: string; until: number; degraded: boolean }[] = []
    const coolingOccupied: { node: string; until: number; degraded: boolean }[] = []
    for (const member of orderedMembers) {
      const originalName = originalNodeNameOf(member)
      if (member === failedNode || originalName === undefined) {
        continue
      }
      const occupied = occupiedBySiblings?.has(member) === true
      const degraded = degradedOriginalNames?.has(originalName) === true
      const until = quarantinedUntil.get(member)
      if (until === undefined || until <= nowMs) {
        if (degraded) {
          ;(occupied ? degradedFreshOccupied : degradedFreshFree).push(member)
        } else {
          ;(occupied ? healthyFreshOccupied : healthyFreshFree).push(member)
        }
      } else {
        ;(occupied ? coolingOccupied : coolingFree).push({ node: member, until, degraded })
      }
    }
    const sortCooling = (
      a: { node: string; until: number; degraded: boolean },
      b: { node: string; until: number; degraded: boolean }
    ): number =>
      Number(a.degraded) - Number(b.degraded) ||
      a.until - b.until ||
      (evidenceRank.get(a.node) ?? 0) - (evidenceRank.get(b.node) ?? 0)
    coolingFree.sort(sortCooling)
    coolingOccupied.sort(sortCooling)
    return [
      ...healthyFreshFree,
      ...healthyFreshOccupied,
      ...degradedFreshFree,
      ...degradedFreshOccupied,
      ...coolingFree.map((item) => item.node),
      ...coolingOccupied.map((item) => item.node)
    ]
  }

  function quarantine(
    node: string,
    nowMs: number,
    durationMs: number = CURSOR_HEALTH_QUARANTINE_MS
  ): void {
    if (node) {
      const clampedMs = Math.min(Math.max(0, durationMs), CURSOR_HEALTH_QUARANTINE_MS)
      quarantinedUntil.set(node, nowMs + clampedMs)
    }
  }

  function markSwitched(
    fromNode: string,
    toNode: string,
    nowMs: number,
    quarantineMs?: number
  ): void {
    quarantine(fromNode, nowMs, quarantineMs)
    activeNode = toNode
    sinceMs = nowMs
    switchedAtMs = nowMs
    clearEvents()
  }

  function reset(): void {
    activeNode = ''
    sinceMs = 0
    switchedAtMs = 0
    clearEvents()
  }

  function clearDialFailures(): void {
    clearEvents()
  }

  return {
    observeActive,
    snapshot,
    recordDialFailure,
    pickReplacements,
    isQuarantined,
    quarantine,
    clearDialFailures,
    markSwitched,
    reset
  }
}

/** 把池状态里的连续判死轮次附加到各 Cursor 专用组激活节点状态（纯函数，不修改入参）。 */
export function withPoolDeadStrikes(
  status: CursorPoolStatusMap,
  members: readonly { readonly name: string; readonly deadStrikes: number }[],
  threshold: number
): CursorPoolStatusMap {
  const byName = new Map(members.map((member) => [member.name, member.deadStrikes]))
  const result: CursorPoolStatusMap = {}
  for (const [group, snapshot] of Object.entries(status)) {
    const deadStrikes = snapshot.originalName ? byName.get(snapshot.originalName) : undefined
    result[group] =
      deadStrikes === undefined
        ? snapshot
        : { ...snapshot, deadStrikes, deadStrikesToEvict: threshold }
  }
  return result
}

/** 将连续运行时长（毫秒）格式化为紧凑可读文案：`<1m` / `12m` / `3h 20m` / `2d 5h`。 */
export function formatContinuousDuration(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 60_000) {
    return '<1m'
  }
  const totalMinutes = Math.floor(elapsedMs / 60_000)
  if (totalMinutes < 60) {
    return `${totalMinutes}m`
  }
  const totalHours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`
  }
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`
}

const TIER_LABELS: Readonly<Record<'proven' | 'unknown' | 'bad', string>> = {
  proven: '稳健',
  unknown: '观察中',
  bad: '异常'
}

/** 组装 `CursorUptimeBadge` 悬停提示：连续在位起始时刻 + 池内连续判死轮次 + 稳定度分档 + 近期路由/失败 + 24h 真实强换/孤立断连实损。 */
export function formatCursorUptimeTooltip(status: CursorPoolStatus): string {
  const date = new Date(status.sinceMs)
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  const parts: string[] = [`自 ${clock} 起连续在位（未切换节点，不代表测速健康）`]
  if (typeof status.deadStrikes === 'number' && typeof status.deadStrikesToEvict === 'number') {
    parts.push(
      status.deadStrikes > 0
        ? `池内连续判死 ${status.deadStrikes}/${status.deadStrikesToEvict} 轮（达 ${status.deadStrikesToEvict} 轮淘汰）`
        : `池内体检 0/${status.deadStrikesToEvict} 轮判死`
    )
  }
  if (status.tier) {
    parts.push(TIER_LABELS[status.tier])
  }
  if (typeof status.attempts === 'number' && status.attempts > 0) {
    const fails = status.failures ?? 0
    const pct = ((status.failureRate ?? 0) * 100).toFixed(2)
    parts.push(`近期 ${status.attempts} 次 / ${fails} 失败 (${pct}%)`)
  }
  if (
    status.evictions24h !== undefined ||
    status.clientDisconnects24h !== undefined ||
    (status.outages24h ?? 0) > 0
  ) {
    const ev = status.evictions24h ?? 0
    const disc = status.clientDisconnects24h ?? 0
    const out = status.outages24h ?? 0
    const base =
      ev === 0 && disc === 0 ? (out > 0 ? '' : '24h 零实损') : `24h 强换 ${ev} / 断连 ${disc}`
    if (base) parts.push(base)
    if (out > 0) parts.push(`24h 宕机 ${out}`)
  }
  return parts.join(' · ')
}
