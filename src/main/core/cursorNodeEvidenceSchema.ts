// [INPUT] 无外部模块依赖（纯数据结构与反序列化校验）
// [OUTPUT] EVIDENCE_LEDGER_VERSION · NodeTally · DialBurstState · RouteHistoryEntry · RecentClientDisconnect · GroupLastRoute · ActivePoolPin · PendingConfirmedDead · PendingProbeEviction · ScanPosition · EvidenceLedger · emptyEvidenceLedger · parseEvidenceLedger
// [POS] 节点稳定度台账的数据结构、空台账构造与落盘反序列化校验（v21：新增内核体检超时记录 `headTimeouts` 与高危差节点速判并自动从近 21 天日志无损重算；保留 `disconnect diag` 免责回滚、纯时间戳 `poolEvictions`、全系统代理传输层宕机合并表 `outageEpisodes`、滞留老连接 `bornAtMs` 防双记与按组切叶历史 `routeHistory`），供 cursorNodeEvidenceCore、cursorNodeEvidenceEviction、cursorNodeEvidenceDisconnect、cursorNodeEvidenceRoute 与 cursorNodeEvidenceScore 共用。

export const EVIDENCE_LEDGER_VERSION = 21

export type NodeTally = [routed: number, failed: number, evictions: number]
export type DialBurstState = [bucket: number, count: number]
/** 分组切叶历史单条记录 `[生效时间戳, 订阅原名]`：仅在出口发生变化时追加，用于按连接出生时刻溯源真实建连节点。 */
export type RouteHistoryEntry = [atMs: number, leaf: string]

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
 * 未获真实业务故障佐证的纯探针强换：不预扣失败分、不写入 `poolEvictions`，仅挂 60 秒后验佐证窗；
 * 窗口内若本组出现真实客户端断连或该节点拨号失败，立即升格为真实故障强切（`tally[2] += 1`）并落入 `poolEvictions`；
 * 窗口过期仍零真实故障则静默清除，零污蔑。
 */
export interface PendingProbeEviction {
  readonly node: string
  readonly atMs: number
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
  /** 分组名 → 近 72 小时切叶历史（保留最晚一条早于 72h 的基线锚点，每组上限 64 条），供客户端断连按连接出生时刻回溯原建连节点。 */
  routeHistory: Record<string, RouteHistoryEntry[]>
  /** 连接 → 最近一次记账的失败时间，用来合并同一连接的重复失败行。 */
  recentFailures: Record<string, number>
  /** 订阅原名 → 当前 30 秒突发窗 `[窗号, 已记账拨号失败数]`，避免并发多端口把单次闪断放大几十倍。 */
  dialBurst: Record<string, DialBurstState>
  /** 分组名 → 当前已知的稳定池钉住起算节点与时间（重启后清空）。 */
  activePoolPins: Record<string, ActivePoolPin>
  /** 分组名 → 刚入账的 `confirmed dead` 强换暂存：用于跨增量扫描窗口识别 30 秒内同节点回钉的本机断网误报并回滚。 */
  pendingConfirmedDeads: Record<string, PendingConfirmedDead>
  /** 分组名 → 未佐证纯探针强换的 60 秒后验佐证窗：跨增量扫描保留，期间若收到真实断连/拨号失败即升格为真实故障强切（`tally[2] += 1`）并写入 `poolEvictions`。 */
  pendingProbeEvictions: Record<string, PendingProbeEviction>
  /** 订阅原名 → 最近一次真实拨号失败或客户端断连时间戳（毫秒），供强换发生时判断前 60 秒内是否已有真实业务故障佐证。 */
  lastNodeFailureAtMs: Record<string, number>
  /** 订阅原名 → 近 72 小时经真实业务故障佐证的稳定池强切时间戳列表（5 分钟去重，与孤立断连统一计入真实损失）。 */
  poolEvictions: Record<string, number[]>
  /** 订阅原名 → 近 72 小时经 ±60 秒跨节点波动免责及与强换 5 分钟联合去重后的单节点孤立真实客户端断连时间戳列表。 */
  clientDisconnects: Record<string, number[]>
  /** 订阅原名 → 近 72 小时全系统代理传输层大面积宕机波段或稳定池连续 3 轮探活死亡踢出时间戳列表（60 分钟双向幂等归并）。 */
  outageEpisodes: Record<string, number[]>
  /** 订阅原名 → 近 72 小时 mihomo 内核体检超时（`failed to get the second response`）时间戳列表（5 分钟去重），用于过滤长期反复超时抖动的差节点。 */
  headTimeouts: Record<string, number[]>
  /** 近 2 分钟内的原始客户端断连节点滑动窗，用于跨增量扫描识别 ±60 秒跨节点群体波动并回溯免责。 */
  recentClientDisconnects: RecentClientDisconnect[]
  /** 最近一次内核启动时间戳（毫秒）：之后 60 秒内的失败与强换属于重启冲击，不记到节点头上。 */
  lastStartupAtMs: number
  /** 最近一次本机 IPv4 路由中断时间戳（毫秒）：之后 30 秒内的滞后超时与强换属于断网恢复余波，不记到节点头上。 */
  lastLocalNetworkDownAtMs: number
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
    routeHistory: {},
    recentFailures: {},
    dialBurst: {},
    activePoolPins: {},
    pendingConfirmedDeads: {},
    pendingProbeEvictions: {},
    lastNodeFailureAtMs: {},
    poolEvictions: {},
    clientDisconnects: {},
    outageEpisodes: {},
    headTimeouts: {},
    recentClientDisconnects: [],
    lastStartupAtMs: 0,
    lastLocalNetworkDownAtMs: 0,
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
  (value.escalated === undefined || typeof value.escalated === 'boolean')

const isRoute = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.leaf === 'string' &&
  isCount(value.atMs) &&
  (value.switchedAtMs === undefined || isCount(value.switchedAtMs))

const isRouteHistoryEntry = (value: unknown): value is RouteHistoryEntry =>
  Array.isArray(value) &&
  value.length === 2 &&
  isCount(value[0]) &&
  typeof value[1] === 'string' &&
  value[1].length > 0

const isRouteHistoryList = (value: unknown): value is RouteHistoryEntry[] =>
  Array.isArray(value) && value.every(isRouteHistoryEntry)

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
    routeHistory,
    recentFailures,
    dialBurst,
    activePoolPins,
    pendingConfirmedDeads,
    pendingProbeEvictions,
    lastNodeFailureAtMs,
    poolEvictions,
    clientDisconnects,
    outageEpisodes,
    headTimeouts,
    recentClientDisconnects,
    lastStartupAtMs,
    lastLocalNetworkDownAtMs,
    watermarkMs,
    scanned
  } = value
  const valid =
    isRecord(days) &&
    Object.values(days).every((nodes) => isRecord(nodes) && Object.values(nodes).every(isTally)) &&
    isRecord(lastRoute) &&
    Object.values(lastRoute).every(isRoute) &&
    isRecord(routeHistory) &&
    Object.values(routeHistory).every(isRouteHistoryList) &&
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
    Object.values(poolEvictions).every(isTimestampList) &&
    isRecord(clientDisconnects) &&
    Object.values(clientDisconnects).every(isTimestampList) &&
    isRecord(outageEpisodes) &&
    Object.values(outageEpisodes).every(isTimestampList) &&
    isRecord(headTimeouts) &&
    Object.values(headTimeouts).every(isTimestampList) &&
    Array.isArray(recentClientDisconnects) &&
    recentClientDisconnects.every(isRecentClientDisconnect) &&
    isCount(lastStartupAtMs) &&
    isCount(lastLocalNetworkDownAtMs) &&
    isCount(watermarkMs) &&
    isRecord(scanned) &&
    Object.values(scanned).every(isScanPosition)
  return valid ? (value as unknown as EvidenceLedger) : undefined
}
