// [INPUT] 被拒记忆（节点名 → 最近一次被判定出口不可用的时间）· 探测缓存 ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint/proxyNodeName (POS: 节点指纹) ·
//         sparkleAgyProviderCore::AgyNodeProbeCache/AgyProxyRecord (POS: agy provider 与分组配置)
// [OUTPUT] AGY_REJECTION_MEMORY_MS · AGY_STALL_MEMORY_MS · AgyRejectionMemory · AgyStallMemory · recordAgyRejection · recordAgyStall · activeStalls · agyAvoidedAt · mergeRejections · partitionByReputation
// [POS] agy 节点的被拒记忆（纯函数，无 I/O）：Google 对出口地区的判定是时变的，抖动节点能随机通过一次探测，
// 只看「最近一次探测的结论」会反复把同一个坏节点选回来。被判定出口不可用的节点在 24 小时内排到候选的最后，
// 一次通过的探测不会抹掉这条记忆；它只影响排序与严格模式下的候选资格，从不禁止节点（全灭时仍可作为最后手段）。
// 记忆按节点名记、不按指纹：Google 拒绝的是线路背后的出口，而机场刷新订阅时会轮换「优化」线路的入口域名，
// 按指纹记的话，刚被拒的线路换个域名就重新变回「干净」，又会被选回来。
// 卡死记忆（`recordAgyStall`）同样按节点名记：一个出口在真实请求上卡死过，短时间内再被选回来多半还会卡，
// 但卡死是出口一阵子的状态，比地区封控恢复得快，保留时长短得多；到期前它与被拒记忆一样只让节点排到候选最后（`activeStalls` 并入被拒证据的视图）。
// 写入（`recordAgyRejection` / `recordAgyStall`）与读取（`agyAvoidedAt`）都收节点记录、在这里取节点名：键不会从调用点传进来，
// 各个写入点与读取点没有机会各用各的身份口径。

import { computeProxyNodeFingerprint, proxyNodeName } from './proxyNodeFingerprintCore'
import type { AgyNodeProbeCache, AgyProxyRecord } from './sparkleAgyProviderCore'

/** 被拒记忆的保留时长：长于一次地区封控的典型时变窗口，又不会让节点被永久放逐。 */
export const AGY_REJECTION_MEMORY_MS = 24 * 60 * 60 * 1000

/** 卡死记忆的保留时长：卡死会在同一出口上成批反复发作（实测相邻两次相隔十几分钟），要盖过一整批，又不让节点被长期放逐。 */
export const AGY_STALL_MEMORY_MS = 2 * 60 * 60 * 1000

/** 节点名 → 最近一次被判定出口不可用的时间。 */
export type AgyRejectionMemory = Map<string, number>

/** 节点名 → 最近一次被判定在真实请求上卡死的时间。 */
export type AgyStallMemory = Map<string, number>

/** 没有名字的节点无从记起，直接忽略。 */
function remember(memory: Map<string, number>, proxy: AgyProxyRecord, nowMs: number): void {
  const nodeName = proxyNodeName(proxy)
  if (nodeName !== '') {
    memory.set(nodeName, nowMs)
  }
}

/** 记下一次「出口被拒」的判定：探测 400、生产日志里的地区拒绝。 */
export function recordAgyRejection(
  rejections: AgyRejectionMemory,
  proxy: AgyProxyRecord,
  nowMs: number
): void {
  remember(rejections, proxy, nowMs)
}

/** 记下一次「出口卡死」的判定：生产日志里真实请求持续的传输失败。 */
export function recordAgyStall(stalls: AgyStallMemory, proxy: AgyProxyRecord, nowMs: number): void {
  remember(stalls, proxy, nowMs)
}

/** 仍在有效期内的卡死记忆（只读视图）：过期的不并入被拒证据，节点自然回到干净。 */
export function activeStalls(
  stalls: ReadonlyMap<string, number>,
  nowMs: number
): ReadonlyMap<string, number> {
  return new Map([...stalls].filter(([, stalledAt]) => nowMs - stalledAt < AGY_STALL_MEMORY_MS))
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
 * 把被拒记忆与别处已得出的「出口该回避」证据（Gemini 地区探测的锁区结论、仍有效的卡死记忆；节点名 → 判定时间）并成一份只读视图，同一节点取较近的时间。
 * 这些证据各自管自己的有效期，这里既不改写被拒记忆、也不让它们落盘：证据过期了，节点自然回到干净。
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
