// [INPUT] cursorNodeEvidenceSchema::EvidenceLedger/PoolEvictionRecord (POS: 节点稳定度台账的数据结构)
// [OUTPUT] EvidenceTier · NodeEvidence · BAD_RECENT_DAYS · PROVEN_EVICTION_COOLDOWN_DAYS · EVICTION_FAILURE_WEIGHT · MIN_EVICTION_EVENTS_FOR_BAD · SHORT_LIVED_UPTIME_MS · SHORT_LIVED_EVICTION_WINDOW_MS · SHORT_LIVED_EVICTION_THRESHOLD · DAILY_EVICTION_THRESHOLD · SOLID_MAX_EVICTIONS_72H · ISOLATED_DISCONNECT_RETIRE_THRESHOLD · ISOLATED_DISCONNECT_DEGRADED_THRESHOLD · EVICTION_RETENTION_MS · GOOD_MAX_FAILURE_RATE · SINGLE_FAILURE_BUCKET2_MAX_RATE · scoreNodeEvidence · isSolidEvidence · isHealthyReplacementEvidence · rankByEvidence · sortByEvidence
// [POS] 节点稳定度台账的双尺度评分与排序纯逻辑：
//       1) 长期口碑：把强换按等效失败权重并入半衰期 7 天加权 95% Wilson 区间连续排序（有分母、无悬崖、消除暴露偏差，单次故障不硬判 bad、薄样本单次偶发失败不沉底埋没，且准稳健档附带近 24 小时零短命强换、近 72 小时联合事故 ≤ 3 次与孤立真实断连 < 3 次门槛防刚炸流或频断老节点霸榜或 24h 后回流）；
//       2) 短期漂移：按滚动 24 小时真实在位短命死亡（存活 < 45 分钟即挂）≥ 2 次、任意在位时长累计强换 ≥ 4 次，或经跨节点群体波动免责及与强换 5 分钟联合去重后的单节点孤立真实客户端断连 ≥ 3 次触发短期 bad 熔断，突破大样本老节点惯性与短连接分母稀释盲区。不碰 IO 与时钟。

import type { EvidenceLedger, PoolEvictionRecord } from './cursorNodeEvidenceSchema'

const DAY_MS = 24 * 60 * 60_000
const HALF_LIFE_DAYS = 7
const FUTURE_TOLERANCE_MS = 5 * 60_000
const WILSON_Z = 1.96
const PROVEN_MAX_FAILURE_RATE = 0.002
const BAD_MIN_FAILURE_RATE = 0.005
const MIN_FAILURES_FOR_BAD = 3

/** `bad` 硬禁赛仅对近这么几天内出现过失败/强换的节点生效：好口碑仍保留 21 天，连续 3 天无新故障即自动解禁。 */
export const BAD_RECENT_DAYS = 3

/** 发生过真实故障强换的节点在这么多天内暂不授予 `proven` 金牌：72 小时后先回准稳健档（Bucket 1）正常竞争，防池外闲置 3 天靠老路由分母直跳回 #1 金牌插队。 */
export const PROVEN_EVICTION_COOLDOWN_DAYS = 7

/** 准稳健档 Wilson 95% 上界红线：与 `bad` 判定下界对齐，统计学上已证伪为不稳定即可优先于未测节点。 */
export const GOOD_MAX_FAILURE_RATE = BAD_MIN_FAILURE_RATE

/** 单次稳定池强换折算进长期 Wilson 失败率的等效失败权重：让高路由劳模与脆节点按暴露量公平归一，消除绝对次数偏见。 */
export const EVICTION_FAILURE_WEIGHT = 10

/** 强换维度硬判 `bad` 至少需要的独立强换次数（自带 5 分钟去重，防止单次偶发事故里的拨号失败 + 强换叠加把新节点一击禁赛）。 */
export const MIN_EVICTION_EVENTS_FOR_BAD = 2

/** 真实在位存活短于该时长（45 分钟，对齐 Cursor 单次长任务底线）即挂掉，计为短命死亡。 */
export const SHORT_LIVED_UPTIME_MS = 45 * 60_000

/** 滚动 24 小时内短命死亡达到该次数即触发短期 `bad` 熔断（与在位安全淘汰共用同一阈值）。 */
export const SHORT_LIVED_EVICTION_WINDOW_MS = DAY_MS
export const SHORT_LIVED_EVICTION_THRESHOLD = 2

/** 滚动 24 小时内无论存活时长累计强换达到该次数也触发短期 `bad` 熔断，堵死一天频死 4 次以上的慢性断流杀手，同时不误杀偶发 2–3 次波动的高流量劳模。 */
export const DAILY_EVICTION_THRESHOLD = 4

/** 准稳健档（Bucket 1）允许的近 72 小时强换上限：超过此数的高流量老节点退出准稳健档，让位给零失败/低强换候选。 */
export const SOLID_MAX_EVICTIONS_72H = 3

/** 滚动 24 小时单节点孤立真实业务断连达到该次数触发短期 `bad` 熔断；近 72 小时达到该次数退出准稳健档并允许在位安全淘汰（防 24h 后无缝回流与高流量分母稀释）。 */
export const ISOLATED_DISCONNECT_RETIRE_THRESHOLD = 3

/** 滚动 24 小时单节点孤立真实业务断连达到该次数且 Wilson 上界已超 `GOOD_MAX_FAILURE_RATE`（0.5%）时，允许在位安全淘汰（严保低上界高流量劳模）。 */
export const ISOLATED_DISCONNECT_DEGRADED_THRESHOLD = 2

/** 滚动 72 小时强换与孤立真实断连统计保留窗（单次偶发波动不误杀为 `bad`；`proven` 金牌另有 7 天强换冷却窗）。 */
export const EVICTION_RETENTION_MS = BAD_RECENT_DAYS * DAY_MS

/** 薄样本仅有 1 次非强换偶发失败且失败率不超过此线时，不沉底埋没在全部未测节点之后。 */
export const SINGLE_FAILURE_BUCKET2_MAX_RATE = 0.02

/** `unknown` 是没有结论：没有记录、样本太少，或者失败率落在两条线之间。 */
export type EvidenceTier = 'proven' | 'unknown' | 'bad'

export interface NodeEvidence {
  readonly tier: EvidenceTier
  /** 半衰期加权后的等效失败率（含强换等效失败权重）。 */
  readonly failureRate: number
  /** 失败率 95% Wilson 置信区间上界：越低说明已验证样本越充分且越稳。 */
  readonly upperBound: number
  /** 半衰期加权后的等效尝试次数。 */
  readonly attempts: number
  /** 保留窗内未衰减的独立故障事件整数次数（拨号/断连失败 + 强换次数），供整数门槛与防单次偶发失败沉底判定。 */
  readonly failureEvents?: number
  /** 滚动 72 小时内强换次数（任意在位时长）。 */
  readonly evictions72h?: number
  /** 滚动 24 小时内强换次数（任意在位时长），供慢性频死熔断与在位安全淘汰共用。 */
  readonly evictions24h?: number
  /** 滚动 24 小时内真实在位短命死亡（存活 < 45 分钟即挂）次数，供在位安全淘汰与短期熔断共用。 */
  readonly shortLivedEvictions24h?: number
  /** 滚动 24 小时内经跨节点波动免责与强换联合去重后的单节点孤立真实客户端断连次数。 */
  readonly clientDisconnects24h?: number
  /** 滚动 72 小时内经跨节点波动免责与强换联合去重后的单节点孤立真实客户端断连次数。 */
  readonly clientDisconnects72h?: number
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
  records: readonly PoolEvictionRecord[] | undefined,
  nowMs: number,
  windowMs: number,
  shortLivedOnly: boolean
): number {
  if (!records || records.length === 0) {
    return 0
  }
  let count = 0
  for (const [atMs, shortLived] of records) {
    if (shortLivedOnly && shortLived !== 1) {
      continue
    }
    const age = nowMs - atMs
    if (age >= -FUTURE_TOLERANCE_MS && age <= windowMs) {
      count += 1
    }
  }
  return count
}

function countRecentTimestamps(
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
  rawDialEvents: number,
  rawEvictionEvents: number,
  lower: number,
  upper: number,
  hasRecentFailure: boolean,
  hasRecentEviction7d: boolean,
  shortLivedEvictions24h: number,
  evictions24h: number,
  evictions72h: number,
  clientDisconnects24h: number,
  clientDisconnects72h: number
): EvidenceTier {
  // 单次偶发故障（如 1 次拨号失败 + 同次切换）绝不硬判 bad：
  // 必须见到 ≥ 2 次独立强换（≥5 分钟去重）或 ≥ 3 个独立 30 秒窗口拨号失败，或 24h 内 ≥ 2 次短命死亡 / ≥ 4 次联合事故（强换+孤立断连） / ≥ 3 次单节点孤立真实断连
  const meetsBadEventCount =
    rawEvictionEvents >= MIN_EVICTION_EVENTS_FOR_BAD || rawDialEvents >= MIN_FAILURES_FOR_BAD
  if (
    shortLivedEvictions24h >= SHORT_LIVED_EVICTION_THRESHOLD ||
    evictions24h + clientDisconnects24h >= DAILY_EVICTION_THRESHOLD ||
    clientDisconnects24h >= ISOLATED_DISCONNECT_RETIRE_THRESHOLD ||
    (hasRecentFailure && meetsBadEventCount && lower >= BAD_MIN_FAILURE_RATE)
  ) {
    return 'bad'
  }
  return !hasRecentEviction7d &&
    evictions72h === 0 &&
    clientDisconnects72h === 0 &&
    upper <= PROVEN_MAX_FAILURE_RATE
    ? 'proven'
    : 'unknown'
}

/** 订阅原名 → 稳定度证据；从未出现在台账里的节点不在结果中（视同 unknown）。 */
export function scoreNodeEvidence(
  ledger: EvidenceLedger,
  nowMs: number
): ReadonlyMap<string, NodeEvidence> {
  const routed = new Map<string, number>()
  const rawFailed = new Map<string, number>()
  const weightedEvictions = new Map<string, number>()
  const rawDialEvents = new Map<string, number>()
  const rawEvictionEvents = new Map<string, number>()
  const recentFailures = new Set<string>()
  const recentEvictions7d = new Set<string>()
  for (const [day, nodes] of Object.entries(ledger.days)) {
    const ageDays = Math.max(0, (nowMs - Date.parse(`${day}T12:00:00Z`)) / DAY_MS)
    const weight = 0.5 ** (ageDays / HALF_LIFE_DAYS)
    for (const [node, [ok, bad, evict]] of Object.entries(nodes)) {
      routed.set(node, (routed.get(node) ?? 0) + ok * weight)
      rawFailed.set(node, (rawFailed.get(node) ?? 0) + bad * weight)
      weightedEvictions.set(node, (weightedEvictions.get(node) ?? 0) + evict * weight)
      if (bad > 0) {
        rawDialEvents.set(node, (rawDialEvents.get(node) ?? 0) + bad)
      }
      if (evict > 0) {
        rawEvictionEvents.set(node, (rawEvictionEvents.get(node) ?? 0) + evict)
      }
      if ((bad > 0 || evict > 0) && ageDays <= BAD_RECENT_DAYS) {
        recentFailures.add(node)
      }
      if (evict > 0 && ageDays <= PROVEN_EVICTION_COOLDOWN_DAYS) {
        recentEvictions7d.add(node)
      }
    }
  }

  const allNodes = new Set<string>([
    ...routed.keys(),
    ...Object.keys(ledger.poolEvictions),
    ...Object.keys(ledger.clientDisconnects)
  ])
  const scores = new Map<string, NodeEvidence>()
  for (const node of allNodes) {
    const ok = routed.get(node) ?? 0
    const dialBad = rawFailed.get(node) ?? 0
    const evictWeight = weightedEvictions.get(node) ?? 0
    const dialCount = rawDialEvents.get(node) ?? 0
    const evictCount = rawEvictionEvents.get(node) ?? 0
    const effectiveBad = dialBad + evictWeight * EVICTION_FAILURE_WEIGHT
    const attempts = ok + effectiveBad
    const failureEvents = dialCount + evictCount
    const shortLivedEvictions24h = countRecentEvictions(
      ledger.poolEvictions[node],
      nowMs,
      SHORT_LIVED_EVICTION_WINDOW_MS,
      true
    )
    const evictions24h = countRecentEvictions(
      ledger.poolEvictions[node],
      nowMs,
      SHORT_LIVED_EVICTION_WINDOW_MS,
      false
    )
    const evictions72h = countRecentEvictions(
      ledger.poolEvictions[node],
      nowMs,
      EVICTION_RETENTION_MS,
      false
    )
    const clientDisconnects24h = countRecentTimestamps(
      ledger.clientDisconnects[node],
      nowMs,
      SHORT_LIVED_EVICTION_WINDOW_MS
    )
    const clientDisconnects72h = countRecentTimestamps(
      ledger.clientDisconnects[node],
      nowMs,
      EVICTION_RETENTION_MS
    )
    if (
      attempts <= 0 &&
      shortLivedEvictions24h < SHORT_LIVED_EVICTION_THRESHOLD &&
      evictions24h + clientDisconnects24h < DAILY_EVICTION_THRESHOLD &&
      clientDisconnects24h < ISOLATED_DISCONNECT_RETIRE_THRESHOLD
    ) {
      continue
    }
    const failureRate = attempts > 0 ? effectiveBad / attempts : 0
    const [lower, upperBound] = wilsonInterval(effectiveBad, attempts)
    scores.set(node, {
      tier: classify(
        dialCount,
        evictCount,
        lower,
        upperBound,
        recentFailures.has(node),
        recentEvictions7d.has(node),
        shortLivedEvictions24h,
        evictions24h,
        evictions72h,
        clientDisconnects24h,
        clientDisconnects72h
      ),
      failureRate,
      upperBound,
      attempts,
      failureEvents,
      evictions72h,
      evictions24h,
      shortLivedEvictions24h,
      clientDisconnects24h,
      clientDisconnects72h
    })
  }
  return scores
}

interface RankedEntry {
  readonly name: string
  readonly index: number
  /** 0 = proven（上界 ≤ 0.2%），1 = 准稳健（上界 ≤ 0.5%），2 = 未测/零失败或薄样本仅 1 次非强换偶发失败，3 = 已有更多失败或强换且上界 > 0.5%。 */
  readonly bucket: number
  readonly failureRate: number
  readonly upperBound: number
}

/** 是否属于准稳健档（Bucket 1）：非 `bad`、Wilson 95% 上界 ≤ `GOOD_MAX_FAILURE_RATE`、近 24 小时无短命强换、近 72 小时联合事故（强换 + 孤立断连）≤ `SOLID_MAX_EVICTIONS_72H` 且孤立真实断连 < `ISOLATED_DISCONNECT_RETIRE_THRESHOLD`。 */
export function isSolidEvidence(ev: NodeEvidence | undefined): boolean {
  const evictions72h = ev?.evictions72h ?? 0
  const disconnects72h = ev?.clientDisconnects72h ?? 0
  const shortLived24h = ev?.shortLivedEvictions24h ?? 0
  return (
    ev !== undefined &&
    ev.tier !== 'bad' &&
    ev.upperBound <= GOOD_MAX_FAILURE_RATE &&
    shortLived24h === 0 &&
    evictions72h + disconnects72h <= SOLID_MAX_EVICTIONS_72H &&
    disconnects72h < ISOLATED_DISCONNECT_RETIRE_THRESHOLD
  )
}

function stabilityBucket(ev: NodeEvidence | undefined): number {
  if (!ev) {
    return 2
  }
  if (ev.tier === 'proven') {
    return 0
  }
  if (isSolidEvidence(ev)) {
    return 1
  }
  const failureEvents = ev.failureEvents ?? Number.POSITIVE_INFINITY
  const evictions72h = ev.evictions72h ?? 0
  const shortLived24h = ev.shortLivedEvictions24h ?? 0
  const disconnects72h = ev.clientDisconnects72h ?? 0
  const isSingleDialBlip =
    evictions72h === 0 &&
    disconnects72h <= 1 &&
    failureEvents <= 1 &&
    ev.failureRate <= SINGLE_FAILURE_BUCKET2_MAX_RATE
  const isSingleLongLivedEviction =
    evictions72h === 1 &&
    shortLived24h === 0 &&
    disconnects72h === 0 &&
    failureEvents <= 2 &&
    ev.failureRate <= SINGLE_FAILURE_BUCKET2_MAX_RATE
  if (ev.failureRate === 0 || isSingleDialBlip || isSingleLongLivedEviction) {
    return 2
  }
  return 3
}

/** 是否属于可接受的优质/未测替补（Bucket 0/1/2 且非 bad），用于防止在位安全淘汰时拿劣化 Bucket 3 节点替换另一个劣化成员。 */
export function isHealthyReplacementEvidence(ev: NodeEvidence | undefined): boolean {
  return ev?.tier !== 'bad' && stabilityBucket(ev) <= 2
}

function compareRankedEntries(a: RankedEntry, b: RankedEntry): number {
  if (a.bucket !== b.bucket) {
    return a.bucket - b.bucket
  }
  if (a.bucket === 2) {
    return a.index - b.index
  }
  if ((a.bucket === 3 || a.bucket === 4) && a.failureRate !== b.failureRate) {
    return a.failureRate - b.failureRate
  }
  if (a.upperBound !== b.upperBound) {
    return a.upperBound - b.upperBound
  }
  return a.index - b.index
}

function orderByEvidenceInternal(
  names: readonly string[],
  evidence: ReadonlyMap<string, NodeEvidence>,
  excludeBad: boolean
): string[] {
  const entries: RankedEntry[] = []
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index]
    const ev = evidence.get(name)
    if (excludeBad && ev?.tier === 'bad') {
      continue
    }
    entries.push({
      name,
      index,
      bucket: ev?.tier === 'bad' ? 4 : stabilityBucket(ev),
      failureRate: ev?.failureRate ?? 0,
      upperBound: ev?.upperBound ?? 1
    })
  }
  entries.sort(compareRankedEntries)
  return entries.map((entry) => entry.name)
}

/**
 * 按稳定度证据重排座位候选（严格最稳优先、剔除 bad，统一以 Wilson 95% 上界衡量）：
 * 1. `proven`（7 天无真实故障强换、72h 零强换与零孤立真实断连，且上界 ≤ 0.2%，按上界由低到高）；
 * 2. 准稳健（上界 ≤ {@link GOOD_MAX_FAILURE_RATE}，统计学上已证伪为 bad，按上界由低到高）；
 * 3. 未测/零失败，或仅 1 次非强换偶发失败 / 72h 仅 1 次非短命强换且失败率 ≤ 2% 的薄样本节点（保持传入延迟序，避免单次偶发故障把新节点打沉到全部未测节点底部）；
 * 4. 已有多次失败、短命强换或 ≥ 2 次强换且上界 > 0.5% 的节点（按失败率与上界由低到高，排在未测节点之后）。
 */
export function rankByEvidence(
  names: readonly string[],
  evidence: ReadonlyMap<string, NodeEvidence>
): string[] {
  return orderByEvidenceInternal(names, evidence, true)
}

/** 与 {@link rankByEvidence} 同源排序，但保留 `bad` 节点在最末兜底（Bucket 4），供运行时替补与防撞散开确保永不死锁。 */
export function sortByEvidence(
  names: readonly string[],
  evidence: ReadonlyMap<string, NodeEvidence>
): string[] {
  return orderByEvidenceInternal(names, evidence, false)
}
