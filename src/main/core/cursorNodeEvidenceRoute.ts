// [INPUT] cursorNodeEvidenceSchema::ActivePoolPin/GroupLastRoute/RouteHistoryEntry (POS: 节点稳定度台账的数据结构与反序列化校验) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/SINGLE_CURSOR_DEDICATED_GROUP_NAME (POS: Sparkle 分组命名唯一出处)
// [OUTPUT] ATTRIBUTION_WINDOW_MS · POST_SWITCH_SETTLE_GRACE_MS · CONNECTION_BIRTH_SWITCH_MARGIN_MS · MAX_ROUTE_HISTORY_PER_GROUP · CORE_COVERAGE_JOIN_GAP_MS · CoreCoverageSpan · BirthRouteLookup · isWithinAttributionWindow · isInPostSwitchSettleGrace · isInPinSettleGrace · mergeCoreCoverageSpans · isInCoreCoverage · isUncoveredColdDisconnect · recordRouteHistoryTransition · isImmediatePreviousRouteLeaf · resolveRouteAtBirth · getGroupLastSwitchAtMs · pruneRouteHistory · resolveClientDisconnectLeaf · updateGroupLastRoute · pruneExpiredRouteGrace
// [POS] 节点稳定度台账的分组路由追踪与客户端断连归属纯逻辑：维护每组最近路由、60 秒切叶站稳期与按组有界切叶历史（`routeHistory`），
//       有连接出生时刻（`bornAtMs`）时按建连当时真实节点归因（切换后 5 秒握手重叠区保守丢弃不误伤新节点），杜绝无损切组后滞留老连接嫁祸新接盘节点。

import type {
  ActivePoolPin,
  GroupLastRoute,
  RouteHistoryEntry
} from './cursorNodeEvidenceSchema'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  SINGLE_CURSOR_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'

export const ATTRIBUTION_WINDOW_MS = 120_000
/** 切换出口后 60 秒站稳期（与 `CURSOR_HEALTH_SETTLE_MS` 对齐）：无连接出生时刻时屏蔽滞后到达的旧流超时。 */
export const POST_SWITCH_SETTLE_GRACE_MS = 60_000
/** 切叶后连接握手重叠余量（5 秒）：覆盖在途 TCP/TLS/H2 建连在切组后才完成握手的边沿，防止旧节点在途连接嫁祸新节点。 */
export const CONNECTION_BIRTH_SWITCH_MARGIN_MS = 5_000
/** 单分组切叶历史保留条数上限：按切叶去重后单日通常仅数条，64 条足以覆盖数天高频波动且内存有界。 */
export const MAX_ROUTE_HISTORY_PER_GROUP = 64
/** 相邻核心日志文件合并为同一连续覆盖区间的最大重启空档（5 分钟，覆盖常规内核重启而非跨小时头部裁剪断层）。 */
export const CORE_COVERAGE_JOIN_GAP_MS = 5 * 60_000

/** 一段连续的 `core-*.log` 时间覆盖区间 `[fromMs, toMs]`（用于冷重建识别头部裁剪盲区）。 */
export type CoreCoverageSpan = readonly [fromMs: number, toMs: number]

export type BirthRouteLookup =
  | { readonly status: 'resolved'; readonly leaf: string }
  | { readonly status: 'ambiguous' }
  | { readonly status: 'unmatched' }

export function isWithinAttributionWindow(route: GroupLastRoute, atMs: number): boolean {
  const age = atMs - route.atMs
  return age >= 0 && age <= ATTRIBUTION_WINDOW_MS
}

export function isInPostSwitchSettleGrace(route: GroupLastRoute, atMs: number): boolean {
  return (
    route.switchedAtMs !== undefined &&
    atMs >= route.switchedAtMs &&
    atMs - route.switchedAtMs <= POST_SWITCH_SETTLE_GRACE_MS
  )
}

export function isInPinSettleGrace(pin: ActivePoolPin, atMs: number): boolean {
  return atMs >= pin.atMs && atMs - pin.atMs <= POST_SWITCH_SETTLE_GRACE_MS
}

/** 合并各 `core-*.log` 的覆盖区间：常规内核重启（≤5 分钟）拼接为连续区间，跨小时头部裁剪断层保持分离；末段延伸至 `ceilingMs` 覆盖实时活跃尾部。 */
export function mergeCoreCoverageSpans(
  rawSpans: readonly CoreCoverageSpan[],
  ceilingMs: number
): CoreCoverageSpan[] {
  const valid = rawSpans
    .filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && to >= from)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (valid.length === 0) {
    return []
  }
  const merged: [number, number][] = [[valid[0][0], valid[0][1]]]
  for (let i = 1; i < valid.length; i += 1) {
    const [from, to] = valid[i]
    const last = merged[merged.length - 1]
    if (from - last[1] <= CORE_COVERAGE_JOIN_GAP_MS) {
      last[1] = Math.max(last[1], to)
    } else {
      merged.push([from, to])
    }
  }
  const tail = merged[merged.length - 1]
  tail[1] = Math.max(tail[1], ceilingMs)
  return merged
}

/** 判断时间戳是否落在冷重建核心日志覆盖区间内（增量扫描未提供区间时始终返回 true）。 */
export function isInCoreCoverage(
  spans: readonly CoreCoverageSpan[] | undefined,
  atMs: number
): boolean {
  if (!spans || spans.length === 0) {
    return true
  }
  return spans.some(([from, to]) => atMs >= from && atMs <= to)
}

/** 冷重建遇到被头部裁剪的 `core-*.log` 时，落在裁剪盲区、跨断层建连或所在连续区间内尚无本组核心路由确认的历史断连一律保守丢弃。 */
export function isUncoveredColdDisconnect(
  lastRoute: Readonly<Record<string, GroupLastRoute>>,
  routeHistory: Readonly<Record<string, readonly RouteHistoryEntry[]>>,
  atMs: number,
  group: string | undefined,
  bornAtMs: number | undefined,
  coreCoverageSpans: readonly CoreCoverageSpan[] | undefined
): boolean {
  if (!coreCoverageSpans || coreCoverageSpans.length === 0) {
    return false
  }
  const startMs = bornAtMs ?? atMs
  const span = coreCoverageSpans.find(([from, to]) => startMs >= from && atMs <= to)
  if (!span) {
    return true
  }
  if (!group) {
    return false
  }
  const groupRoute = lastRoute[group] ?? lastRoute[SINGLE_CURSOR_DEDICATED_GROUP_NAME]
  if (!groupRoute || groupRoute.atMs < span[0]) {
    return true
  }
  const entries = bornAtMs !== undefined ? routeHistory[group] : undefined
  if (entries && entries.length >= 2 && bornAtMs !== undefined) {
    let idx = entries.length - 1
    while (idx > 0 && entries[idx][0] > bornAtMs) {
      idx -= 1
    }
    if (entries[idx][0] < span[0] && idx < entries.length - 1) {
      return true
    }
  }
  return false
}

/** 仅当分组出口节点实际变化时追加切叶历史；保持单调并按上限裁剪。 */
export function recordRouteHistoryTransition(
  routeHistory: Record<string, RouteHistoryEntry[]>,
  group: string,
  leaf: string,
  atMs: number
): void {
  const entries = (routeHistory[group] ??= [])
  const last = entries[entries.length - 1]
  if (last) {
    if (last[1] === leaf || atMs < last[0]) {
      return
    }
  }
  entries.push([atMs, leaf])
  if (entries.length > MAX_ROUTE_HISTORY_PER_GROUP) {
    entries.splice(0, entries.length - MAX_ROUTE_HISTORY_PER_GROUP)
  }
}

/** 判断 `candidateLeaf` 是否为 `group` 切入当前 `activeLeaf` 之前的紧邻前任节点（用于识别切叶后 5 秒内完成拨号的旧节点在途路由）。 */
export function isImmediatePreviousRouteLeaf(
  routeHistory: Readonly<Record<string, readonly RouteHistoryEntry[]>>,
  group: string,
  activeLeaf: string,
  candidateLeaf: string
): boolean {
  const entries = routeHistory[group]
  if (!entries || entries.length < 2) {
    return false
  }
  return (
    entries[entries.length - 1][1] === activeLeaf &&
    entries[entries.length - 2][1] === candidateLeaf
  )
}

/** 按连接出生时刻查询本组当时的真实建连节点；切叶后 5 秒握手重叠区或早于多段切叶史的连接判 `ambiguous`（不误伤新节点）。 */
export function resolveRouteAtBirth(
  routeHistory: Readonly<Record<string, readonly RouteHistoryEntry[]>>,
  group: string,
  bornAtMs: number
): BirthRouteLookup {
  const entries = routeHistory[group]
  if (!entries || entries.length === 0) {
    return { status: 'unmatched' }
  }
  if (bornAtMs < entries[0][0]) {
    return entries.length >= 2 ? { status: 'ambiguous' } : { status: 'unmatched' }
  }
  let idx = entries.length - 1
  while (idx > 0 && entries[idx][0] > bornAtMs) {
    idx -= 1
  }
  if (idx > 0 && bornAtMs - entries[idx][0] < CONNECTION_BIRTH_SWITCH_MARGIN_MS) {
    return { status: 'ambiguous' }
  }
  return { status: 'resolved', leaf: entries[idx][1] }
}

/** 读取本组最近一次真正切到当前在位节点的时刻（仅在存在前任节点切入时返回 >0，供实时断流守卫跨重启承接切叶基线）。 */
export function getGroupLastSwitchAtMs(
  routeHistory: Readonly<Record<string, readonly RouteHistoryEntry[]>>,
  group: string,
  activeOriginalName: string
): number {
  const entries = routeHistory[group]
  if (!entries || entries.length < 2 || !activeOriginalName) {
    return 0
  }
  const latest = entries[entries.length - 1]
  return latest[1] === activeOriginalName ? latest[0] : 0
}

/** 裁剪超出保留窗的切叶历史，但始终保留最晚一条早于保留窗的基线锚点，防止误把后续切叶当成首条无前任记录。 */
export function pruneRouteHistory(
  routeHistory: Record<string, RouteHistoryEntry[]>,
  nowMs: number,
  retentionMs: number,
  futureToleranceMs: number
): void {
  const floorMs = nowMs - retentionMs
  const ceilingMs = nowMs + futureToleranceMs
  for (const [group, entries] of Object.entries(routeHistory)) {
    const valid = entries.filter(([atMs]) => atMs <= ceilingMs)
    if (valid.length === 0) {
      delete routeHistory[group]
      continue
    }
    let anchor: RouteHistoryEntry | undefined
    const recent: RouteHistoryEntry[] = []
    for (const entry of valid) {
      if (entry[0] <= floorMs) {
        anchor = entry
      } else {
        recent.push(entry)
      }
    }
    const kept = anchor ? [anchor, ...recent] : recent
    if (kept.length > MAX_ROUTE_HISTORY_PER_GROUP) {
      kept.splice(0, kept.length - MAX_ROUTE_HISTORY_PER_GROUP)
    }
    routeHistory[group] = kept
  }
}

/**
 * 归属客户端真实传输断连到对应的出口节点：
 * - 若显式携带分组与合法 `bornAtMs` 且存在 `routeHistory`，优先按建连时刻回溯真实出口（切叶后 5 秒重叠区静默丢弃）；
 * - 否则按断连时刻归属本组（120 秒内优先 `lastRoute[group]`，超 120 秒长流回退本组 `activePoolPins[group]`，均空回退旧单组 `🎯 Cursor 专用`），
 *   并在切叶或新钉后 60 秒站稳期内静默丢弃防冤枉新接盘节点。
 */
export function resolveClientDisconnectLeaf(
  lastRoute: Readonly<Record<string, GroupLastRoute>>,
  activePoolPins: Readonly<Record<string, ActivePoolPin>>,
  atMs: number,
  group?: string,
  bornAtMs?: number,
  routeHistory?: Readonly<Record<string, readonly RouteHistoryEntry[]>>
): string | undefined {
  if (group) {
    if (
      bornAtMs !== undefined &&
      Number.isFinite(bornAtMs) &&
      bornAtMs <= atMs &&
      routeHistory !== undefined
    ) {
      const birth = resolveRouteAtBirth(routeHistory, group, bornAtMs)
      if (birth.status === 'resolved') {
        return birth.leaf
      }
      if (birth.status === 'ambiguous') {
        return undefined
      }
    }
    const exact = lastRoute[group]
    if (exact) {
      if (isInPostSwitchSettleGrace(exact, atMs)) {
        return undefined
      }
      if (isWithinAttributionWindow(exact, atMs)) {
        return exact.leaf
      }
    }
    const pinned = activePoolPins[group]
    if (pinned && atMs >= pinned.atMs) {
      return isInPinSettleGrace(pinned, atMs) ? undefined : pinned.node
    }
    if (!exact && !pinned) {
      const legacy = lastRoute[SINGLE_CURSOR_DEDICATED_GROUP_NAME]
      if (
        legacy &&
        isWithinAttributionWindow(legacy, atMs) &&
        !isInPostSwitchSettleGrace(legacy, atMs)
      ) {
        return legacy.leaf
      }
    }
    return undefined
  }

  let chosen: GroupLastRoute | undefined
  for (const dedicatedName of CURSOR_DEDICATED_GROUP_NAMES) {
    const candidate = lastRoute[dedicatedName]
    if (
      candidate &&
      isWithinAttributionWindow(candidate, atMs) &&
      (!chosen || candidate.atMs > chosen.atMs)
    ) {
      chosen = candidate
    }
  }
  if (!chosen) {
    for (const route of Object.values(lastRoute)) {
      if (isWithinAttributionWindow(route, atMs) && (!chosen || route.atMs > chosen.atMs)) {
        chosen = route
      }
    }
  }
  if (!chosen || isInPostSwitchSettleGrace(chosen, atMs)) {
    return undefined
  }
  return chosen.leaf
}

export function updateGroupLastRoute(
  lastRoute: Record<string, GroupLastRoute>,
  group: string,
  leaf: string,
  atMs: number,
  explicitSwitch = false
): void {
  const previous = lastRoute[group]
  let switchedAtMs: number | undefined
  if (previous && previous.leaf !== leaf) {
    switchedAtMs = atMs
  } else if (
    previous?.switchedAtMs !== undefined &&
    atMs >= previous.switchedAtMs &&
    atMs - previous.switchedAtMs <= POST_SWITCH_SETTLE_GRACE_MS
  ) {
    switchedAtMs = previous.switchedAtMs
  } else if (!previous && explicitSwitch) {
    switchedAtMs = atMs
  }
  lastRoute[group] = {
    leaf,
    atMs,
    ...(switchedAtMs !== undefined ? { switchedAtMs } : {})
  }
}

export function pruneExpiredRouteGrace(
  lastRoute: Record<string, GroupLastRoute>,
  nowMs: number
): void {
  for (const [group, route] of Object.entries(lastRoute)) {
    if (
      route.switchedAtMs !== undefined &&
      nowMs - route.switchedAtMs > POST_SWITCH_SETTLE_GRACE_MS
    ) {
      lastRoute[group] = { leaf: route.leaf, atMs: route.atMs }
    }
  }
}
