// [INPUT] 被拒记忆（节点名 → 最近一次被判定出口不可用的时间）· 探测缓存 ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint/proxyNodeName (POS: 节点指纹) ·
//         sparkleAgyProviderCore::AgyNodeProbeCache/AgyProxyRecord (POS: agy provider 与分组配置)
// [OUTPUT] AGY_REJECTION_MEMORY_MS · AgyRejectionMemory · recordAgyRejection · agyAvoidedAt · mergeRejections · partitionByReputation
// [POS] agy 节点的被拒记忆（纯函数，无 I/O）：Google 对出口地区的判定是时变的，抖动节点能随机通过一次探测，
// 只看「最近一次探测的结论」会反复把同一个坏节点选回来。被判定出口不可用的节点在 24 小时内排到候选的最后，
// 一次通过的探测不会抹掉这条记忆；它只影响排序与严格模式下的候选资格，从不禁止节点（全灭时仍可作为最后手段）。
// 记忆按节点名记、不按指纹：Google 拒绝的是线路背后的出口，而机场刷新订阅时会轮换「优化」线路的入口域名，
// 按指纹记的话，刚被拒的线路换个域名就重新变回「干净」，又会被选回来。
// 写入（`recordAgyRejection`）与读取（`agyAvoidedAt`）都收节点记录、在这里取节点名：键不会从调用点传进来，
// 各个写入点与读取点没有机会各用各的身份口径。

import { computeProxyNodeFingerprint, proxyNodeName } from './proxyNodeFingerprintCore'
import type { AgyNodeProbeCache, AgyProxyRecord } from './sparkleAgyProviderCore'

/** 被拒记忆的保留时长：长于一次地区封控的典型时变窗口，又不会让节点被永久放逐。 */
export const AGY_REJECTION_MEMORY_MS = 24 * 60 * 60 * 1000

/** 节点名 → 最近一次被判定出口不可用的时间。 */
export type AgyRejectionMemory = Map<string, number>

/** 记下一次「出口被拒」的判定：探测 400、生产日志里的地区拒绝。没有名字的节点无从记起，直接忽略。 */
export function recordAgyRejection(
  rejections: AgyRejectionMemory,
  proxy: AgyProxyRecord,
  nowMs: number
): void {
  const nodeName = proxyNodeName(proxy)
  if (nodeName !== '') {
    rejections.set(nodeName, nowMs)
  }
}

/**
 * 节点最近一次被判定不可用的时间；没有需要回避的记录返回 undefined。
 * 两个来源取较近者：被拒记忆（按节点名，24 小时内），以及探测缓存里仍有效的「不可用」结论
 * （按指纹，缓存条目的有效期由 sparkleAgyProbeCache 决定，这里只认 `usable === false`）。
 */
export function agyAvoidedAt(
  proxy: AgyProxyRecord,
  probeCache: AgyNodeProbeCache | undefined,
  rejections: ReadonlyMap<string, number> | undefined,
  nowMs: number
): number | undefined {
  const rejectedAt = rejections?.get(proxyNodeName(proxy))
  const remembered =
    rejectedAt !== undefined && nowMs - rejectedAt < AGY_REJECTION_MEMORY_MS
      ? rejectedAt
      : undefined
  const record = probeCache?.get(computeProxyNodeFingerprint(proxy))
  const cachedRejection = record?.usable === false ? record.checkedAt : undefined
  if (remembered === undefined || cachedRejection === undefined) {
    return remembered ?? cachedRejection
  }
  return Math.max(remembered, cachedRejection)
}

/**
 * 把被拒记忆与别处已得出的「出口地区被拒」证据（节点名 → 判定时间）并成一份只读视图，同一节点取较近的时间。
 * 外部证据各自管自己的有效期，这里既不改写被拒记忆、也不让它们落盘：证据过期了，节点自然回到干净。
 */
export function mergeRejections(
  rejections: ReadonlyMap<string, number>,
  evidence: ReadonlyMap<string, number>
): ReadonlyMap<string, number> {
  const merged = new Map(rejections)
  for (const [nodeName, judgedAt] of evidence) {
    merged.set(nodeName, Math.max(judgedAt, merged.get(nodeName) ?? judgedAt))
  }
  return merged
}

/**
 * 按声誉分成两组：`clean` 保持原顺序；`avoided` 是需要回避的节点，最久远被拒的在前
 * （距今越久越可能已经恢复），同一时刻被拒的保持原顺序。
 */
export function partitionByReputation(
  proxies: readonly AgyProxyRecord[],
  probeCache: AgyNodeProbeCache | undefined,
  rejections: ReadonlyMap<string, number> | undefined,
  nowMs: number
): { clean: AgyProxyRecord[]; avoided: AgyProxyRecord[] } {
  const clean: AgyProxyRecord[] = []
  const avoided: Array<{ proxy: AgyProxyRecord; avoidedAt: number }> = []
  for (const proxy of proxies) {
    const avoidedAt = agyAvoidedAt(proxy, probeCache, rejections, nowMs)
    if (avoidedAt === undefined) {
      clean.push(proxy)
    } else {
      avoided.push({ proxy, avoidedAt })
    }
  }
  avoided.sort((a, b) => a.avoidedAt - b.avoidedAt)
  return { clean, avoided: avoided.map(({ proxy }) => proxy) }
}
