// [INPUT] 无外部模块依赖（纯数据结构与反序列化校验）
// [OUTPUT] EVIDENCE_LEDGER_VERSION · NodeTally · DialBurstState · PoolEvictionRecord · RecentClientDisconnect · GroupLastRoute · ActivePoolPin · PendingConfirmedDead · PendingProbeEviction · ScanPosition · EvidenceLedger · emptyEvidenceLedger · parseEvidenceLedger
// [POS] 节点稳定度台账的数据结构、空台账构造与落盘反序列化校验（v15：区分真实业务故障佐证强换与未佐证纯探针强换，短命探针警戒仅用于 24 小时短命连死熔断），供 cursorNodeEvidenceCore、cursorNodeEvidenceEviction、cursorNodeEvidenceDisconnect 与 cursorNodeEvidenceScore 共用。

export const EVIDENCE_LEDGER_VERSION = 15

export type NodeTally = [routed: number, failed: number, evictions: number]
export type DialBurstState = [bucket: number, count: number]
export type PoolEvictionRecord = [atMs: number, shortLived: 0 | 1]

export interface RecentClientDisconnect {
  readonly node: string
  readonly atMs: number
}

/** 单分组最近一次成功路由记录；发生切叶时顺带记录 `switchedAtMs`，用于在 60 秒站稳期内静默丢弃滞后到达的旧流超时。 */
export interface GroupLastRoute {
  readonly leaf: string
  readonly atMs: number
  readonly switchedAtMs?: number
}

export interface ActivePoolPin {
  readonly node: string
  readonly atMs: number
}

/** 刚记账的 `confirmed dead` 强换，30 秒内若同节点直接回钉且期间无切走，则撤销误报。 */
export interface PendingConfirmedDead {
  readonly node: string
  readonly atMs: number
  readonly previousPinAtMs?: number
}

/**
 * 未获真实业务故障佐证的纯探针强换：先按 1x 轻权记入 `tally[1]` 并挂 60 秒后验佐证窗（不计入 `poolEvictions`）；
 * 窗口内若本组出现真实客户端断连或该节点拨号失败，立即补升为 10x（`tally[1] -= 1, tally[2] += 1`）并按原 `shortLived` 落入 `poolEvictions`。
 */
export interface PendingProbeEviction {
  readonly node: string
  readonly atMs: number
  readonly shortLived: 0 | 1
  escalated?: boolean
}

/** 一份日志已经读到哪里，以及读它时文件开头长什么样。 */
export interface ScanPosition {
  /** 已消费的字节数，只落在换行之后。 */
  offset: number
  /** 文件开头的指纹：日志被从头部裁剪后开头必然不同，此时 offset 指向的已是别的内容，不能再信。 */
  head: string
}

export interface EvidenceLedger {
  readonly version: typeof EVIDENCE_LEDGER_VERSION
  /** UTC 日期 → 订阅原名 → [成功路由数, 拨号/断连失败数, 稳定池强换次数]。 */
  days: Record<string, Record<string, NodeTally>>
  /** 分组名 → 它最近一次成功路由的节点、时间与最近切叶时间，失败与客户端断连归属各分组独立隔离。 */
  lastRoute: Record<string, GroupLastRoute>
  /** 连接 → 最近一次记账的失败时间，用来合并同一连接的重复失败行。 */
  recentFailures: Record<string, number>
  /** 订阅原名 → 当前 30 秒突发窗 `[窗号, 已记账拨号失败数]`，避免并发多端口把单次闪断放大几十倍。 */
  dialBurst: Record<string, DialBurstState>
  /** 分组名 → 当前已知的稳定池钉住起算节点与时间（重启后清空，缺配对时不误判短命）。 */
  activePoolPins: Record<string, ActivePoolPin>
  /** 分组名 → 刚入账的 `confirmed dead` 强换暂存：用于跨增量扫描窗口识别 30 秒内同节点回钉的本机断网误报并回滚。 */
  pendingConfirmedDeads: Record<string, PendingConfirmedDead>
  /** 分组名 → 未佐证纯探针强换的 60 秒后验佐证窗：跨增量扫描保留，期间若收到真实断连/拨号失败即从 1x 升级为 10x 并正式写入 `poolEvictions`。 */
  pendingProbeEvictions: Record<string, PendingProbeEviction>
  /** 订阅原名 → 最近一次真实拨号失败或客户端断连时间戳（毫秒），供强换发生时判断前 60 秒内是否已有真实业务故障佐证。 */
  lastNodeFailureAtMs: Record<string, number>
  /** 订阅原名 → 近 72 小时经真实业务故障佐证的稳定池强换记录 `[毫秒时间戳, 是否短命(0|1)]`（5 分钟去重，供实损评分、72h 稳健档与淘汰判定）。 */
  poolEvictions: Record<string, PoolEvictionRecord[]>
  /** 订阅原名 → 近 24 小时未获真实故障佐证的短命（<45 分钟）探针死亡时间戳列表（5 分钟去重，仅用于 24h 短命连死熔断，不污染 72h 实损强换计数）。 */
  shortLivedProbeEvictions: Record<string, number[]>
  /** 订阅原名 → 近 72 小时经 ±60 秒跨节点波动免责及与强换 5 分钟联合去重后的单节点孤立真实客户端断连时间戳列表。 */
  clientDisconnects: Record<string, number[]>
  /** 近 2 分钟内的原始客户端断连节点滑动窗，用于跨增量扫描识别 ±60 秒跨节点群体波动并回溯免责。 */
  recentClientDisconnects: RecentClientDisconnect[]
  /** 最近一次内核启动时间戳（毫秒）：之后 60 秒内的失败属于重启冲击，不记到节点头上。 */
  lastStartupAtMs: number
  /** 已入账事件的最晚时间戳（毫秒）：不晚于它的事件都记过账，重读日志时据此跳过。 */
  watermarkMs: number
  /** 日志文件名 → 读取位置。 */
  scanned: Record<string, ScanPosition>
}

export function emptyEvidenceLedger(): EvidenceLedger {
  return {
    version: EVIDENCE_LEDGER_VERSION,
    days: {},
    lastRoute: {},
    recentFailures: {},
    dialBurst: {},
    activePoolPins: {},
    pendingConfirmedDeads: {},
    pendingProbeEvictions: {},
    lastNodeFailureAtMs: {},
    poolEvictions: {},
    shortLivedProbeEvictions: {},
    clientDisconnects: {},
    recentClientDisconnects: [],
    lastStartupAtMs: 0,
    watermarkMs: 0,
    scanned: {}
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isTally = (value: unknown): value is NodeTally =>
  Array.isArray(value) && value.length === 3 && value.every(isCount)

const isPair = (value: unknown): value is DialBurstState =>
  Array.isArray(value) && value.length === 2 && value.every(isCount)

const isEvictionRecord = (value: unknown): value is PoolEvictionRecord =>
  Array.isArray(value) &&
  value.length === 2 &&
  isCount(value[0]) &&
  (value[1] === 0 || value[1] === 1)

const isEvictionRecordList = (value: unknown): value is PoolEvictionRecord[] =>
  Array.isArray(value) && value.every(isEvictionRecord)

const isTimestampList = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every(isCount)

const isRecentClientDisconnect = (value: unknown): value is RecentClientDisconnect =>
  isRecord(value) && typeof value.node === 'string' && isCount(value.atMs)

const isActivePoolPin = (value: unknown): boolean =>
  isRecord(value) && typeof value.node === 'string' && isCount(value.atMs)

const isPendingConfirmedDead = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.node === 'string' &&
  isCount(value.atMs) &&
  (value.previousPinAtMs === undefined || isCount(value.previousPinAtMs))

const isPendingProbeEviction = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.node === 'string' &&
  isCount(value.atMs) &&
  (value.shortLived === 0 || value.shortLived === 1) &&
  (value.escalated === undefined || typeof value.escalated === 'boolean')

const isRoute = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.leaf === 'string' &&
  isCount(value.atMs) &&
  (value.switchedAtMs === undefined || isCount(value.switchedAtMs))

const isScanPosition = (value: unknown): value is ScanPosition =>
  isRecord(value) && isCount(value.offset) && typeof value.head === 'string'

/** 落盘内容可能被截断或来自别的版本：任何一处对不上就整份当作没有，由日志重新回填。 */
export function parseEvidenceLedger(value: unknown): EvidenceLedger | undefined {
  if (!isRecord(value) || value.version !== EVIDENCE_LEDGER_VERSION) {
    return undefined
  }
  const {
    days,
    lastRoute,
    recentFailures,
    dialBurst,
    activePoolPins,
    pendingConfirmedDeads,
    pendingProbeEvictions,
    lastNodeFailureAtMs,
    poolEvictions,
    shortLivedProbeEvictions,
    clientDisconnects,
    recentClientDisconnects,
    lastStartupAtMs,
    watermarkMs,
    scanned
  } = value
  const valid =
    isRecord(days) &&
    Object.values(days).every((nodes) => isRecord(nodes) && Object.values(nodes).every(isTally)) &&
    isRecord(lastRoute) &&
    Object.values(lastRoute).every(isRoute) &&
    isRecord(recentFailures) &&
    Object.values(recentFailures).every(isCount) &&
    isRecord(dialBurst) &&
    Object.values(dialBurst).every(isPair) &&
    isRecord(activePoolPins) &&
    Object.values(activePoolPins).every(isActivePoolPin) &&
    isRecord(pendingConfirmedDeads) &&
    Object.values(pendingConfirmedDeads).every(isPendingConfirmedDead) &&
    isRecord(pendingProbeEvictions) &&
    Object.values(pendingProbeEvictions).every(isPendingProbeEviction) &&
    isRecord(lastNodeFailureAtMs) &&
    Object.values(lastNodeFailureAtMs).every(isCount) &&
    isRecord(poolEvictions) &&
    Object.values(poolEvictions).every(isEvictionRecordList) &&
    isRecord(shortLivedProbeEvictions) &&
    Object.values(shortLivedProbeEvictions).every(isTimestampList) &&
    isRecord(clientDisconnects) &&
    Object.values(clientDisconnects).every(isTimestampList) &&
    Array.isArray(recentClientDisconnects) &&
    recentClientDisconnects.every(isRecentClientDisconnect) &&
    isCount(lastStartupAtMs) &&
    isCount(watermarkMs) &&
    isRecord(scanned) &&
    Object.values(scanned).every(isScanPosition)
  return valid ? (value as unknown as EvidenceLedger) : undefined
}
