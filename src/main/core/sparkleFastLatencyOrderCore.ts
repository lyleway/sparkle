// [INPUT] mihomo provider 节点（history / extra[url].history） · sparkleFastDelaySnapshotCore (POS: 快照覆盖率阈值)
// [OUTPUT] collectNodeDelays · hasPreferredUrlSamples · hasSameNodeOrder · shouldAdoptLatencyOrder
// [POS] 把 mihomo 成功探测历史折算成「节点名 → 延迟」，供 sparkle-fast 全局按延迟排序；覆盖率阈值与快照层共用。
// 纯函数模块，便于单测。

import { MIN_PREFERRED_PROBE_COVERAGE_RATIO } from './sparkleFastDelaySnapshotCore'
import type { NodeDelayMap } from './sparkleFastProviderCore'

/** 取最近若干次成功探测的中位数，抑制单次抖动。 */
const DELAY_SAMPLE_WINDOW = 5

export interface ProviderNodeProbe {
  name: string
  alive: boolean
  history?: Array<{ delay: number }>
  extra?: Record<string, { alive: boolean; history?: Array<{ delay: number }> } | undefined>
}

function medianOfRecentSuccess(history: Array<{ delay: number }> | undefined): number | undefined {
  const recent = (history ?? [])
    .slice(-DELAY_SAMPLE_WINDOW)
    .map((entry) => entry.delay)
    .filter((delay) => delay > 0)
  if (recent.length === 0) {
    return undefined
  }
  const sorted = [...recent].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

/** 存活判定优先看 `自动选择` 自身探测目标（Gemini），缺失时退回 provider 默认探测。 */
function isProbeAlive(proxy: ProviderNodeProbe, preferredUrl: string): boolean {
  const preferred = proxy.extra?.[preferredUrl]
  return preferred ? preferred.alive : proxy.alive
}

/**
 * 是否已有针对指定探测地址（如 Gemini）的完整探测样本：
 * 至少 {@link MIN_PREFERRED_PROBE_COVERAGE_RATIO} 比例的节点已完成该地址探测，且至少 1 个节点有成功样本。
 */
export function hasPreferredUrlSamples(
  proxies: readonly ProviderNodeProbe[],
  preferredUrl: string
): boolean {
  if (proxies.length === 0) {
    return false
  }
  const minProbed = Math.ceil(proxies.length * MIN_PREFERRED_PROBE_COVERAGE_RATIO)
  let probedCount = 0
  let hasSuccess = false
  for (const proxy of proxies) {
    const history = proxy.extra?.[preferredUrl]?.history
    if ((history?.length ?? 0) > 0) {
      probedCount += 1
      if (!hasSuccess && medianOfRecentSuccess(history) !== undefined) {
        hasSuccess = true
      }
    }
  }
  return hasSuccess && probedCount >= minProbed
}

/**
 * 优先使用 `自动选择` 自身探测目标（Gemini）的历史，缺失时退回 provider 默认探测历史。
 * 不存活或没有成功样本的节点不入表（排序时垫在末尾）。
 */
export function collectNodeDelays(
  proxies: readonly ProviderNodeProbe[],
  preferredUrl: string
): NodeDelayMap {
  const delays = new Map<string, number>()
  for (const proxy of proxies) {
    if (!isProbeAlive(proxy, preferredUrl)) {
      continue
    }
    const preferred = proxy.extra?.[preferredUrl]
    const delay = medianOfRecentSuccess(preferred?.history) ?? medianOfRecentSuccess(proxy.history)
    if (delay !== undefined) {
      delays.set(proxy.name, delay)
    }
  }
  return delays
}

export function hasSameNodeOrder(
  before: ReadonlyArray<{ name?: unknown }>,
  after: ReadonlyArray<{ name?: unknown }>
): boolean {
  return (
    before.length === after.length &&
    before.every((proxy, index) => String(proxy.name) === String(after[index].name))
  )
}

/** 周期重排时，新首选节点必须明显更快才换，避免延迟抖动让首选来回变。 */
const ADOPT_MIN_GAIN_MS = 50
const ADOPT_MIN_GAIN_RATIO = 0.3

/**
 * 当前首选节点已无样本（挂了/未测）时必须换；当前首选已被吞吐实测判劣沉底、新首选有样本且未沉底时也必须换
 * （沉底节点让位不是延迟之争，不受迟滞约束）；否则仅当新首选相对当前首选
 * 至少快 {@link ADOPT_MIN_GAIN_MS} 毫秒且快 {@link ADOPT_MIN_GAIN_RATIO} 以上才换。
 */
export function shouldAdoptLatencyOrder(
  currentFirst: string | undefined,
  nextFirst: string | undefined,
  delays: NodeDelayMap,
  sunkNodeNames?: ReadonlySet<string>
): boolean {
  if (!nextFirst || currentFirst === nextFirst) {
    return false
  }
  const currentDelay = currentFirst === undefined ? undefined : delays.get(currentFirst)
  const nextDelay = delays.get(nextFirst)
  if (currentFirst === undefined || currentDelay === undefined) {
    return true
  }
  if (nextDelay === undefined) {
    return false
  }
  if (sunkNodeNames?.has(currentFirst) && !sunkNodeNames.has(nextFirst)) {
    return true
  }
  const gain = currentDelay - nextDelay
  return gain >= ADOPT_MIN_GAIN_MS && gain >= currentDelay * ADOPT_MIN_GAIN_RATIO
}
