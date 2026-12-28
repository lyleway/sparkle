// [INPUT] cursorClientDisconnectLoneDiagCore (POS: 公共断流守卫契约类型与孤立断流诊断限频追踪器) ·
//         cursorProxyGroup::CursorDedicatedGroupName (POS: Sparkle 分组命名类型)
// [OUTPUT] DISCONNECT_WAVE_WINDOW_MS · DISCONNECT_CROSS_GROUP_WINDOW_MS · DISCONNECT_CORROBORATION_WINDOW_MS · DISCONNECT_LONE_DIAG_COOLDOWN_MS · DISCONNECT_WAVE_MIN_REQUESTS · DISCONNECT_MAX_AGE_MS · DISCONNECT_FUTURE_TOLERANCE_MS · DISCONNECT_COOLDOWN_MS · DISCONNECT_RETRY_BACKOFF_MS · DISCONNECT_MAX_RETRY_ATTEMPTS · DISCONNECT_DEDUP_RETENTION_MS · ClientDisconnectSignal · ClientDisconnectCorroborationKind · ClientDisconnectCorroboration · ClientDisconnectWaveVerdict · LoneDisconnectDiagRequest · CursorClientDisconnectGuard · createCursorClientDisconnectGuard
// [POS] Cursor 稳定池实时真实业务断流（PING timed out / socket_reset / molten timeout）波次守卫纯逻辑（零 IO、零时钟、全内存）：
//       1) 按 `requestId` 严格去重（防 daemon.log 与 molten.log 同流双记）、丢弃 >90s 历史回放行；
//       2) 在 30s 同节点窗口内累计 ≥ 2 条独立断流，或 1 条真实断流在 ±15s 内获得同节点隧道黑洞佐证（`mihomo-dial` / `h2-collapse` / `molten-peer`），
//          均静默等待 15s 跨组防抖（任一他组在 ±15s 内报断连或佐证则整波免切）；
//       3) 委托 `cursorClientDisconnectLoneDiagCore` 限频输出满 15s 仍无跨组波动的孤立单次断流诊断请求。

import {
  createLoneDisconnectDiagTracker,
  DISCONNECT_CROSS_GROUP_WINDOW_MS,
  DISCONNECT_FUTURE_TOLERANCE_MS,
  DISCONNECT_LONE_DIAG_COOLDOWN_MS,
  DISCONNECT_MAX_AGE_MS,
  pruneTimedList,
  signalKey,
  type ClientDisconnectCorroboration,
  type ClientDisconnectCorroborationKind,
  type ClientDisconnectSignal,
  type ClientDisconnectWaveVerdict,
  type LoneDisconnectDiagRequest
} from './cursorClientDisconnectLoneDiagCore'
import type { CursorDedicatedGroupName } from './cursorProxyGroup'

export {
  DISCONNECT_CROSS_GROUP_WINDOW_MS,
  DISCONNECT_FUTURE_TOLERANCE_MS,
  DISCONNECT_LONE_DIAG_COOLDOWN_MS,
  DISCONNECT_MAX_AGE_MS,
  type ClientDisconnectCorroboration,
  type ClientDisconnectCorroborationKind,
  type ClientDisconnectSignal,
  type ClientDisconnectWaveVerdict,
  type LoneDisconnectDiagRequest
}

/** 同一节点上累计多条独立断流的滑动窗（30 秒）。 */
export const DISCONNECT_WAVE_WINDOW_MS = 30_000

/** 单轮业务断流与同节点隧道黑洞佐证（拨号失败 / 多 H2 会话塌方 / Molten 引擎后台断流）的双向配对窗口（±15 秒）。 */
export const DISCONNECT_CORROBORATION_WINDOW_MS = 15_000

/** 无额外隧道佐证时触发单节点切换所需的物理独立请求断流下限（避免单条偶发流重置误切）。 */
export const DISCONNECT_WAVE_MIN_REQUESTS = 2

/** 同组切换成功后的冷却窗（60 秒，对齐站稳期）。 */
export const DISCONNECT_COOLDOWN_MS = 60_000

/** 切换回调返回未生效（互斥占用/暗唤醒/瞬时不可用）时的短退避（10 秒），避免误吞 60s 冷却或狂刷控制器。 */
export const DISCONNECT_RETRY_BACKOFF_MS = 10_000

/** 同一待决波次在切换持续失败时的最大重试次数，防止全池断网时反复空转。 */
export const DISCONNECT_MAX_RETRY_ATTEMPTS = 3

/** 请求 ID 去重与跨组关联事件保留窗（5 分钟）。 */
export const DISCONNECT_DEDUP_RETENTION_MS = 5 * 60_000

interface RecentSignal {
  readonly group: CursorDedicatedGroupName
  readonly node: string
  readonly atMs: number
}

interface CorroborationRecord extends RecentSignal {
  readonly kind: ClientDisconnectCorroborationKind
}

interface PendingWave {
  readonly node: string
  count: number
  firstAtMs: number
  firstQualifyAtMs: number
  latestAtMs: number
  attempts: number
  corroboratedBy?: ClientDisconnectCorroborationKind
}

export interface CursorClientDisconnectGuard {
  readonly ingest: (signal: ClientDisconnectSignal, nowMs: number) => void
  /** 喂入同节点实时隧道黑洞佐证（单独自绝不触发切换，仅在 ±15s 存在真实断连且无跨组波动时升级待决波次）。 */
  readonly ingestCorroboration: (signal: ClientDisconnectCorroboration, nowMs: number) => void
  readonly flush: (nowMs: number) => ClientDisconnectWaveVerdict[]
  /** 列出仍在等待 15s 跨组静默期的挂起孤立单次断流（供运行时对延迟落盘的 `h2-close-diag` 复核多会话塌方）。 */
  readonly listPendingLoneDiags: () => readonly LoneDisconnectDiagRequest[]
  /** 弹出已满 15s 跨组静默期且未升级波次的孤立单次断流诊断请求（每组 60s 限频）。 */
  readonly drainReadyLoneDiags: (nowMs: number) => LoneDisconnectDiagRequest[]
  /** 回调异步执行完成后回填结果：成功才锁 60s 冷却并清波次；未生效则短退避重试（有上限）。 */
  readonly completeWave: (
    verdict: ClientDisconnectWaveVerdict,
    switched: boolean,
    nowMs: number
  ) => void
  /** 返回距下一个待决波次或孤立诊断到期所需的毫秒数（无待决项返回 undefined），供运行时精准单次唤醒。 */
  readonly nextFlushDelayMs: (nowMs: number) => number | undefined
  readonly clearGroup: (group: CursorDedicatedGroupName) => void
  readonly reset: () => void
}

export function createCursorClientDisconnectGuard(): CursorClientDisconnectGuard {
  const seenKeys = new Map<string, number>()
  const recentAll: RecentSignal[] = []
  const recentCorroborations: CorroborationRecord[] = []
  const burstsByGroup = new Map<CursorDedicatedGroupName, RecentSignal[]>()
  const pendingByGroup = new Map<CursorDedicatedGroupName, PendingWave>()
  const cooldownUntilByGroup = new Map<CursorDedicatedGroupName, number>()
  const inFlightTokenByGroup = new Map<CursorDedicatedGroupName, number>()
  const verdictTokens = new WeakMap<ClientDisconnectWaveVerdict, number>()
  const loneDiags = createLoneDisconnectDiagTracker()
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
    pruneTimedList(recentAll, allCutoff, futureCutoff)
    pruneTimedList(recentCorroborations, allCutoff, futureCutoff)
    for (const [group, pending] of pendingByGroup) {
      if (pending.latestAtMs > futureCutoff || pending.firstQualifyAtMs > futureCutoff) {
        pendingByGroup.delete(group)
      }
    }
    loneDiags.prune(nowMs)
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
    endMs: number,
    includeCorroborations: boolean
  ): boolean => {
    const lo = startMs - DISCONNECT_CROSS_GROUP_WINDOW_MS
    const hi = endMs + DISCONNECT_CROSS_GROUP_WINDOW_MS
    const matchesOther = (other: RecentSignal): boolean =>
      (other.group !== group || other.node !== node) && other.atMs >= lo && other.atMs <= hi
    return (
      recentAll.some(matchesOther) ||
      (includeCorroborations && recentCorroborations.some(matchesOther))
    )
  }

  const findMatchingCorroboration = (
    group: CursorDedicatedGroupName,
    node: string,
    atMs: number
  ): CorroborationRecord | undefined => {
    const lo = atMs - DISCONNECT_CORROBORATION_WINDOW_MS
    const hi = atMs + DISCONNECT_CORROBORATION_WINDOW_MS
    for (let i = recentCorroborations.length - 1; i >= 0; i -= 1) {
      const item = recentCorroborations[i]
      if (item.group === group && item.node === node && item.atMs >= lo && item.atMs <= hi) {
        return item
      }
    }
    return undefined
  }

  const cancelCrossGroupImpacted = (): void => {
    for (const [pendingGroup, pending] of pendingByGroup) {
      if (
        hasCrossGroupPeer(
          pendingGroup,
          pending.node,
          pending.firstAtMs,
          pending.latestAtMs,
          pending.corroboratedBy !== undefined && pending.count < DISCONNECT_WAVE_MIN_REQUESTS
        )
      ) {
        pendingByGroup.delete(pendingGroup)
      }
    }
    loneDiags.cancelImpacted((g, n, t) => hasCrossGroupPeer(g, n, t, t, true))
  }

  const promoteWave = (
    group: CursorDedicatedGroupName,
    node: string,
    groupList: readonly RecentSignal[],
    qualifyAtMs: number,
    nowMs: number,
    corroboratedBy?: ClientDisconnectCorroborationKind
  ): void => {
    if (isCoolingDown(group, nowMs)) {
      return
    }
    const firstAtMs = groupList[0].atMs
    const latestAtMs = groupList[groupList.length - 1].atMs
    const isSingleCorroborated =
      corroboratedBy !== undefined && groupList.length < DISCONNECT_WAVE_MIN_REQUESTS
    if (hasCrossGroupPeer(group, node, firstAtMs, latestAtMs, isSingleCorroborated)) {
      pendingByGroup.delete(group)
      return
    }
    loneDiags.cancel(group)
    const existing = pendingByGroup.get(group)
    if (existing && existing.node === node) {
      existing.count = Math.max(existing.count, groupList.length)
      existing.firstAtMs = Math.min(existing.firstAtMs, firstAtMs)
      existing.latestAtMs = Math.max(existing.latestAtMs, latestAtMs)
      if (corroboratedBy && !existing.corroboratedBy) {
        existing.corroboratedBy = corroboratedBy
      }
      return
    }
    pendingByGroup.set(group, {
      node,
      count: groupList.length,
      firstAtMs,
      firstQualifyAtMs: qualifyAtMs,
      latestAtMs,
      attempts: 0,
      ...(corroboratedBy ? { corroboratedBy } : {})
    })
  }

  const clearGroup = (group: CursorDedicatedGroupName): void => {
    burstsByGroup.delete(group)
    pendingByGroup.delete(group)
    loneDiags.cancel(group)
    inFlightTokenByGroup.delete(group)
  }

  const reset = (): void => {
    seenKeys.clear()
    recentAll.length = 0
    recentCorroborations.length = 0
    burstsByGroup.clear()
    pendingByGroup.clear()
    loneDiags.reset()
    cooldownUntilByGroup.clear()
    inFlightTokenByGroup.clear()
  }

  const ingestCorroboration = (signal: ClientDisconnectCorroboration, nowMs: number): void => {
    if (
      !signal.node ||
      nowMs - signal.atMs > DISCONNECT_MAX_AGE_MS ||
      signal.atMs - nowMs > DISCONNECT_FUTURE_TOLERANCE_MS
    ) {
      return
    }
    prune(nowMs)
    const dup = recentCorroborations.some(
      (item) =>
        item.group === signal.group &&
        item.node === signal.node &&
        item.kind === signal.kind &&
        Math.abs(item.atMs - signal.atMs) < 1_000
    )
    if (!dup) {
      recentCorroborations.push({ ...signal })
      recentCorroborations.sort((a, b) => a.atMs - b.atMs)
    }
    cancelCrossGroupImpacted()
    const groupList = (burstsByGroup.get(signal.group) ?? []).filter(
      (item) =>
        item.node === signal.node &&
        Math.abs(signal.atMs - item.atMs) <= DISCONNECT_CORROBORATION_WINDOW_MS
    )
    if (groupList.length === 0) {
      return
    }
    promoteWave(
      signal.group,
      signal.node,
      groupList,
      Math.max(groupList[groupList.length - 1].atMs, signal.atMs),
      nowMs,
      signal.kind
    )
  }

  const ingest = (signal: ClientDisconnectSignal, nowMs: number): void => {
    if (
      !signal.node ||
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
    cancelCrossGroupImpacted()

    const groupList = (burstsByGroup.get(signal.group) ?? []).filter(
      (item) =>
        item.node === signal.node &&
        Math.abs(signal.atMs - item.atMs) <= DISCONNECT_WAVE_WINDOW_MS
    )
    groupList.push(entry)
    groupList.sort((a, b) => a.atMs - b.atMs)
    burstsByGroup.set(signal.group, groupList)

    if (groupList.length >= DISCONNECT_WAVE_MIN_REQUESTS) {
      promoteWave(signal.group, signal.node, groupList, signal.atMs, nowMs)
      return
    }
    const corr = findMatchingCorroboration(signal.group, signal.node, signal.atMs)
    if (corr) {
      promoteWave(
        signal.group,
        signal.node,
        groupList,
        Math.max(signal.atMs, corr.atMs),
        nowMs,
        corr.kind
      )
      return
    }
    if (
      !pendingByGroup.has(signal.group) &&
      !isCoolingDown(signal.group, nowMs) &&
      !hasCrossGroupPeer(signal.group, signal.node, signal.atMs, signal.atMs, true)
    ) {
      loneDiags.schedule(signal.group, signal.node, signal.atMs, nowMs)
    }
  }

  const flush = (nowMs: number): ClientDisconnectWaveVerdict[] => {
    prune(nowMs)
    const verdicts: ClientDisconnectWaveVerdict[] = []
    for (const [group, pending] of pendingByGroup) {
      const isSingleCorroborated =
        pending.corroboratedBy !== undefined && pending.count < DISCONNECT_WAVE_MIN_REQUESTS
      if (
        hasCrossGroupPeer(
          group,
          pending.node,
          pending.firstAtMs,
          pending.latestAtMs,
          isSingleCorroborated
        )
      ) {
        pendingByGroup.delete(group)
        continue
      }
      if (
        inFlightTokenByGroup.has(group) ||
        nowMs - pending.firstQualifyAtMs < DISCONNECT_CROSS_GROUP_WINDOW_MS
      ) {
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
        atMs: pending.latestAtMs,
        ...(pending.corroboratedBy ? { corroboratedBy: pending.corroboratedBy } : {})
      }
      verdictTokens.set(verdict, token)
      verdicts.push(verdict)
    }
    return verdicts
  }

  const drainReadyLoneDiags = (nowMs: number): LoneDisconnectDiagRequest[] => {
    prune(nowMs)
    return loneDiags.drainReady(
      nowMs,
      (group, node, atMs) =>
        pendingByGroup.has(group) ||
        inFlightTokenByGroup.has(group) ||
        isCoolingDown(group, nowMs) ||
        hasCrossGroupPeer(group, node, atMs, atMs, true)
    )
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
      loneDiags.cancel(verdict.group)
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
    const loneReady = loneDiags.nextReadyAtMs(
      nowMs,
      (group) =>
        pendingByGroup.has(group) ||
        inFlightTokenByGroup.has(group) ||
        isCoolingDown(group, nowMs)
    )
    if (loneReady !== undefined && (minReadyAtMs === undefined || loneReady < minReadyAtMs)) {
      minReadyAtMs = loneReady
    }
    return minReadyAtMs === undefined ? undefined : Math.max(0, minReadyAtMs - nowMs)
  }

  return {
    ingest,
    ingestCorroboration,
    flush,
    listPendingLoneDiags: loneDiags.listPending,
    drainReadyLoneDiags,
    completeWave,
    nextFlushDelayMs,
    clearGroup,
    reset
  }
}
