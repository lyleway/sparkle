// [INPUT] cursorProxyGroup::CURSOR_DELAY_TEST_URL/DEFAULT_GENERAL_DELAY_TEST_URL (POS: Cursor 与通用连通性探测地址常量) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池内联副本原名剥离) ·
//         proxyProbeHistoryCore::ProbeRecord/ProbeSource/resolveProbeRecord (POS: 按目标 URL 隔离取数口径)
// [OUTPUT] CURSOR_PROBE_QUALITY_URLS · PROBE_QUALITY_WINDOW_MS · PROBE_QUALITY_MAX_TIMEOUT_COUNT · PROBE_QUALITY_MAX_TIMEOUT_RATE · PROBE_QUALITY_MIN_RATE_SAMPLES · PROBE_QUALITY_SEVERE_SPIKE_MS · ProbeQualitySummary · evaluateProbeHistoryQuality · collectProviderProbeQuality · collectPoolInlineProbeQuality · mergeProbeQualityMaps
// [POS] 节点准入前按目标 URL 隔离的实时探活历史质量评估纯逻辑（零 IO、零时钟、仅用于准入筛选，绝不干预已在位节点）：
//       复用 `proxyProbeHistoryCore::resolveProbeRecord` 仅按 `CURSOR_PROBE_QUALITY_URLS`（`https://api2.cursor.sh` 与 `https://www.gstatic.com/generate_204`）提取近 6 小时按频道去重的探测历史，
//       彻底隔离 Gemini / Grok / ChatGPT / X 等无关站点锁区污染，随 6 小时窗口自动失效陈旧 `alive: false` 防过夜死锁，并在 `mergeProbeQualityMaps` 按合并总量复算准入硬拦截结论 `poorForAdmission`。

import { CURSOR_DELAY_TEST_URL, DEFAULT_GENERAL_DELAY_TEST_URL } from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'
import { resolveProbeRecord, type ProbeRecord, type ProbeSource } from './proxyProbeHistoryCore'

/** 准入探活质量唯一采信的目标地址集合：仅看 Cursor 直连可达性与通用 204 连通性，彻底隔离 Gemini/Grok/X/ChatGPT 锁区。 */
export const CURSOR_PROBE_QUALITY_URLS = [
  CURSOR_DELAY_TEST_URL,
  DEFAULT_GENERAL_DELAY_TEST_URL
] as const

/** 准入探活历史有效统计窗（6 小时）：自动忽略早于 6 小时的陈旧样本及其陈旧 `alive: false`，避免过夜断网永久锁死已恢复节点。 */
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

const UNSCOPED_CHANNEL_KEY = '__default__'

function hasScopedExtra(source: ProbeSource): boolean {
  return source.extra !== undefined && Object.keys(source.extra).length > 0
}

function groupChannelRecords(
  sources: readonly ProbeSource[],
  probeUrls: readonly string[]
): Map<string, ProbeRecord[]> {
  const byChannel = new Map<string, ProbeRecord[]>()
  const push = (key: string, record: ProbeRecord): void => {
    const list = byChannel.get(key)
    if (list) list.push(record)
    else byChannel.set(key, [record])
  }
  for (const source of sources) {
    if (hasScopedExtra(source)) {
      for (const url of probeUrls) {
        const record = resolveProbeRecord(source, url)
        if (record.alive !== undefined || record.history.length > 0) {
          push(url, record)
        }
      }
    } else {
      push(UNSCOPED_CHANNEL_KEY, {
        alive: source.alive,
        history: source.history ?? []
      })
    }
  }
  return byChannel
}

function collectScopedHistory(
  sources: readonly ProbeSource[],
  nowMs: number | undefined,
  probeUrls: readonly string[]
): {
  readonly samples: number
  readonly timeouts: number
  readonly maxDelayMs: number
  readonly severeSpikes: number
  readonly latestFailed: boolean
  readonly alive: boolean
} {
  const byChannel = groupChannelRecords(sources, probeUrls)
  const seenKeyed = new Set<string>()
  const entries: Array<{ readonly delay: number; readonly timeMs: number }> = []
  let anyChannelLatestFailed = false
  let allChannelsAlive = true

  for (const [channelKey, records] of byChannel) {
    let channelFresh = 0
    let channelStale = 0
    let hasExplicitTrue = false
    let hasExplicitFalse = false
    let latestTimeMs = Number.NEGATIVE_INFINITY
    let latestTimedDelay: number | undefined
    let latestUntimedDelay: number | undefined

    for (const record of records) {
      let recFresh = 0
      let recStale = 0
      for (const item of record.history) {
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
          recStale += 1
          continue
        }
        recFresh += 1
        if (Number.isFinite(timeMs)) {
          if (
            timeMs > latestTimeMs ||
            (timeMs === latestTimeMs &&
              (item.delay <= 0 ||
                ((latestTimedDelay ?? Number.POSITIVE_INFINITY) > 0 &&
                  item.delay < (latestTimedDelay ?? Number.POSITIVE_INFINITY))))
          ) {
            latestTimeMs = timeMs
            latestTimedDelay = item.delay
          }
        } else {
          latestUntimedDelay = item.delay
        }
        if (timeText) {
          const key = `${channelKey}|${timeText}|${item.delay}`
          if (seenKeyed.has(key)) continue
          seenKeyed.add(key)
        }
        entries.push({ delay: item.delay, timeMs })
      }
      channelFresh += recFresh
      channelStale += recStale
      // 某记录的历史样本全部早于 6 小时时，其未带时间戳的 alive 标记已过期，绝不据此永久锁死节点
      if (recFresh > 0 || recStale === 0) {
        if (record.alive === true) hasExplicitTrue = true
        if (record.alive === false) hasExplicitFalse = true
      }
    }

    if (channelFresh === 0 && channelStale > 0) {
      continue
    }
    const latestDelay = latestTimedDelay ?? latestUntimedDelay
    const channelLatestFailed = latestDelay !== undefined && latestDelay <= 0
    const channelAlive =
      latestDelay !== undefined
        ? !channelLatestFailed
        : !(hasExplicitFalse && !hasExplicitTrue)
    if (channelLatestFailed) anyChannelLatestFailed = true
    if (!channelAlive) allChannelsAlive = false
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
  return {
    samples: entries.length,
    timeouts,
    maxDelayMs,
    severeSpikes,
    latestFailed: anyChannelLatestFailed,
    alive: allChannelsAlive
  }
}

function isPoorForAdmission(stats: {
  readonly samples: number
  readonly timeouts: number
  readonly timeoutRate: number
  readonly severeSpikes: number
  readonly latestFailed: boolean
  readonly alive: boolean
}): boolean {
  return (
    !stats.alive ||
    stats.latestFailed ||
    (stats.samples > 0 &&
      (stats.timeouts >= PROBE_QUALITY_MAX_TIMEOUT_COUNT ||
        (stats.samples >= PROBE_QUALITY_MIN_RATE_SAMPLES &&
          stats.timeoutRate >= PROBE_QUALITY_MAX_TIMEOUT_RATE) ||
        stats.severeSpikes >= 1))
  )
}

/** 聚合同一节点来自多个探测源（主 provider / sparkle-fast / 池副本）在 Cursor 相关目标地址上近 6 小时的去重历史样本并给出准入质量结论。 */
export function evaluateProbeHistoryQuality(
  sources: readonly ProbeSource[],
  nowMs?: number,
  probeUrls: readonly string[] = CURSOR_PROBE_QUALITY_URLS
): ProbeQualitySummary {
  const stats = collectScopedHistory(sources, nowMs, probeUrls)
  const timeoutRate = stats.samples > 0 ? stats.timeouts / stats.samples : 0
  const poorForAdmission = isPoorForAdmission({
    samples: stats.samples,
    timeouts: stats.timeouts,
    timeoutRate,
    severeSpikes: stats.severeSpikes,
    latestFailed: stats.latestFailed,
    alive: stats.alive
  })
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

/** 从 mihomo `/providers/proxies` 快照按节点原名聚合多个 provider 在 Cursor 相关目标地址上近 6 小时的实时探测历史质量。 */
export function collectProviderProbeQuality(
  providers: Readonly<Record<string, { readonly proxies?: readonly ProviderProxyEntry[] } | undefined>>,
  providerIds: readonly string[],
  nowMs?: number,
  probeUrls: readonly string[] = CURSOR_PROBE_QUALITY_URLS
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
    result.set(name, evaluateProbeHistoryQuality(sources, nowMs, probeUrls))
  }
  return result
}

/** 从 mihomo `/proxies` 顶层快照提取 `稳定池·<原名>` 内联副本近 6 小时的探活历史质量（映射回订阅原名）。 */
export function collectPoolInlineProbeQuality(
  proxies: Readonly<Record<string, ProbeSource | undefined>>,
  nowMs?: number,
  probeUrls: readonly string[] = CURSOR_PROBE_QUALITY_URLS
): Map<string, ProbeQualitySummary> {
  const result = new Map<string, ProbeQualitySummary>()
  for (const [name, proxy] of Object.entries(proxies)) {
    const original = originalNodeNameOf(name)
    if (!original || !proxy) continue
    const summary = evaluateProbeHistoryQuality([proxy], nowMs, probeUrls)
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
    const samples = cur.samples + sec.samples
    const timeouts = cur.timeouts + sec.timeouts
    const mergedRate = samples > 0 ? timeouts / samples : 0
    const timeoutRate = Math.max(cur.timeoutRate, sec.timeoutRate, mergedRate)
    const latestFailed = cur.latestFailed || sec.latestFailed
    const alive = cur.alive && sec.alive
    const severeSpikes = cur.severeSpikes + sec.severeSpikes
    merged.set(name, {
      samples,
      timeouts,
      timeoutRate,
      maxDelayMs: Math.max(cur.maxDelayMs, sec.maxDelayMs),
      latestFailed,
      alive,
      severeSpikes,
      poorForAdmission:
        cur.poorForAdmission ||
        sec.poorForAdmission ||
        isPoorForAdmission({
          samples,
          timeouts,
          timeoutRate: mergedRate,
          severeSpikes,
          latestFailed,
          alive
        })
    })
  }
  return merged
}
