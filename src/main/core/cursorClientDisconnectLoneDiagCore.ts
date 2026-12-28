// [INPUT] cursorProxyGroup::CursorDedicatedGroupName (POS: Sparkle 分组命名类型)
// [OUTPUT] DISCONNECT_CROSS_GROUP_WINDOW_MS · DISCONNECT_LONE_DIAG_COOLDOWN_MS · DISCONNECT_MAX_AGE_MS · DISCONNECT_FUTURE_TOLERANCE_MS · ClientDisconnectSignal · ClientDisconnectCorroborationKind · ClientDisconnectCorroboration · ClientDisconnectWaveVerdict · LoneDisconnectDiagRequest · LoneDisconnectDiagTracker · signalKey · pruneTimedList · createLoneDisconnectDiagTracker
// [POS] Cursor 稳定池实时业务断流守卫的公共契约类型与孤立单次断流诊断限频追踪器（零 IO、零时钟、全内存）：
//       与 `cursorClientDisconnectGuardCore` 协作，将满 15s 跨组静默期且未升级波次的真正孤立单次断流按每组 60s 冷却输出 1-shot 诊断请求，
//       让主波次状态机与孤立诊断各自职责单一、清晰精简。

import type { CursorDedicatedGroupName } from './cursorProxyGroup'

/** 跨组共享抖动防抖窗（15 秒）：8 天真实日志回放证实 5s 漏放 6–12s 错峰齐断，15s 精确拦截全部跨节点波动且无损命中单节点黑洞。 */
export const DISCONNECT_CROSS_GROUP_WINDOW_MS = 15_000

/** 孤立单次断流触发 1 次轻量诊断探活的每组冷却窗（60 秒），确保零探针风暴。 */
export const DISCONNECT_LONE_DIAG_COOLDOWN_MS = 60_000

/** 超过此陈旧度的事件视为启动回放或积压日志，只入账绝不触发实时切换或诊断。 */
export const DISCONNECT_MAX_AGE_MS = 90_000

/** 允许客户端日志时钟略超前本机时钟的容忍度（30 秒）。 */
export const DISCONNECT_FUTURE_TOLERANCE_MS = 30_000

export type ClientDisconnectCorroborationKind = 'mihomo-dial' | 'h2-collapse' | 'molten-peer'

export interface ClientDisconnectSignal {
  readonly group: CursorDedicatedGroupName
  readonly node: string
  readonly atMs: number
  /** 业务请求唯一标识；缺失时按组 + 分钟秒桶兜底去重。 */
  readonly requestId?: string
  /** 日志源标签（仅用于缺失 `requestId` 时区分兜底键）。 */
  readonly source?: string
}

export interface ClientDisconnectCorroboration {
  readonly group: CursorDedicatedGroupName
  readonly node: string
  readonly atMs: number
  readonly kind: ClientDisconnectCorroborationKind
}

export interface ClientDisconnectWaveVerdict {
  readonly group: CursorDedicatedGroupName
  readonly node: string
  readonly count: number
  readonly atMs: number
  readonly corroboratedBy?: ClientDisconnectCorroborationKind
}

export interface LoneDisconnectDiagRequest {
  readonly group: CursorDedicatedGroupName
  readonly node: string
  readonly atMs: number
}

interface PendingLoneDiag {
  readonly node: string
  readonly atMs: number
}

export interface LoneDisconnectDiagTracker {
  readonly schedule: (
    group: CursorDedicatedGroupName,
    node: string,
    atMs: number,
    nowMs: number
  ) => void
  readonly cancel: (group: CursorDedicatedGroupName) => void
  readonly cancelImpacted: (
    isCrossGroupImpacted: (group: CursorDedicatedGroupName, node: string, atMs: number) => boolean
  ) => void
  readonly prune: (nowMs: number) => void
  readonly listPending: () => readonly LoneDisconnectDiagRequest[]
  readonly drainReady: (
    nowMs: number,
    shouldSkip: (group: CursorDedicatedGroupName, node: string, atMs: number) => boolean
  ) => LoneDisconnectDiagRequest[]
  readonly nextReadyAtMs: (
    nowMs: number,
    shouldSkip: (group: CursorDedicatedGroupName) => boolean
  ) => number | undefined
  readonly reset: () => void
}

export function signalKey(signal: ClientDisconnectSignal): string {
  if (signal.requestId) {
    return signal.requestId
  }
  return `anon:${signal.group}:${signal.source ?? 'log'}:${Math.floor(signal.atMs / 1000)}`
}

export function pruneTimedList<T extends { readonly atMs: number }>(
  list: T[],
  minAtMs: number,
  maxAtMs: number
): void {
  let kept = 0
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    if (item.atMs >= minAtMs && item.atMs <= maxAtMs) {
      list[kept] = item
      kept += 1
    }
  }
  list.length = kept
}

export function createLoneDisconnectDiagTracker(): LoneDisconnectDiagTracker {
  const pendingByGroup = new Map<CursorDedicatedGroupName, PendingLoneDiag>()
  const cooldownUntilByGroup = new Map<CursorDedicatedGroupName, number>()

  const isCoolingDown = (group: CursorDedicatedGroupName, nowMs: number): boolean => {
    const until = cooldownUntilByGroup.get(group)
    if (until === undefined) {
      return false
    }
    if (until <= nowMs || until - nowMs > DISCONNECT_LONE_DIAG_COOLDOWN_MS) {
      cooldownUntilByGroup.delete(group)
      return false
    }
    return true
  }

  return {
    schedule(group, node, atMs, nowMs): void {
      if (!isCoolingDown(group, nowMs)) {
        pendingByGroup.set(group, { node, atMs })
      }
    },
    cancel(group): void {
      pendingByGroup.delete(group)
    },
    cancelImpacted(isCrossGroupImpacted): void {
      for (const [group, lone] of pendingByGroup) {
        if (isCrossGroupImpacted(group, lone.node, lone.atMs)) {
          pendingByGroup.delete(group)
        }
      }
    },
    prune(nowMs): void {
      const futureCutoff = nowMs + DISCONNECT_FUTURE_TOLERANCE_MS
      for (const [group, lone] of pendingByGroup) {
        if (lone.atMs > futureCutoff || nowMs - lone.atMs > DISCONNECT_MAX_AGE_MS) {
          pendingByGroup.delete(group)
        }
      }
    },
    listPending(): readonly LoneDisconnectDiagRequest[] {
      const list: LoneDisconnectDiagRequest[] = []
      for (const [group, lone] of pendingByGroup) {
        list.push({ group, node: lone.node, atMs: lone.atMs })
      }
      return list
    },
    drainReady(nowMs, shouldSkip): LoneDisconnectDiagRequest[] {
      const ready: LoneDisconnectDiagRequest[] = []
      for (const [group, lone] of pendingByGroup) {
        if (isCoolingDown(group, nowMs) || shouldSkip(group, lone.node, lone.atMs)) {
          pendingByGroup.delete(group)
          continue
        }
        if (nowMs - lone.atMs < DISCONNECT_CROSS_GROUP_WINDOW_MS) {
          continue
        }
        pendingByGroup.delete(group)
        cooldownUntilByGroup.set(group, nowMs + DISCONNECT_LONE_DIAG_COOLDOWN_MS)
        ready.push({ group, node: lone.node, atMs: lone.atMs })
      }
      return ready
    },
    nextReadyAtMs(nowMs, shouldSkip): number | undefined {
      let minReadyAtMs: number | undefined
      for (const [group, lone] of pendingByGroup) {
        if (isCoolingDown(group, nowMs) || shouldSkip(group)) {
          continue
        }
        const readyAtMs = lone.atMs + DISCONNECT_CROSS_GROUP_WINDOW_MS
        if (minReadyAtMs === undefined || readyAtMs < minReadyAtMs) {
          minReadyAtMs = readyAtMs
        }
      }
      return minReadyAtMs
    },
    reset(): void {
      pendingByGroup.clear()
      cooldownUntilByGroup.clear()
    }
  }
}
