// [INPUT] cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池内联副本原名剥离) ·
//         proxyProbeHistoryCore::ProbeSource (POS: 节点探测历史输入类型)
// [OUTPUT] PROBE_QUALITY_WINDOW_MS · PROBE_QUALITY_MAX_TIMEOUT_COUNT · PROBE_QUALITY_MAX_TIMEOUT_RATE · PROBE_QUALITY_MIN_RATE_SAMPLES · PROBE_QUALITY_SEVERE_SPIKE_MS · ProbeQualitySummary · evaluateProbeHistoryQuality · collectProviderProbeQuality · collectPoolInlineProbeQuality · mergeProbeQualityMaps
// [POS] 节点准入前实时探活历史质量评估纯逻辑（零 IO、零时钟、仅用于准入筛选，绝不干预已在位节点）：
//       从 mihomo provider（主订阅 + sparkle-fast）及顶层池副本 `/proxies` 近 6 小时探测历史中，
//       去重统计 `(time, delay)` 真实超时次数、超时率、最新探活状态与高尾尖峰延迟，输出准入硬拦截结论 `poorForAdmission` 杜绝垃圾/抖动节点入池。

import { originalNodeNameOf } from './cursorStablePoolCore'
import type { ProbeSource } from './proxyProbeHistoryCore'

/** 准入探活历史有效统计窗（6 小时）：自动忽略早于 6 小时的陈旧或过夜休眠残留样本，避免旧超时永久污染已恢复节点。 */
export const PROBE_QUALITY_WINDOW_MS = 6 * 60 * 60 * 1000
/** 准入前：近期探活历史中累计超时达到此次数即视为高频抖动/不稳定节点，禁入健康候选池。 */
export const PROBE_QUALITY_MAX_TIMEOUT_COUNT = 2
/** 准入前：样本数达下限时，近期探活超时率达到此比例（10%）即禁入健康候选池。 */
export const PROBE_QUALITY_MAX_TIMEOUT_RATE = 0.1
/** 启用准入超时率门槛的最低历史样本数（避免冷启动前 1–4 个样本因 1 次偶发抖动被过早一票否决）。 */
export const PROBE_QUALITY_MIN_RATE_SAMPLES = 5
/** 准入前：近期历史出现达到此值的极端延迟尖峰（≥3000ms）即视为边缘卡死节点，禁入健康候选池。 */
export const PROBE_QUALITY_SEVERE_SPIKE_MS = 3000

export interface ProbeQualitySummary {
  readonly samples: number
  readonly timeouts: number
  readonly timeoutRate: number
  readonly maxDelayMs: number
  readonly latestFailed: boolean
  readonly alive: boolean
  readonly severeSpikes: number
  /** 垃圾/高频超时/高尾抖动节点：仅用于准入前禁入健康候选档（绝不触碰已在位正常服务的节点）。 */
  readonly poorForAdmission: boolean
}

interface ProviderProxyEntry extends ProbeSource {
  readonly name?: string
}

function collectDedupedHistory(
  sources: readonly ProbeSource[],
  nowMs?: number
): {
  readonly samples: number
  readonly timeouts: number
  readonly maxDelayMs: number
  readonly severeSpikes: number
  readonly latestFailed: boolean
  readonly alive: boolean
} {
  const seenKeyed = new Set<string>()
  const entries: Array<{ readonly delay: number; readonly timeMs: number }> = []
  let hasExplicitAliveTrue = false
  let hasExplicitAliveFalse = false
  let latestTimedDelay: number | undefined
  let latestTimeMs = Number.NEGATIVE_INFINITY
  let latestUntimedDelay: number | undefined

  const visitHistory = (list: readonly ControllerProxiesHistory[] | undefined): void => {
    if (!list || list.length === 0) return
    for (const item of list) {
      if (typeof item.delay !== 'number' || !Number.isFinite(item.delay) || item.delay < 0) {
        continue
      }
      const timeText = typeof item.time === 'string' ? item.time.trim() : ''
      const timeMs = timeText ? Date.parse(timeText) : Number.NaN
      if (
        nowMs !== undefined &&
        Number.isFinite(timeMs) &&
        nowMs - timeMs > PROBE_QUALITY_WINDOW_MS
      ) {
        continue
      }
      if (timeText) {
        const key = `${timeText}|${item.delay}`
        if (seenKeyed.has(key)) continue
        seenKeyed.add(key)
      }
      entries.push({ delay: item.delay, timeMs })
      if (Number.isFinite(timeMs)) {
        if (timeMs >= latestTimeMs) {
          latestTimeMs = timeMs
          latestTimedDelay = item.delay
        }
      } else {
        latestUntimedDelay = item.delay
      }
    }
  }

  for (const source of sources) {
    if (source.alive === true) hasExplicitAliveTrue = true
    if (source.alive === false) hasExplicitAliveFalse = true
    visitHistory(source.history)
    if (source.extra) {
      for (const extraRecord of Object.values(source.extra)) {
        if (!extraRecord) continue
        if (extraRecord.alive === true) hasExplicitAliveTrue = true
        if (extraRecord.alive === false) hasExplicitAliveFalse = true
        visitHistory(extraRecord.history)
      }
    }
  }

  let timeouts = 0
  let maxDelayMs = 0
  let severeSpikes = 0
  for (const item of entries) {
    if (item.delay <= 0) {
      timeouts += 1
    } else {
      if (item.delay > maxDelayMs) maxDelayMs = item.delay
      if (item.delay >= PROBE_QUALITY_SEVERE_SPIKE_MS) severeSpikes += 1
    }
  }
  const latestDelay = latestTimedDelay ?? latestUntimedDelay
  const latestFailed = latestDelay !== undefined && latestDelay <= 0
  const alive = hasExplicitAliveFalse && !hasExplicitAliveTrue ? false : !latestFailed
  return {
    samples: entries.length,
    timeouts,
    maxDelayMs,
    severeSpikes,
    latestFailed,
    alive
  }
}

/** 聚合同一节点来自多个探测源（主 provider / sparkle-fast / 池副本）近 6 小时的去重历史样本并给出准入质量结论。 */
export function evaluateProbeHistoryQuality(
  sources: readonly ProbeSource[],
  nowMs?: number
): ProbeQualitySummary {
  const stats = collectDedupedHistory(sources, nowMs)
  const timeoutRate = stats.samples > 0 ? stats.timeouts / stats.samples : 0
  const hasSamples = stats.samples > 0
  const poorForAdmission =
    !stats.alive ||
    stats.latestFailed ||
    (hasSamples &&
      (stats.timeouts >= PROBE_QUALITY_MAX_TIMEOUT_COUNT ||
        (stats.samples >= PROBE_QUALITY_MIN_RATE_SAMPLES &&
          timeoutRate >= PROBE_QUALITY_MAX_TIMEOUT_RATE) ||
        stats.severeSpikes >= 1))
  return {
    samples: stats.samples,
    timeouts: stats.timeouts,
    timeoutRate,
    maxDelayMs: stats.maxDelayMs,
    latestFailed: stats.latestFailed,
    alive: stats.alive,
    severeSpikes: stats.severeSpikes,
    poorForAdmission
  }
}

/** 从 mihomo `/providers/proxies` 快照按节点原名聚合多个 provider 近 6 小时的实时探测历史质量。 */
export function collectProviderProbeQuality(
  providers: Readonly<Record<string, { readonly proxies?: readonly ProviderProxyEntry[] } | undefined>>,
  providerIds: readonly string[],
  nowMs?: number
): Map<string, ProbeQualitySummary> {
  const grouped = new Map<string, ProbeSource[]>()
  for (const id of providerIds) {
    for (const proxy of providers[id]?.proxies ?? []) {
      const name = typeof proxy?.name === 'string' ? proxy.name : ''
      if (!name) continue
      const list = grouped.get(name)
      if (list) list.push(proxy)
      else grouped.set(name, [proxy])
    }
  }
  const result = new Map<string, ProbeQualitySummary>()
  for (const [name, sources] of grouped) {
    result.set(name, evaluateProbeHistoryQuality(sources, nowMs))
  }
  return result
}

/** 从 mihomo `/proxies` 顶层快照提取 `稳定池·<原名>` 内联副本近 6 小时的探活历史质量（映射回订阅原名）。 */
export function collectPoolInlineProbeQuality(
  proxies: Readonly<Record<string, ProbeSource | undefined>>,
  nowMs?: number
): Map<string, ProbeQualitySummary> {
  const result = new Map<string, ProbeQualitySummary>()
  for (const [name, proxy] of Object.entries(proxies)) {
    const original = originalNodeNameOf(name)
    if (!original || !proxy) continue
    const summary = evaluateProbeHistoryQuality([proxy], nowMs)
    if (summary.samples > 0 || !summary.alive) {
      result.set(original, summary)
    }
  }
  return result
}

/** 合并主 provider 与池内联副本的准入质量视图：任一视图发现高频超时/极端尖峰即保守保留较差判定，避免互相稀释。 */
export function mergeProbeQualityMaps(
  primary: ReadonlyMap<string, ProbeQualitySummary>,
  secondary: ReadonlyMap<string, ProbeQualitySummary>
): Map<string, ProbeQualitySummary> {
  const merged = new Map<string, ProbeQualitySummary>(primary)
  for (const [name, sec] of secondary) {
    const cur = merged.get(name)
    if (!cur) {
      merged.set(name, sec)
      continue
    }
    merged.set(name, {
      samples: cur.samples + sec.samples,
      timeouts: cur.timeouts + sec.timeouts,
      timeoutRate: Math.max(cur.timeoutRate, sec.timeoutRate),
      maxDelayMs: Math.max(cur.maxDelayMs, sec.maxDelayMs),
      latestFailed: cur.latestFailed || sec.latestFailed,
      alive: cur.alive && sec.alive,
      severeSpikes: cur.severeSpikes + sec.severeSpikes,
      poorForAdmission: cur.poorForAdmission || sec.poorForAdmission
    })
  }
  return merged
}
