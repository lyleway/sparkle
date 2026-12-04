// [INPUT] 被拒记忆（节点名 → 最近一次被判定出口不可用的时间）· 实战台账（节点名 → 最近一次被真实 agy 请求判定可用的时间）· 探测缓存 ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint/proxyNodeName (POS: 节点指纹) ·
//         sparkleAgyProviderCore::AgyNodeProbeCache/AgyProbeVerdict/AgyProxyRecord (POS: agy provider 与分组配置)
// [OUTPUT] AGY_REJECTION_MEMORY_MS · AGY_PROOF_MEMORY_MS · AGY_STALL_MEMORY_MS · AgyRejectionMemory · AgyProofLedger · AgyVerdictMemory · AgyStallMemory · recordAgyVerdict · recordAgyStall · activeStalls · agyAvoidedAt · agyProvenAt · mergeRejections · partitionByReputation
// [POS] agy 节点的声誉（纯函数，无 I/O）：Google 对出口地区的判定是时变的，抖动节点能随机通过一次探测，
// 只看「最近一次探测的结论」会反复把同一个坏节点选回来。声誉有两面，各按节点名记、有效期同为 24 小时：
// - 被拒记忆：被判定出口不可用的节点排到候选的最后，一次通过的探测不会抹掉这条记忆；它只影响排序与严格模式下的候选资格，
//   从不禁止节点（全灭时仍可作为最后手段）；
// - 实战台账：被真实 agy 请求判定可用的节点。存活守卫在出口出问题的当下换出口，台账让它直接换到「真的被放行过」的节点、不必现测：
//   没有台账，守卫只能在「连得通」的节点里碰运气——连得通不代表 Google 认，这正是反复落到被拒出口的根源。
//   台账只放行不禁止，被拒证据始终优先（`agyProvenAt` 与 `agyAvoidedAt` 各自独立，采纳要求两者同时满足）。
// 两份记忆按节点名记、不按指纹：Google 判定的是线路背后的出口，而机场刷新订阅时会轮换「优化」线路的入口域名，
// 按指纹记的话，刚被拒的线路换个域名就重新变回「干净」，又会被选回来。
// 24 小时是因为判定会翻：实测放行过的节点在 5.9 与 31.4 小时后翻成被拒，更久的放行不再可信。
// 卡死记忆（`recordAgyStall`）同样按节点名记：一个出口在真实请求上卡死过，短时间内再被选回来多半还会卡，
// 但卡死是出口一阵子的状态，比地区封控恢复得快，保留时长短得多；到期前它与被拒记忆一样只让节点排到候选最后（`activeStalls` 并入被拒证据的视图）。
// 真实 agy 请求的判定只有一个写入口（`recordAgyVerdict`）：可用刷新台账，不可用同时记入被拒记忆并撤销台账——
// 台账与被拒记忆永远不会各记各的；卡死记忆是另一类证据（`recordAgyStall`）。
// 写入与读取（`agyAvoidedAt` / `agyProvenAt`）都收节点记录、在这里取节点名：键不会从调用点传进来，
// 各个写入点与读取点没有机会各用各的身份口径。

import { computeProxyNodeFingerprint, proxyNodeName } from './proxyNodeFingerprintCore'
import type { AgyNodeProbeCache, AgyProbeVerdict, AgyProxyRecord } from './sparkleAgyProviderCore'

/** 被拒记忆的保留时长：长于一次地区封控的典型时变窗口，又不会让节点被永久放逐。 */
export const AGY_REJECTION_MEMORY_MS = 24 * 60 * 60 * 1000

/** 实战台账的保留时长：与被拒记忆同长，Google 对一个出口的判定，两个方向都只信 24 小时。 */
export const AGY_PROOF_MEMORY_MS = 24 * 60 * 60 * 1000

/** 卡死记忆的保留时长：卡死会在同一出口上成批反复发作（实测相邻两次相隔十几分钟），要盖过一整批，又不让节点被长期放逐。 */
export const AGY_STALL_MEMORY_MS = 2 * 60 * 60 * 1000

/** 节点名 → 最近一次被判定出口不可用的时间。 */
export type AgyRejectionMemory = Map<string, number>

/** 节点名 → 最近一次被真实 agy 请求判定可用的时间。 */
export type AgyProofLedger = Map<string, number>

/** 节点名 → 最近一次被判定在真实请求上卡死的时间。 */
export type AgyStallMemory = Map<string, number>

/** 真实 agy 请求的判定要写进的两份记忆（`AgyState` 本身就满足）。 */
export interface AgyVerdictMemory {
  rejections: AgyRejectionMemory
  proofs: AgyProofLedger
}

/** 没有名字的节点无从记起，直接忽略。 */
function remember(memory: Map<string, number>, proxy: AgyProxyRecord, nowMs: number): void {
  const nodeName = proxyNodeName(proxy)
  if (nodeName !== '') {
    memory.set(nodeName, nowMs)
  }
}

/**
 * 记下一次真实 agy 请求对出口的判定（探测、pin 复测，或生产日志里的地区拒绝）：
 * `usable` 刷新台账；`unusable` 记入被拒记忆并撤销台账——新判定推翻此前的放行；
 * 其它结论（超时、手段不可用）说明不了出口的状态，什么都不记。
 */
export function recordAgyVerdict(
  memory: AgyVerdictMemory,
  proxy: AgyProxyRecord,
  verdict: AgyProbeVerdict,
  nowMs: number
): void {
  if (verdict === 'usable') {
    remember(memory.proofs, proxy, nowMs)
  } else if (verdict === 'unusable') {
    remember(memory.rejections, proxy, nowMs)
    memory.proofs.delete(proxyNodeName(proxy))
  }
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
 * 节点最近一次被真实 agy 请求判定可用的时间；没有有效的放行记录返回 undefined。
 * 两个来源取较近者：实战台账（按节点名，24 小时内），以及探测缓存里仍有效的「可用」结论
 * （按指纹，缓存条目的有效期由 sparkleAgyProbeCache 决定）。缓存里同一线路不早于它的「不可用」结论推翻放行：先认最新的判定。
 * 它只回答「有没有被放行过」；节点是否因为刚被拒而要回避，由 `agyAvoidedAt` 独立判定。
 */
export function agyProvenAt(
  proxy: AgyProxyRecord,
  probeCache: AgyNodeProbeCache | undefined,
  proofs: ReadonlyMap<string, number> | undefined,
  nowMs: number
): number | undefined {
  const provenAt = proofs?.get(proxyNodeName(proxy))
  const remembered =
    provenAt !== undefined && nowMs - provenAt < AGY_PROOF_MEMORY_MS ? provenAt : undefined
  const record = probeCache?.get(computeProxyNodeFingerprint(proxy))
  const cachedProof = record?.usable === true ? record.checkedAt : undefined
  const latestProof =
    remembered === undefined || cachedProof === undefined
      ? (remembered ?? cachedProof)
      : Math.max(remembered, cachedProof)
  if (latestProof === undefined) {
    return undefined
  }
  const overturnedBy = record?.usable === false ? record.checkedAt : undefined
  return overturnedBy !== undefined && overturnedBy >= latestProof ? undefined : latestProof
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
