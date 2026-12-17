// [INPUT] cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] CURSOR_HEALTH_SETTLE_MS · CURSOR_HEALTH_WINDOW_MS · CURSOR_HEALTH_CLIENT_DISCONNECT_THRESHOLD · CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD · CURSOR_HEALTH_CLIENT_DEDUPE_MS · CURSOR_HEALTH_QUARANTINE_MS · CursorDegradedReason · CursorHealthVerdict · CursorActiveSnapshot · CursorPoolHealthTracker · createCursorPoolHealthTracker · formatContinuousDuration
// [POS] Cursor 稳定池实时数据面自愈与连续运行时长纯逻辑（零 IO、零时钟、全内存）：
//       1) 跟踪 `🎯 Cursor 专用` 当前激活出口的连续在位起点（换节点或内核重置即归零）；
//       2) 在站稳期（60s）后累计 2 分钟窗口内的实时拨号失败与去重客户端传输断连，任一达阈值即判定当前出口数据面劣化，
//          挑出未在 15 分钟冷却期内的池内备选供运行时单点复测并无重载切换，填补「体检绿灯但长流静默死锁」缺口。

import { originalNodeNameOf } from './cursorStablePoolCore'

/** 新出口上岗后的站稳期：旧出口在途连接拖到超时才记下的失败或断连不应算到新出口头上。 */
export const CURSOR_HEALTH_SETTLE_MS = 60_000

/** 实时劣化观察窗口（2 分钟）：既能覆盖连续两次 30 秒静默卡死，又不会把零星偶发错误攒成误切。 */
export const CURSOR_HEALTH_WINDOW_MS = 120_000

/** 客户端传输断连（多标签页同刻断连按 30 秒全局去重）在窗口内达到此次数即判数据面劣化。 */
export const CURSOR_HEALTH_CLIENT_DISCONNECT_THRESHOLD = 2

/** `[TCP] dial 🎯 Cursor 专用` 拨号失败在窗口内达到此次数即判数据面劣化。 */
export const CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD = 6

/** 客户端多会话因同一次卡死同时 `socket_reset`，30 秒内只计 1 次独立断连。 */
export const CURSOR_HEALTH_CLIENT_DEDUPE_MS = 30_000

/** 被数据面守卫换下的出口隔离 15 分钟，防止在两三个席位之间乒乓震荡。 */
export const CURSOR_HEALTH_QUARANTINE_MS = 15 * 60_000

const MAX_FAILURE_TIMESTAMPS = 32

export type CursorDegradedReason = 'client-disconnects' | 'dial-failures'

export interface CursorHealthVerdict {
  readonly degraded: true
  readonly node: string
  readonly reason: CursorDegradedReason
  readonly count: number
}

export interface CursorActiveSnapshot {
  /** `🎯 Cursor 专用` 当前激活成员名（池内带前缀名或原名）；未观测到时为空串。 */
  readonly activeNode: string
  /** 当前成员对应的订阅原名；未观测到时为空串。 */
  readonly originalName: string
  /** 本次连续在位起始时间戳（毫秒）；0 表示尚未建立观测。 */
  readonly sinceMs: number
}

export interface CursorPoolHealthTracker {
  /** 观测当前激活出口；节点变化时重置连续时长并清空旧节点实时故障计数。 */
  observeActive: (node: string, nowMs: number) => void
  /** 获取当前连续在位快照（纯内存读）。 */
  snapshot: () => CursorActiveSnapshot
  /** 记录一次 `[TCP] dial 🎯 Cursor 专用` 拨号失败；达阈值时返回劣化结论。 */
  recordDialFailure: (nowMs: number) => CursorHealthVerdict | undefined
  /** 记录一次 Cursor 客户端真实传输断连（30 秒去重）；达阈值时返回劣化结论。 */
  recordClientDisconnect: (nowMs: number) => CursorHealthVerdict | undefined
  /** 挑选池内替代候选：优先未隔离且未被兄弟组占用的席位，其次未隔离被占，再其次冷却中按最早到期兜底（避免全员冷却时死锁）。 */
  pickReplacements: (
    allMembers: readonly string[],
    failedNode: string,
    nowMs: number,
    occupiedBySiblings?: ReadonlySet<string>
  ) => string[]
  /** 判断某节点当前是否处于 15 分钟隔离期内（顺带清理过期或时钟回拨条目）。 */
  isQuarantined: (node: string, nowMs: number) => boolean
  /** 仅标记某节点进入 15 分钟冷却隔离（供粘性固定控制器在节点探针死亡或冷却放弃时同步，避免数据面自愈立刻切回）。 */
  quarantine: (node: string, nowMs: number) => void
  /** 完成无重载降级切换后：隔离旧节点并立即把连续计时切到新节点。 */
  markSwitched: (fromNode: string, toNode: string, nowMs: number) => void
  /** 内核重启或控制器断联时清空当前连续计时与实时计数。 */
  reset: () => void
}

function pruneWindow(timestamps: number[], nowMs: number): void {
  const cutoff = nowMs - CURSOR_HEALTH_WINDOW_MS
  while (timestamps.length > 0 && timestamps[0] < cutoff) {
    timestamps.shift()
  }
  if (timestamps.length > MAX_FAILURE_TIMESTAMPS) {
    timestamps.splice(0, timestamps.length - MAX_FAILURE_TIMESTAMPS)
  }
}

export function createCursorPoolHealthTracker(): CursorPoolHealthTracker {
  let activeNode = ''
  let sinceMs = 0
  let dialFailures: number[] = []
  let clientDisconnects: number[] = []
  let lastClientDisconnectMs = Number.NEGATIVE_INFINITY
  const quarantinedUntil = new Map<string, number>()

  function clearEvents(): void {
    dialFailures = []
    clientDisconnects = []
    lastClientDisconnectMs = Number.NEGATIVE_INFINITY
  }

  function isSettled(nowMs: number): boolean {
    return activeNode.length > 0 && sinceMs > 0 && nowMs - sinceMs >= CURSOR_HEALTH_SETTLE_MS
  }

  function observeActive(node: string, nowMs: number): void {
    if (!node) {
      return
    }
    if (node !== activeNode) {
      activeNode = node
      sinceMs = nowMs
      clearEvents()
    }
  }

  function snapshot(): CursorActiveSnapshot {
    return {
      activeNode,
      originalName: activeNode ? (originalNodeNameOf(activeNode) ?? activeNode) : '',
      sinceMs
    }
  }

  function recordDialFailure(nowMs: number): CursorHealthVerdict | undefined {
    if (!isSettled(nowMs)) {
      return undefined
    }
    dialFailures.push(nowMs)
    pruneWindow(dialFailures, nowMs)
    if (dialFailures.length >= CURSOR_HEALTH_DIAL_FAILURE_THRESHOLD) {
      return {
        degraded: true,
        node: activeNode,
        reason: 'dial-failures',
        count: dialFailures.length
      }
    }
    return undefined
  }

  function recordClientDisconnect(nowMs: number): CursorHealthVerdict | undefined {
    if (!isSettled(nowMs)) {
      return undefined
    }
    if (nowMs - lastClientDisconnectMs < CURSOR_HEALTH_CLIENT_DEDUPE_MS) {
      return undefined
    }
    lastClientDisconnectMs = nowMs
    clientDisconnects.push(nowMs)
    pruneWindow(clientDisconnects, nowMs)
    if (clientDisconnects.length >= CURSOR_HEALTH_CLIENT_DISCONNECT_THRESHOLD) {
      return {
        degraded: true,
        node: activeNode,
        reason: 'client-disconnects',
        count: clientDisconnects.length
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
    occupiedBySiblings?: ReadonlySet<string>
  ): string[] {
    for (const [node, until] of quarantinedUntil) {
      // 时钟回拨（until 远超一个隔离期）或已到期一律清除
      if (until <= nowMs || until - nowMs > CURSOR_HEALTH_QUARANTINE_MS) {
        quarantinedUntil.delete(node)
      }
    }
    const freshFree: string[] = []
    const freshOccupied: string[] = []
    const coolingFree: { node: string; until: number }[] = []
    const coolingOccupied: { node: string; until: number }[] = []
    for (const member of allMembers) {
      if (member === failedNode || originalNodeNameOf(member) === undefined) {
        continue
      }
      const occupied = occupiedBySiblings?.has(member) === true
      const until = quarantinedUntil.get(member)
      if (until === undefined || until <= nowMs) {
        ;(occupied ? freshOccupied : freshFree).push(member)
      } else {
        ;(occupied ? coolingOccupied : coolingFree).push({ node: member, until })
      }
    }
    coolingFree.sort((a, b) => a.until - b.until)
    coolingOccupied.sort((a, b) => a.until - b.until)
    return [
      ...freshFree,
      ...freshOccupied,
      ...coolingFree.map((item) => item.node),
      ...coolingOccupied.map((item) => item.node)
    ]
  }

  function quarantine(node: string, nowMs: number): void {
    if (node) {
      quarantinedUntil.set(node, nowMs + CURSOR_HEALTH_QUARANTINE_MS)
    }
  }

  function markSwitched(fromNode: string, toNode: string, nowMs: number): void {
    quarantine(fromNode, nowMs)
    activeNode = toNode
    sinceMs = nowMs
    clearEvents()
  }

  function reset(): void {
    activeNode = ''
    sinceMs = 0
    clearEvents()
  }

  return {
    observeActive,
    snapshot,
    recordDialFailure,
    recordClientDisconnect,
    pickReplacements,
    isQuarantined,
    quarantine,
    markSwitched,
    reset
  }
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
