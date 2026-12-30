// [INPUT] cursorNodeEvidenceSchema::EvidenceLedger (POS: 节点稳定度台账的数据结构)
// [OUTPUT] EvidenceTier · NodeEvidence · BAD_RECENT_DAYS · PROVEN_EVICTION_COOLDOWN_DAYS · EVICTION_FAILURE_WEIGHT · MIN_EVICTION_EVENTS_FOR_BAD · BAD_HIGH_RISK_LOWER_BOUND · BAD_SMALL_SAMPLE_MIN_ATTEMPTS · BAD_EXTREME_RATE_MIN_ATTEMPTS · BAD_EXTREME_FAILURE_RATE · MAX_HEALTHY_HEAD_TIMEOUTS_72H · VERIFIED_ZERO_LOSS_MIN_ATTEMPTS · VERIFIED_ZERO_LOSS_MAX_UPPER_BOUND · LOSS_WINDOW_24H_MS · BAD_LOSS_THRESHOLD_24H · BAD_LOSS_THRESHOLD_72H · BAD_OUTAGE_THRESHOLD_24H · BAD_OUTAGE_THRESHOLD_72H · SOLID_MAX_LOSSES_72H · EVICTION_RETENTION_MS · GOOD_MAX_FAILURE_RATE · SINGLE_FAILURE_BUCKET2_MAX_RATE · hasActiveBurstBan · isOutageDegradedEvidence · scoreNodeEvidence · isSolidEvidence · isHealthyReplacementEvidence · rankByEvidence · sortByEvidence
// [POS] 节点稳定度台账的双尺度评分与排序纯逻辑（零 IO、零时钟）：
//       1) 长期口碑与高危速判：真实故障强切按 10x 权重并入半衰期 7 天 95% Wilson 区间连续排序（`proven` / 准稳健档均允许 72h 体检超时 ≤ 3，实战 ≥ 200 次零实损且上界 ≤ 1% 劳模晋升准稳健档；高危强切［≥2 次独立拨号 + 1 次强切且下界 ≥ 3%］、0 成功全败［≥3 次］与同维 ≥2 次独立事件的极端失败率［≥15%］硬判 `bad`，单次偶发事故绝不误杀）；
//       2) 双维独立熔断与足额冷静期：业务实损与全系统传输宕机波段各自独立判级绝不跨维相加，任一维度 24h ≥ 2 次（带 24h 最低冷静锁）或 72h ≥ 3 次硬判 `bad`，单次宕机波段或 72h 体检超时 > 3 即降入 Bucket 3 禁入健康档。

import type { EvidenceLedger } from './cursorNodeEvidenceSchema'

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

/** 高危速判 `bad` 的 95% Wilson 下界红线（3%）：发生真实强切且伴随故障事件使下界 ≥ 3% 时立刻判 `bad` 清退（防 12%–45% 差节点赖在池里）。 */
export const BAD_HIGH_RISK_LOWER_BOUND = 0.03

/** 小样本全败速判 `bad` 的最低尝试数（≥ 3 次全失败且零成功路由，直接禁入）。 */
export const BAD_SMALL_SAMPLE_MIN_ATTEMPTS = 3

/** 极端高失败率速判 `bad` 的样本与失败率门槛（≥ 10 次暴露且加权失败率 ≥ 15% 且 ≥ 2 次独立故障事件）。 */
export const BAD_EXTREME_RATE_MIN_ATTEMPTS = 10
export const BAD_EXTREME_FAILURE_RATE = 0.15

/** 近 72 小时内核体检超时（`failed to get the second response`）允许保留在健康候选档的上限；超过即降入 Bucket 3 禁入健康档。 */
export const MAX_HEALTHY_HEAD_TIMEOUTS_72H = 3

/** 实战零实损劳模升入 Bucket 1 的最低暴露与上界门槛（≥200 次路由、72h 零实损零宕机、上界 ≤ 1%），优先于未测盲抽节点。 */
export const VERIFIED_ZERO_LOSS_MIN_ATTEMPTS = 200
export const VERIFIED_ZERO_LOSS_MAX_UPPER_BOUND = 0.01

/** 滚动 24 小时高频真实损失统计窗。 */
export const LOSS_WINDOW_24H_MS = DAY_MS

/** 滚动 24 小时累计真实损失（真实故障强切 + 孤立真实断连）达到该次数即判 `bad`（立刻无损疏散 + 淘汰出池 + 72h 禁入）。 */
export const BAD_LOSS_THRESHOLD_24H = 2

/** 滚动 72 小时累计真实损失达到该次数即判 `bad`（既不误杀稳跑 60 小时的偶发劳模，又零豁免拦截 3 天连断 3 次的老节点）。 */
export const BAD_LOSS_THRESHOLD_72H = 3

/** 24 小时内全系统代理传输层宕机波段或稳定池连死 3 轮踢出达到该次数即判 `bad`（与业务实损独立判级，不跨维相加）。 */
export const BAD_OUTAGE_THRESHOLD_24H = 2

/** 72 小时内全系统代理传输层宕机波段或稳定池连死 3 轮踢出达到该次数即判 `bad`。 */
export const BAD_OUTAGE_THRESHOLD_72H = 3

/** 准稳健档（Bucket 1）允许的近 72 小时真实损失上限（最多容忍 1 次偶发，2 次退让给零损/单损候选）。 */
export const SOLID_MAX_LOSSES_72H = 1

/** 滚动 72 小时真实损失统计保留窗（单次偶发不误杀为 `bad`；`proven` 金牌另有 7 天强换冷却窗）。 */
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
  /** 滚动 72 小时内真实故障强切次数。 */
  readonly evictions72h?: number
  /** 滚动 24 小时内真实故障强切次数。 */
  readonly evictions24h?: number
  /** 滚动 24 小时内经跨节点波动免责与强换联合去重后的单节点孤立真实客户端断连次数。 */
  readonly clientDisconnects24h?: number
  /** 滚动 72 小时内经跨节点波动免责与强换联合去重后的单节点孤立真实客户端断连次数。 */
  readonly clientDisconnects72h?: number
  /** 滚动 24 小时内全系统代理传输层宕机波段或稳定池 3 轮探活死亡踢出次数。 */
  readonly outages24h?: number
  /** 滚动 72 小时内全系统代理传输层宕机波段或稳定池 3 轮探活死亡踢出次数。 */
  readonly outages72h?: number
  /** 滚动 72 小时内 mihomo 内核体检超时（`failed to get the second response`）去重次数。 */
  readonly headTimeouts72h?: number
  /** 仅当全系统代理传输层宕机维度本身触发 `bad`（24h 频发冷静期或 72h ≥ 3 次）时置 true，供非 Cursor 分组精准共享绕行，避免与纯 Cursor 长流实损串台。 */
  readonly outageBad?: boolean
}

/** 节点是否因全系统代理传输层宕机维度达到 `bad`（独立于 Cursor 业务长流断连）。 */
export function isOutageDegradedEvidence(ev: NodeEvidence | undefined): boolean {
  return ev?.outageBad === true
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

function collectRecentTimestamps(
  timestamps: readonly number[] | undefined,
  nowMs: number,
  windowMs: number
): number[] {
  if (!timestamps || timestamps.length === 0) {
    return []
  }
  const kept: number[] = []
  for (const atMs of timestamps) {
    const age = nowMs - atMs
    if (age >= -FUTURE_TOLERANCE_MS && age <= windowMs) {
      kept.push(atMs)
    }
  }
  return kept
}

/**
 * 统一 24 小时频发触发后的最小冷静期判定：
 * 若近 72 小时内存在任意一对间隔 `t_j - t_i <= 24h` 的同类事故，则自触发事故 `t_j` 起必须足额冷静满 24 小时（`nowMs - t_j <= 24h`），
 * 彻底消除「两次事故间隔 17h/23h 导致仅冷静 6h/1h 就提前假释」的滑动窗悬崖；单次偶发与间隔 >24h 的偶发事件恒为 false。
 */
export function hasActiveBurstBan(
  timestamps: readonly number[] | undefined,
  nowMs: number,
  threshold24h: number = BAD_LOSS_THRESHOLD_24H
): boolean {
  if (!timestamps || timestamps.length < threshold24h) {
    return false
  }
  const recent72h = collectRecentTimestamps(timestamps, nowMs, EVICTION_RETENTION_MS).sort(
    (a, b) => a - b
  )
  if (recent72h.length < threshold24h) {
    return false
  }
  const span = threshold24h - 1
  for (let i = span; i < recent72h.length; i += 1) {
    const triggeredAt = recent72h[i]
    const firstInBurst = recent72h[i - span]
    if (
      triggeredAt - firstInBurst <= LOSS_WINDOW_24H_MS &&
      nowMs - triggeredAt <= LOSS_WINDOW_24H_MS
    ) {
      return true
    }
  }
  return false
}

function classify(
  ok: number,
  attempts: number,
  failureRate: number,
  rawDialEvents: number,
  rawEvictionEvents: number,
  lower: number,
  upper: number,
  hasRecentFailure: boolean,
  hasRecentEviction7d: boolean,
  businessBurstBanned: boolean,
  losses72h: number,
  outageBurstBanned: boolean,
  outages72h: number,
  headTimeouts72h: number
): EvidenceTier {
  // 业务实损与传输层宕机波段各自独立触发阈值，绝不跨维相加防同事故双记；
  // 任一维度命中 24h 频发冷静期、72h ≥ 3 次、常规 95% 置信度确认劣于 0.5%，
  // 或出现真实强切+≥2 次独立拨号失败且下界 ≥ 3%、小样本全败（≥3 次零成功）、同维≥2 次独立事件且极端高失败率（≥15%）一律硬判 bad。
  const totalFailureEvents = rawDialEvents + rawEvictionEvents
  const meetsBadEventCount =
    rawEvictionEvents >= MIN_EVICTION_EVENTS_FOR_BAD || rawDialEvents >= MIN_FAILURES_FOR_BAD
  const highRiskEvicted =
    rawEvictionEvents >= 1 && rawDialEvents >= 2 && lower >= BAD_HIGH_RISK_LOWER_BOUND
  const smallSampleAllFailed =
    ok === 0 && attempts >= BAD_SMALL_SAMPLE_MIN_ATTEMPTS && totalFailureEvents >= 1
  const extremeFailureRate =
    attempts >= BAD_EXTREME_RATE_MIN_ATTEMPTS &&
    failureRate >= BAD_EXTREME_FAILURE_RATE &&
    (rawDialEvents >= 2 || rawEvictionEvents >= 2)
  if (
    businessBurstBanned ||
    losses72h >= BAD_LOSS_THRESHOLD_72H ||
    outageBurstBanned ||
    outages72h >= BAD_OUTAGE_THRESHOLD_72H ||
    (hasRecentFailure &&
      ((meetsBadEventCount && lower >= BAD_MIN_FAILURE_RATE) ||
        highRiskEvicted ||
        smallSampleAllFailed ||
        extremeFailureRate))
  ) {
    return 'bad'
  }
  return !hasRecentEviction7d &&
    losses72h === 0 &&
    outages72h === 0 &&
    headTimeouts72h <= MAX_HEALTHY_HEAD_TIMEOUTS_72H &&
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
    ...Object.keys(ledger.clientDisconnects),
    ...Object.keys(ledger.outageEpisodes),
    ...Object.keys(ledger.headTimeouts ?? {})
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
    const poolEvictionTimestamps = ledger.poolEvictions[node]
    const disconnectTimestamps = ledger.clientDisconnects[node]
    const outageTimestamps = ledger.outageEpisodes[node]
    const evictions24h = countRecentTimestamps(poolEvictionTimestamps, nowMs, LOSS_WINDOW_24H_MS)
    const evictions72h = countRecentTimestamps(poolEvictionTimestamps, nowMs, EVICTION_RETENTION_MS)
    const clientDisconnects24h = countRecentTimestamps(
      disconnectTimestamps,
      nowMs,
      LOSS_WINDOW_24H_MS
    )
    const clientDisconnects72h = countRecentTimestamps(
      disconnectTimestamps,
      nowMs,
      EVICTION_RETENTION_MS
    )
    const outages24h = countRecentTimestamps(outageTimestamps, nowMs, LOSS_WINDOW_24H_MS)
    const outages72h = countRecentTimestamps(outageTimestamps, nowMs, EVICTION_RETENTION_MS)
    const headTimeouts72h = countRecentTimestamps(
      ledger.headTimeouts?.[node],
      nowMs,
      EVICTION_RETENTION_MS
    )
    const losses72h = evictions72h + clientDisconnects72h
    const businessTimestamps =
      poolEvictionTimestamps || disconnectTimestamps
        ? [...(poolEvictionTimestamps ?? []), ...(disconnectTimestamps ?? [])]
        : undefined
    const businessBurstBanned = hasActiveBurstBan(businessTimestamps, nowMs, BAD_LOSS_THRESHOLD_24H)
    const outageBurstBanned = hasActiveBurstBan(outageTimestamps, nowMs, BAD_OUTAGE_THRESHOLD_24H)
    if (
      attempts <= 0 &&
      !businessBurstBanned &&
      losses72h < BAD_LOSS_THRESHOLD_72H &&
      outages72h <= 0 &&
      headTimeouts72h <= 0
    ) {
      continue
    }
    const outageBad = outageBurstBanned || outages72h >= BAD_OUTAGE_THRESHOLD_72H
    const failureRate = attempts > 0 ? effectiveBad / attempts : 0
    const [lower, upperBound] = wilsonInterval(effectiveBad, attempts)
    scores.set(node, {
      tier: classify(
        ok,
        attempts,
        failureRate,
        dialCount,
        evictCount,
        lower,
        upperBound,
        recentFailures.has(node),
        recentEvictions7d.has(node),
        businessBurstBanned,
        losses72h,
        outageBurstBanned,
        outages72h,
        headTimeouts72h
      ),
      failureRate,
      upperBound,
      attempts,
      failureEvents,
      evictions72h,
      evictions24h,
      clientDisconnects24h,
      clientDisconnects72h,
      outages24h,
      outages72h,
      ...(headTimeouts72h > 0 ? { headTimeouts72h } : {}),
      ...(outageBad ? { outageBad: true } : {})
    })
  }
  return scores
}

interface RankedEntry {
  readonly name: string
  readonly index: number
  /** 0 = proven（上界 ≤ 0.2%），1 = 准稳健（上界 ≤ 0.5% 且零宕机波段），2 = 未测/零失败或薄样本仅 1 次非强换偶发失败，3 = 有宕机波段、多次失败或 ≥ 2 次实损。 */
  readonly bucket: number
  readonly failureRate: number
  readonly upperBound: number
}

/** 是否属于准稳健档（Bucket 1）：非 `bad`、零宕机波段、近 72h 体检超时 ≤ 3，且满足常规上界 ≤ 0.5%（实损 ≤ 1）或 ≥ 200 次实战零实损且上界 ≤ 1%。 */
export function isSolidEvidence(ev: NodeEvidence | undefined): boolean {
  if (
    !ev ||
    ev.tier === 'bad' ||
    (ev.outages72h ?? 0) > 0 ||
    (ev.headTimeouts72h ?? 0) > MAX_HEALTHY_HEAD_TIMEOUTS_72H
  ) {
    return false
  }
  const losses72h = (ev.evictions72h ?? 0) + (ev.clientDisconnects72h ?? 0)
  if (ev.upperBound <= GOOD_MAX_FAILURE_RATE && losses72h <= SOLID_MAX_LOSSES_72H) {
    return true
  }
  return (
    ev.attempts >= VERIFIED_ZERO_LOSS_MIN_ATTEMPTS &&
    losses72h === 0 &&
    ev.upperBound <= VERIFIED_ZERO_LOSS_MAX_UPPER_BOUND
  )
}

function stabilityBucket(ev: NodeEvidence | undefined): number {
  if (!ev) {
    return 2
  }
  if (ev.tier === 'proven') {
    return 0
  }
  if ((ev.outages72h ?? 0) > 0 || (ev.headTimeouts72h ?? 0) > MAX_HEALTHY_HEAD_TIMEOUTS_72H) {
    return 3
  }
  if (isSolidEvidence(ev)) {
    return 1
  }
  const failureEvents = ev.failureEvents ?? Number.POSITIVE_INFINITY
  const evictions72h = ev.evictions72h ?? 0
  const disconnects72h = ev.clientDisconnects72h ?? 0
  const isSingleDialBlip =
    evictions72h === 0 &&
    disconnects72h <= 1 &&
    failureEvents <= 1 &&
    ev.failureRate <= SINGLE_FAILURE_BUCKET2_MAX_RATE
  const isSingleEviction =
    evictions72h === 1 &&
    disconnects72h === 0 &&
    failureEvents <= 2 &&
    ev.failureRate <= SINGLE_FAILURE_BUCKET2_MAX_RATE
  if (ev.failureRate === 0 || isSingleDialBlip || isSingleEviction) {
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
