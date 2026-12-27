// [INPUT] cursorProxyGroup::CursorDedicatedGroupName (POS: Sparkle 分组命名类型)
// [OUTPUT] DISCONNECT_WAVE_WINDOW_MS · DISCONNECT_CROSS_GROUP_WINDOW_MS · DISCONNECT_WAVE_MIN_REQUESTS · DISCONNECT_MAX_AGE_MS · DISCONNECT_FUTURE_TOLERANCE_MS · DISCONNECT_COOLDOWN_MS · DISCONNECT_RETRY_BACKOFF_MS · DISCONNECT_MAX_RETRY_ATTEMPTS · DISCONNECT_DEDUP_RETENTION_MS · ClientDisconnectSignal · ClientDisconnectWaveVerdict · CursorClientDisconnectGuard · createCursorClientDisconnectGuard
// [POS] Cursor 稳定池实时真实业务断流（PING timed out / socket_reset / molten timeout）波次守卫纯逻辑（零 IO、零时钟、全内存）：
//       按 `requestId` 严格去重（防 daemon.log 与 molten.log 同流双记）、丢弃 >90s 历史回放行、
//       在 30s 同节点窗口内累计 ≥ 2 条物理独立请求断流后静默等待 15s 跨组防抖（任一他组在 ±15s 内同样报断连则整波免切），
//       专门捕捉 mihomo 拨号零报错但 Hysteria2/QUIC 已建隧道静默黑洞导致的批量实损断流。

import type { CursorDedicatedGroupName } from './cursorProxyGroup'

/** 同一节点上累计多条独立断流的滑动窗（30 秒）。 */
export const DISCONNECT_WAVE_WINDOW_MS = 30_000

/** 跨组共享抖动防抖窗（15 秒）：8 天真实日志回放证实 5s 漏放 6–12s 错峰齐断，15s 精确拦截全部跨节点波动且无损命中单节点黑洞。 */
export const DISCONNECT_CROSS_GROUP_WINDOW_MS = 15_000

/** 触发单节点切换所需的物理独立请求断流下限（避免单条偶发流重置误切）。 */
export const DISCONNECT_WAVE_MIN_REQUESTS = 2

/** 超过此陈旧度的事件视为启动回放或积压日志，只入账绝不触发实时切换。 */
export const DISCONNECT_MAX_AGE_MS = 90_000

/** 允许客户端日志时钟略超前本机时钟的容忍度（30 秒）。 */
export const DISCONNECT_FUTURE_TOLERANCE_MS = 30_000

/** 同组切换成功后的冷却窗（60 秒，对齐站稳期）。 */
export const DISCONNECT_COOLDOWN_MS = 60_000

/** 切换回调返回未生效（互斥占用/暗唤醒/瞬时不可用）时的短退避（10 秒），避免误吞 60s 冷却或狂刷控制器。 */
export const DISCONNECT_RETRY_BACKOFF_MS = 10_000

/** 同一待决波次在切换持续失败时的最大重试次数，防止全池断网时反复空转。 */
export const DISCONNECT_MAX_RETRY_ATTEMPTS = 3

/** 请求 ID 去重与跨组关联事件保留窗（5 分钟）。 */
export const DISCONNECT_DEDUP_RETENTION_MS = 5 * 60_000

export interface ClientDisconnectSignal {
  readonly group: CursorDedicatedGroupName
  readonly node: string
  readonly atMs: number
  /** 业务请求唯一标识；缺失时按组 + 分钟秒桶兜底去重。 */
  readonly requestId?: string
  /** 日志源标签（仅用于缺失 `requestId` 时区分兜底键）。 */
  readonly source?: string
}

export interface ClientDisconnectWaveVerdict {
  readonly group: CursorDedicatedGroupName
  readonly node: string
  readonly count: number
  readonly atMs: number
}

interface RecentSignal {
  readonly group: CursorDedicatedGroupName
  readonly node: string
  readonly atMs: number
}

interface PendingWave {
  readonly node: string
  count: number
  firstAtMs: number
  firstQualifyAtMs: number
  latestAtMs: number
  attempts: number
}

export interface CursorClientDisconnectGuard {
  readonly ingest: (signal: ClientDisconnectSignal, nowMs: number) => void
  readonly flush: (nowMs: number) => ClientDisconnectWaveVerdict[]
  /** 回调异步执行完成后回填结果：成功才锁 60s 冷却并清波次；未生效则短退避重试（有上限）。 */
  readonly completeWave: (verdict: ClientDisconnectWaveVerdict, switched: boolean, nowMs: number) => void
  /** 返回距下一个待决波次到期所需的毫秒数（无待决波次返回 undefined），供运行时精准单次唤醒。 */
  readonly nextFlushDelayMs: (nowMs: number) => number | undefined
  readonly clearGroup: (group: CursorDedicatedGroupName) => void
  readonly reset: () => void
}

function signalKey(signal: ClientDisconnectSignal): string {
  if (signal.requestId) {
    return signal.requestId
  }
  return `anon:${signal.group}:${signal.source ?? 'log'}:${Math.floor(signal.atMs / 1000)}`
}

export function createCursorClientDisconnectGuard(): CursorClientDisconnectGuard {
  const seenKeys = new Map<string, number>()
  const recentAll: RecentSignal[] = []
  const burstsByGroup = new Map<CursorDedicatedGroupName, RecentSignal[]>()
  const pendingByGroup = new Map<CursorDedicatedGroupName, PendingWave>()
  const cooldownUntilByGroup = new Map<CursorDedicatedGroupName, number>()
  const inFlightTokenByGroup = new Map<CursorDedicatedGroupName, number>()
  const verdictTokens = new WeakMap<ClientDisconnectWaveVerdict, number>()
  let nextToken = 1

  const isCoolingDown = (group: CursorDedicatedGroupName, nowMs: number): boolean => {
    const until = cooldownUntilByGroup.get(group)
    if (until === undefined) {
      return false
    }
    if (until <= nowMs || until - nowMs > DISCONNECT_COOLDOWN_MS) {
      cooldownUntilByGroup.delete(group)
      return false
    }
    return true
  }

  const prune = (nowMs: number): void => {
    const dedupCutoff = nowMs - DISCONNECT_DEDUP_RETENTION_MS
    for (const [key, atMs] of seenKeys) {
      if (atMs < dedupCutoff || atMs - nowMs > DISCONNECT_DEDUP_RETENTION_MS) {
        seenKeys.delete(key)
      }
    }
    const allCutoff = nowMs - (DISCONNECT_WAVE_WINDOW_MS + DISCONNECT_CROSS_GROUP_WINDOW_MS)
    const futureCutoff = nowMs + DISCONNECT_FUTURE_TOLERANCE_MS
    let keptAll = 0
    for (let i = 0; i < recentAll.length; i += 1) {
      const item = recentAll[i]
      if (item.atMs >= allCutoff && item.atMs <= futureCutoff) {
        recentAll[keptAll] = item
        keptAll += 1
      }
    }
    recentAll.length = keptAll
    for (const [group, pending] of pendingByGroup) {
      if (pending.latestAtMs > futureCutoff || pending.firstQualifyAtMs > futureCutoff) {
        pendingByGroup.delete(group)
      }
    }
    const burstCutoff = nowMs - DISCONNECT_WAVE_WINDOW_MS
    for (const [group, list] of burstsByGroup) {
      const kept = list.filter((item) => item.atMs >= burstCutoff && item.atMs <= futureCutoff)
      if (kept.length > 0) {
        burstsByGroup.set(group, kept)
      } else {
        burstsByGroup.delete(group)
      }
    }
  }

  const hasCrossGroupPeer = (
    group: CursorDedicatedGroupName,
    node: string,
    startMs: number,
    endMs: number
  ): boolean =>
    recentAll.some(
      (other) =>
        (other.group !== group || other.node !== node) &&
        other.atMs >= startMs - DISCONNECT_CROSS_GROUP_WINDOW_MS &&
        other.atMs <= endMs + DISCONNECT_CROSS_GROUP_WINDOW_MS
    )

  const clearGroup = (group: CursorDedicatedGroupName): void => {
    burstsByGroup.delete(group)
    pendingByGroup.delete(group)
    inFlightTokenByGroup.delete(group)
  }

  const reset = (): void => {
    seenKeys.clear()
    recentAll.length = 0
    burstsByGroup.clear()
    pendingByGroup.clear()
    cooldownUntilByGroup.clear()
    inFlightTokenByGroup.clear()
  }

  const ingest = (signal: ClientDisconnectSignal, nowMs: number): void => {
    if (!signal.node) {
      return
    }
    if (
      nowMs - signal.atMs > DISCONNECT_MAX_AGE_MS ||
      signal.atMs - nowMs > DISCONNECT_FUTURE_TOLERANCE_MS
    ) {
      return
    }
    prune(nowMs)
    const key = signalKey(signal)
    if (seenKeys.has(key)) {
      return
    }
    seenKeys.set(key, signal.atMs)

    const entry: RecentSignal = { group: signal.group, node: signal.node, atMs: signal.atMs }
    recentAll.push(entry)
    recentAll.sort((a, b) => a.atMs - b.atMs)

    // 任意他组/他节点在 ±15s 内出现真实断连，立刻撤销已挂起的单组待决波次
    for (const [pendingGroup, pending] of pendingByGroup) {
      if (hasCrossGroupPeer(pendingGroup, pending.node, pending.firstAtMs, pending.latestAtMs)) {
        pendingByGroup.delete(pendingGroup)
      }
    }

    const groupList = (burstsByGroup.get(signal.group) ?? []).filter(
      (item) =>
        item.node === signal.node &&
        Math.abs(signal.atMs - item.atMs) <= DISCONNECT_WAVE_WINDOW_MS
    )
    groupList.push(entry)
    groupList.sort((a, b) => a.atMs - b.atMs)
    burstsByGroup.set(signal.group, groupList)

    if (groupList.length < DISCONNECT_WAVE_MIN_REQUESTS) {
      return
    }
    if (isCoolingDown(signal.group, nowMs)) {
      return
    }
    const firstAtMs = groupList[0].atMs
    const latestAtMs = groupList[groupList.length - 1].atMs
    if (hasCrossGroupPeer(signal.group, signal.node, firstAtMs, latestAtMs)) {
      pendingByGroup.delete(signal.group)
      return
    }
    const existing = pendingByGroup.get(signal.group)
    if (existing && existing.node === signal.node) {
      existing.count = Math.max(existing.count, groupList.length)
      existing.firstAtMs = Math.min(existing.firstAtMs, firstAtMs)
      existing.latestAtMs = Math.max(existing.latestAtMs, latestAtMs)
      return
    }
    pendingByGroup.set(signal.group, {
      node: signal.node,
      count: groupList.length,
      firstAtMs,
      firstQualifyAtMs: signal.atMs,
      latestAtMs,
      attempts: 0
    })
  }

  const flush = (nowMs: number): ClientDisconnectWaveVerdict[] => {
    prune(nowMs)
    const verdicts: ClientDisconnectWaveVerdict[] = []
    for (const [group, pending] of pendingByGroup) {
      if (hasCrossGroupPeer(group, pending.node, pending.firstAtMs, pending.latestAtMs)) {
        pendingByGroup.delete(group)
        continue
      }
      if (inFlightTokenByGroup.has(group)) {
        continue
      }
      if (nowMs - pending.firstQualifyAtMs < DISCONNECT_CROSS_GROUP_WINDOW_MS) {
        continue
      }
      if (isCoolingDown(group, nowMs)) {
        if (nowMs - pending.latestAtMs > DISCONNECT_MAX_AGE_MS) {
          pendingByGroup.delete(group)
        }
        continue
      }
      const token = nextToken
      nextToken += 1
      pending.attempts += 1
      inFlightTokenByGroup.set(group, token)
      const verdict: ClientDisconnectWaveVerdict = {
        group,
        node: pending.node,
        count: pending.count,
        atMs: pending.latestAtMs
      }
      verdictTokens.set(verdict, token)
      verdicts.push(verdict)
    }
    return verdicts
  }

  const completeWave = (
    verdict: ClientDisconnectWaveVerdict,
    switched: boolean,
    nowMs: number
  ): void => {
    const token = verdictTokens.get(verdict)
    if (token === undefined || inFlightTokenByGroup.get(verdict.group) !== token) {
      return
    }
    inFlightTokenByGroup.delete(verdict.group)
    if (switched) {
      pendingByGroup.delete(verdict.group)
      burstsByGroup.delete(verdict.group)
      cooldownUntilByGroup.set(verdict.group, nowMs + DISCONNECT_COOLDOWN_MS)
      return
    }
    cooldownUntilByGroup.set(verdict.group, nowMs + DISCONNECT_RETRY_BACKOFF_MS)
    const pending = pendingByGroup.get(verdict.group)
    if (
      pending &&
      (pending.attempts >= DISCONNECT_MAX_RETRY_ATTEMPTS ||
        nowMs - pending.latestAtMs > DISCONNECT_MAX_AGE_MS)
    ) {
      pendingByGroup.delete(verdict.group)
      burstsByGroup.delete(verdict.group)
    }
  }

  const nextFlushDelayMs = (nowMs: number): number | undefined => {
    let minReadyAtMs: number | undefined
    for (const [group, pending] of pendingByGroup) {
      if (inFlightTokenByGroup.has(group)) {
        continue
      }
      const cooldownUntil = isCoolingDown(group, nowMs)
        ? (cooldownUntilByGroup.get(group) ?? nowMs)
        : nowMs
      const readyAtMs = Math.max(
        pending.firstQualifyAtMs + DISCONNECT_CROSS_GROUP_WINDOW_MS,
        cooldownUntil
      )
      if (minReadyAtMs === undefined || readyAtMs < minReadyAtMs) {
        minReadyAtMs = readyAtMs
      }
    }
    return minReadyAtMs === undefined ? undefined : Math.max(0, minReadyAtMs - nowMs)
  }

  return { ingest, flush, completeWave, nextFlushDelayMs, clearGroup, reset }
}
