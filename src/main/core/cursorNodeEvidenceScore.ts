// [INPUT] cursorNodeEvidenceCore::EvidenceLedger (POS: 节点稳定度台账的状态与事件入账)
// [OUTPUT] EvidenceTier · NodeEvidence · BAD_RECENT_DAYS · EVICTION_BAD_WINDOW_MS · EVICTION_BAD_THRESHOLD · EVICTION_RETENTION_MS · GOOD_MAX_FAILURE_RATE · scoreNodeEvidence · rankByEvidence
// [POS] 节点稳定度台账的评分与排序纯逻辑：按半衰期加权失败率的 95% Wilson 置信区间 + 滚动 24h/72h 稳定池强换次数给出节点分档（proven / unknown / bad），并按 Wilson 上界四档排序供稳定池选拔。不碰 IO 与时钟。

import type { EvidenceLedger } from './cursorNodeEvidenceCore'

const DAY_MS = 24 * 60 * 60_000
const HALF_LIFE_DAYS = 7
const FUTURE_TOLERANCE_MS = 5 * 60_000
const WILSON_Z = 1.96
const PROVEN_MAX_FAILURE_RATE = 0.002
const BAD_MIN_FAILURE_RATE = 0.005
const MIN_FAILURES_FOR_BAD = 3

/** `bad` 硬禁赛仅对近这么几天内出现过失败的节点生效：好口碑仍保留 21 天，连续 3 天无新失败即自动解禁。 */
export const BAD_RECENT_DAYS = 3

/** 准稳健档 Wilson 95% 上界红线：与 `bad` 判定下界对齐，统计学上已证伪为不稳定即可优先于未测节点。 */
export const GOOD_MAX_FAILURE_RATE = BAD_MIN_FAILURE_RATE

/** 滚动 24 小时内被稳定池强制换出达到该次数即判 `bad`（精确时间戳滚动窗，无跨 UTC 零点盲区）。 */
export const EVICTION_BAD_WINDOW_MS = DAY_MS
export const EVICTION_BAD_THRESHOLD = 2

/** 滚动 72 小时内出现过强制换出的节点暂不评 `proven`，但单次偶发波动不误杀为 `bad`。 */
export const EVICTION_RETENTION_MS = BAD_RECENT_DAYS * DAY_MS

/** `unknown` 是没有结论：没有记录、样本太少，或者失败率落在两条线之间。 */
export type EvidenceTier = 'proven' | 'unknown' | 'bad'

export interface NodeEvidence {
  readonly tier: EvidenceTier
  /** 半衰期加权后的失败率。 */
  readonly failureRate: number
  /** 失败率 95% Wilson 置信区间上界：越低说明已验证样本越充分且越稳。 */
  readonly upperBound: number
  /** 半衰期加权后的尝试次数。 */
  readonly attempts: number
  /** 滚动 24 小时内被稳定池强制换出的次数（供在位频死安全淘汰判定）。 */
  readonly evictions24h?: number
}

function wilsonInterval(failures: number, attempts: number): [lower: number, upper: number] {
  if (attempts <= 0) {
    return [0, 1]
  }
  const rate = failures / attempts
  const squared = WILSON_Z ** 2
  const denominator = 1 + squared / attempts
  const center = rate + squared / (2 * attempts)
  const margin =
    WILSON_Z * Math.sqrt((rate * (1 - rate)) / attempts + squared / (4 * attempts ** 2))
  return [
    Math.max(0, (center - margin) / denominator),
    Math.min(1, (center + margin) / denominator)
  ]
}

function countRecentEvictions(
  timestamps: readonly number[] | undefined,
  nowMs: number,
  windowMs: number
): number {
  if (!timestamps || timestamps.length === 0) {
    return 0
  }
  let count = 0
  for (const atMs of timestamps) {
    const age = nowMs - atMs
    if (age >= -FUTURE_TOLERANCE_MS && age <= windowMs) {
      count += 1
    }
  }
  return count
}

function classify(
  failed: number,
  lower: number,
  upper: number,
  hasRecentFailure: boolean,
  evictions24h: number,
  evictions72h: number
): EvidenceTier {
  if (
    evictions24h >= EVICTION_BAD_THRESHOLD ||
    (hasRecentFailure && failed >= MIN_FAILURES_FOR_BAD && lower >= BAD_MIN_FAILURE_RATE)
  ) {
    return 'bad'
  }
  return evictions72h === 0 && upper <= PROVEN_MAX_FAILURE_RATE ? 'proven' : 'unknown'
}

/** 订阅原名 → 稳定度证据；从未出现在台账里的节点不在结果中（视同 unknown）。 */
export function scoreNodeEvidence(
  ledger: EvidenceLedger,
  nowMs: number
): ReadonlyMap<string, NodeEvidence> {
  const routed = new Map<string, number>()
  const failed = new Map<string, number>()
  const recentFailures = new Set<string>()
  for (const [day, nodes] of Object.entries(ledger.days)) {
    const ageDays = Math.max(0, (nowMs - Date.parse(`${day}T12:00:00Z`)) / DAY_MS)
    const weight = 0.5 ** (ageDays / HALF_LIFE_DAYS)
    for (const [node, [ok, bad]] of Object.entries(nodes)) {
      routed.set(node, (routed.get(node) ?? 0) + ok * weight)
      failed.set(node, (failed.get(node) ?? 0) + bad * weight)
      if (bad > 0 && ageDays <= BAD_RECENT_DAYS) {
        recentFailures.add(node)
      }
    }
  }

  const allNodes = new Set<string>([...routed.keys(), ...Object.keys(ledger.poolEvictions)])
  const scores = new Map<string, NodeEvidence>()
  for (const node of allNodes) {
    const ok = routed.get(node) ?? 0
    const bad = failed.get(node) ?? 0
    const attempts = ok + bad
    const evictions24h = countRecentEvictions(
      ledger.poolEvictions[node],
      nowMs,
      EVICTION_BAD_WINDOW_MS
    )
    const evictions72h = countRecentEvictions(
      ledger.poolEvictions[node],
      nowMs,
      EVICTION_RETENTION_MS
    )
    if (attempts <= 0 && evictions24h < EVICTION_BAD_THRESHOLD) {
      continue
    }
    const failureRate = attempts > 0 ? bad / attempts : 0
    const [lower, upperBound] = wilsonInterval(bad, attempts)
    scores.set(node, {
      tier: classify(bad, lower, upperBound, recentFailures.has(node), evictions24h, evictions72h),
      failureRate,
      upperBound,
      attempts,
      evictions24h
    })
  }
  return scores
}

interface RankedEntry {
  readonly name: string
  readonly index: number
  /** 0 = proven（上界 ≤ 0.2%），1 = 准稳健（上界 ≤ 0.5%），2 = 未测或样本不足且零失败，3 = 已有失败且上界 > 0.5%。 */
  readonly bucket: number
  readonly failureRate: number
  readonly upperBound: number
}

function stabilityBucket(ev: NodeEvidence | undefined): number {
  if (!ev) {
    return 2
  }
  if (ev.tier === 'proven') {
    return 0
  }
  if (ev.upperBound <= GOOD_MAX_FAILURE_RATE) {
    return 1
  }
  return ev.failureRate === 0 ? 2 : 3
}

/**
 * 按稳定度证据重排座位候选（严格最稳优先、剔除 bad，统一以 Wilson 95% 上界衡量）：
 * 1. `proven`（上界 ≤ 0.2%，按上界由低到高）；
 * 2. 准稳健（上界 ≤ {@link GOOD_MAX_FAILURE_RATE}，统计学上已证伪为 bad，按上界由低到高）；
 * 3. 未测或样本尚不足的零失败节点（保持传入的延迟相对顺序，不让短样本插队压过低延迟节点）；
 * 4. 已有失败且上界 > 0.5% 的节点（按失败率与上界由低到高，排在未测节点之后）。
 */
export function rankByEvidence(
  names: readonly string[],
  evidence: ReadonlyMap<string, NodeEvidence>
): string[] {
  const entries: RankedEntry[] = []
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index]
    const ev = evidence.get(name)
    if (ev?.tier === 'bad') {
      continue
    }
    entries.push({
      name,
      index,
      bucket: stabilityBucket(ev),
      failureRate: ev?.failureRate ?? 0,
      upperBound: ev?.upperBound ?? 1
    })
  }
  entries.sort((a, b) => {
    if (a.bucket !== b.bucket) {
      return a.bucket - b.bucket
    }
    if (a.bucket === 2) {
      return a.index - b.index
    }
    if (a.bucket === 3 && a.failureRate !== b.failureRate) {
      return a.failureRate - b.failureRate
    }
    if (a.upperBound !== b.upperBound) {
      return a.upperBound - b.upperBound
    }
    return a.index - b.index
  })
  return entries.map((entry) => entry.name)
}
