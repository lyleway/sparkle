// [INPUT] cursorNodeEvidenceSchema::ActivePoolPin/GroupLastRoute (POS: 节点稳定度台账的数据结构与反序列化校验) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/SINGLE_CURSOR_DEDICATED_GROUP_NAME (POS: Sparkle 分组命名唯一出处)
// [OUTPUT] ATTRIBUTION_WINDOW_MS · POST_SWITCH_SETTLE_GRACE_MS · isWithinAttributionWindow · isInPostSwitchSettleGrace · isInPinSettleGrace · resolveClientDisconnectLeaf · updateGroupLastRoute · pruneExpiredRouteGrace
// [POS] 节点稳定度台账的分组路由追踪与客户端断连归属纯逻辑：维护每组最近路由与切叶 60 秒站稳期，
//       确保客户端传输断连严格限定在本组归属，并在切叶或新钉后 60 秒站稳期内静默丢弃防冤枉新接盘节点。

import type { ActivePoolPin, GroupLastRoute } from './cursorNodeEvidenceSchema'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  SINGLE_CURSOR_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'

export const ATTRIBUTION_WINDOW_MS = 120_000
/** 切换出口后 60 秒站稳期（与 `CURSOR_HEALTH_SETTLE_MS` 对齐）：此窗口内到达的客户端断连既不冤枉接盘新节点，也不盲猜甩锅旧节点。 */
export const POST_SWITCH_SETTLE_GRACE_MS = 60_000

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

/**
 * 归属客户端真实传输断连到对应的出口节点：
 * - 显式携带客户端所属组 `group` 时严格限定在本组（120 秒内优先 `lastRoute[group]`，超 120 秒长流或无路由时回退本组在位钉住节点 `activePoolPins[group]`，仅当本组尚无任何记录时回退旧单组 `🎯 Cursor 专用`），绝不跨组冤枉兄弟 Cursor 组或 `🤖 OpenAI`；
 * - 未带组名时优先任意 120 秒内活跃的 Cursor 专用组，均不活跃时回退其余分组中最新活跃出口；
 * - 命中分组的 `lastRoute` 切叶或 `activePoolPins` 新钉正处于 60 秒站稳期时一律静默丢弃，防旧流滞后超时冤枉新接盘节点。
 */
export function resolveClientDisconnectLeaf(
  lastRoute: Readonly<Record<string, GroupLastRoute>>,
  activePoolPins: Readonly<Record<string, ActivePoolPin>>,
  atMs: number,
  group?: string
): string | undefined {
  if (group) {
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
