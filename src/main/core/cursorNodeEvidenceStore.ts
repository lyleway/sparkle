// [INPUT] dataDir()/cursor-node-evidence.json · logDir()/core-*.log (mihomo 核心日志) · logDir()/app-*.log (Sparkle 稳定池钉住与强换日志) ·
//         dirname(dataDir())/Cursor*/logs/*/window*/exthost/anysphere.cursor-agent-host/Cursor Agent Host.*.log (Cursor 客户端传输断连日志) ·
//         dirname(dataDir())/Cursor*/molten/logs/molten.log* 与其引用的 `agent-host-daemon/daemon.log` (Cursor 3.34+ Molten 引擎与恢复续聊传输断连日志) ·
//         utils/dirs::dataDir/logDir ·
//         cursorClientLogDiscovery::discoverCursorClientLogs/readLogFileHead/readLogFileChunkedLines/ColdSessionCacheEntry/LogSourceFile/MoltenDaemonCacheEntry (POS: Cursor 客户端热日志枚举、冷会话缓存与安全分块续读) ·
//         cursorH2CloseDiag::readCursorH2CloseDiag/resolveRealHomeDir/CursorH2CloseDiagIndex (POS: 可选 HTTP/2 关流诊断协议层佐证与真实用户家目录解析) ·
//         cursorNodeEvidenceParse::parseCursorLogLine/parseCursorAppLogLine/CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceRoute::getGroupLastSwitchAtMs (POS: 分组最近切叶时间只读查询) ·
//         cursorNodeEvidenceCore (POS: 节点稳定度台账的纯逻辑) ·
//         cursorPoolNodeLossCore::buildCursorNodeLossSummaries (POS: 近 72h Cursor 真实损失记录纯汇总) ·
//         proxyTransportOutageCore::createProxyTransportOutageTracker/ProxyEndpointIndex (POS: 代理端点精确索引与传输层宕机波段追踪器)
// [OUTPUT] LogSourceFile · listCursorClientLogs · scanLogFile · readLogFileTailInit · setCursorEvidenceEndpointIndex · getCursorEvidenceEndpointIndex · registerCursorEvidenceEndpointIndexLoader · recordLiveProxyOutageEpisode · warmCursorNodeEvidenceCache · refreshCursorNodeEvidence · getCachedCursorNodeEvidence · getCachedCursorNodeLosses · getCachedGroupLastSwitchAtMs
// [POS] 节点稳定度台账的 IO：增量读取 mihomo 核心日志、Cursor 客户端 `Cursor Agent Host.*.log`、`molten/logs/molten.log*`、其派生的 `agent-host-daemon/daemon.log` 与 Sparkle `app-*.log` 中的稳定池钉住起算与强制换出记录（在存在未读客户端日志时可选加载 `h2-close-diag.jsonl` 佐证活跃 TCP FIN 强拆），
// 合并按时间排序后并入台账并落盘，给出每个节点的稳定度证据。
// 首次运行会回填现存核心日志与近 21 天活跃 Cursor 客户端日志，之后每次只读各文件新增的完整行。
// 台账内存为准、写穿到磁盘，重启后接着上次的读取位置继续；文件缺失、损坏或不可读都按「没有证据」处理，永不抛出。
//
// 为什么读取位置要连同文件开头一起记，并在读完后复核开头：内核运行期间日志服务会从头部原地裁剪核心日志（文件不换、仍在增长），
// 字节位置随之错位；若裁剪恰在分块读取中途发生，未校验就提交会混入撕裂数据。读完后复核开头一致才提交本文件事件，
// 发现中途被裁剪则按新开头重读一次，重读到的旧行由台账的时间水位线滤掉，保证幂等且零撕裂提交。

import { open, readdir, readFile, rename, stat, writeFile } from 'fs/promises'
import path from 'path'
import { dataDir, logDir } from '../utils/dirs'
import {
  discoverCursorClientLogs,
  readLogFileChunkedLines,
  readLogFileHead,
  type ColdSessionCacheEntry,
  type LogSourceFile,
  type MoltenDaemonCacheEntry
} from './cursorClientLogDiscovery'
import {
  readCursorH2CloseDiag,
  resolveRealHomeDir,
  type CursorH2CloseDiagIndex
} from './cursorH2CloseDiag'
import {
  emptyEvidenceLedger,
  openEventWindow,
  parseEvidenceLedger,
  pruneEvidenceLedger,
  recordCursorLogEvent,
  recordOutageEpisode,
  scoreNodeEvidence,
  type CoreCoverageSpan,
  type EvidenceLedger,
  type NodeEvidence,
  type ScanPosition
} from './cursorNodeEvidenceCore'
import {
  parseCursorAppLogLine,
  parseCursorLogLine,
  type CursorLogEvent
} from './cursorNodeEvidenceParse'
import { getGroupLastSwitchAtMs } from './cursorNodeEvidenceRoute'
import { buildCursorNodeLossSummaries } from './cursorPoolNodeLossCore'
import {
  createProxyTransportOutageTracker,
  type ProxyEndpointIndex
} from './proxyTransportOutageCore'

export type { LogSourceFile }

const LEDGER_FILENAME = 'cursor-node-evidence.json'
const CORE_LOG_NAME = /^core-.*\.log$/
const APP_LOG_NAME = /^app-.*\.log$/
const CLIENT_LOG_MAX_AGE_MS = 21 * 24 * 60 * 60_000
/** 稳定池强换事件同时计入 21 天长期 Wilson 台账与 72 小时真实损失熔断，扫描近 21 天内更新过的 app-*.log 即可完整覆盖。 */
const APP_LOG_MAX_AGE_MS = CLIENT_LOG_MAX_AGE_MS

const EVENT_KIND_ORDER: Readonly<Record<CursorLogEvent['kind'], number>> = {
  startup: 0,
  'local-network-down': 0,
  route: 1,
  failure: 2,
  'transport-dial-failure': 2,
  'head-timeout': 2,
  'client-disconnect': 3,
  'pool-pin': 4,
  'pool-eviction': 5,
  'pool-dead-eviction': 5,
  'pool-disconnect-diag': 5
}

/** 首次访问时从磁盘载入，之后以内存为准。 */
let current: Promise<EvidenceLedger> | undefined
/** 最近一次已载入的内存台账快照：供 UI 零磁盘读取，绝不触发扫盘。 */
let cachedLedger: EvidenceLedger | undefined
/** 写盘串行化：重叠的写入会交错出损坏的 JSON；排队后最后一次快照即最终内容。 */
let persisting: Promise<void> = Promise.resolve()
let refreshing: Promise<ReadonlyMap<string, NodeEvidence>> | undefined
/** 活跃订阅的代理端点精确反查索引（由 `factory`、`proxyTransportHealthBus` 与稳定池目录加载时注入）。 */
let activeEndpointIndex: ProxyEndpointIndex | undefined
/** 可选的按需端点索引加载器：防止冷重建首次扫描 `core-*.log` 时因索引尚未注入而永久丢失历史宕机波段。 */
let endpointIndexLoader: (() => Promise<ProxyEndpointIndex | undefined>) | undefined
/** 跨增量刷新保持的离线传输层宕机追踪器（仅冷重建时清空，防止 3 分钟宕机波段跨两次增量扫描被切碎漏抓）。 */
const offlineOutageTracker = createProxyTransportOutageTracker()
/** `molten.log*` 增量 `daemon.log` 路径缓存（避免每次枚举重复整读数 MB 文件，同时解除 8MB 上限）。 */
const moltenDaemonCache = new Map<string, MoltenDaemonCacheEntry>()
/** 离线台账与热文件枚举共享的冷会话目录缓存（超过 24h 无写入的历史退出目录每 30 分钟复查一次，最新活跃会话目录永不缓存）。 */
const coldSessionCache = new Map<string, ColdSessionCacheEntry>()
/** 离线台账增量扫描的客户端请求启动时刻缓存（`generationUUID -> atMs`，供跨扫描补齐连接出生时刻）。 */
const clientTurnStarts = new Map<string, number>()

export function setCursorEvidenceEndpointIndex(index: ProxyEndpointIndex | undefined): void {
  activeEndpointIndex = index
}

export function getCursorEvidenceEndpointIndex(): ProxyEndpointIndex | undefined {
  return activeEndpointIndex
}

export function registerCursorEvidenceEndpointIndexLoader(
  loader: (() => Promise<ProxyEndpointIndex | undefined>) | undefined
): void {
  endpointIndexLoader = loader
}

const ledgerPath = (): string => path.join(dataDir(), LEDGER_FILENAME)

async function readLedger(): Promise<EvidenceLedger> {
  try {
    return (
      parseEvidenceLedger(JSON.parse(await readFile(ledgerPath(), 'utf8'))) ?? emptyEvidenceLedger()
    )
  } catch {
    return emptyEvidenceLedger()
  }
}

function persist(ledger: EvidenceLedger): Promise<void> {
  const snapshot = JSON.stringify(ledger)
  persisting = persisting.then(async () => {
    try {
      // 先写临时文件再改名：写到一半被打断时旧台账依然完整
      const temporary = `${ledgerPath()}.tmp`
      await writeFile(temporary, snapshot, 'utf8')
      await rename(temporary, ledgerPath())
    } catch {
      // 写盘失败不影响内存台账
    }
  })
  return persisting
}

/** 按修改时间从旧到新：核心日志按大小轮转、文件名不带零填充日期，名字排序不等于时间顺序。 */
async function listCoreLogs(endpointIndex?: ProxyEndpointIndex): Promise<LogSourceFile[]> {
  try {
    const names = (await readdir(logDir())).filter((name) => CORE_LOG_NAME.test(name))
    const parseCore = (line: string): CursorLogEvent | undefined =>
      parseCursorLogLine(line, endpointIndex)
    const stats = await Promise.all(
      names.map(async (name): Promise<LogSourceFile> => {
        const filePath = path.join(logDir(), name)
        const { size, mtimeMs } = await stat(filePath)
        return { key: name, filePath, size, mtimeMs, parse: parseCore }
      })
    )
    return stats.sort((a, b) => a.mtimeMs - b.mtimeMs)
  } catch {
    return []
  }
}

/** 扫描近 21 天内的 `app-*.log` 读取 `[CursorStablePool]` 钉住与强制换出记录，按修改时间升序。 */
async function listAppLogs(nowMs: number): Promise<LogSourceFile[]> {
  try {
    const cutoffMs = nowMs - APP_LOG_MAX_AGE_MS
    const names = (await readdir(logDir())).filter((name) => APP_LOG_NAME.test(name))
    const found: LogSourceFile[] = []
    for (const name of names) {
      const filePath = path.join(logDir(), name)
      try {
        const info = await stat(filePath)
        if (info.mtimeMs >= cutoffMs) {
          found.push({
            key: name,
            filePath,
            size: info.size,
            mtimeMs: info.mtimeMs,
            parse: parseCursorAppLogLine
          })
        }
      } catch {
        // 单个日志读取失败跳过，不影响其余文件
      }
    }
    return found.sort((a, b) => a.mtimeMs - b.mtimeMs)
  } catch {
    return []
  }
}

// 扫描与 Sparkle 同级的应用数据目录下的 Cursor* 实例（可指定 `maxAgeMs` 仅枚举近期热文件，并可注入实时 `h2-close-diag` getter、请求启动时刻与冷会话缓存）。
export function listCursorClientLogs(
  nowMs: number,
  maxAgeMs: number = CLIENT_LOG_MAX_AGE_MS,
  getH2Diag?: () => CursorH2CloseDiagIndex | undefined,
  turnStarts: Map<string, number> = clientTurnStarts,
  sessionCache: Map<string, ColdSessionCacheEntry> = coldSessionCache,
  userHomeDir: string | undefined = resolveRealHomeDir()
): Promise<LogSourceFile[]> {
  return discoverCursorClientLogs(
    path.dirname(dataDir()),
    nowMs,
    maxAgeMs,
    moltenDaemonCache,
    getH2Diag,
    turnStarts,
    sessionCache,
    userHomeDir
  )
}

/** 仅捕获文件当前末尾偏移与 64B 文件头指纹（零历史回放），供实时尾读首次接入热文件时跳过旧记录。 */
export async function readLogFileTailInit(
  source: Pick<LogSourceFile, 'filePath' | 'size'>
): Promise<ScanPosition | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(source.filePath, 'r')
    return { offset: source.size, head: await readLogFileHead(handle) }
  } catch {
    return undefined
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 续读一份日志文件，返回新的读取位置与本文件已校验无撕裂的新增事件；读不了就原样返回旧位置，别连累其余文件。
 * 开头与上次不同、或文件比上次读到的位置还短，说明它被裁剪、截断或同名重建过，旧位置已不可信，只能从头读。
 * 读取结束后复核开头：若中途恰好撞上原地裁剪，不提交撕裂结果，立即按新开头重读一次。
 */
function extractCoreLineMs(line: string): number | undefined {
  if (!line.startsWith('time="')) return undefined
  const end = line.indexOf('"', 6)
  if (end <= 6) return undefined
  const atMs = Date.parse(line.slice(6, end))
  return Number.isFinite(atMs) ? atMs : undefined
}

export async function scanLogFile(
  source: LogSourceFile,
  known: ScanPosition | undefined,
  onLine?: (line: string) => void
): Promise<{
  position: ScanPosition | undefined
  events: CursorLogEvent[]
  lineSpan?: CoreCoverageSpan
}> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(source.filePath, 'r')
    let size = source.size
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headBefore = await readLogFileHead(handle)
      const from =
        attempt === 0 && known?.head === headBefore && known.offset <= size ? known.offset : 0
      const events: CursorLogEvent[] = []
      const pendingLines: string[] | undefined = onLine ? [] : undefined
      let firstDatedLine: string | undefined
      let lastDatedLine: string | undefined
      const consumed = await readLogFileChunkedLines(handle, from, size, (line) => {
        pendingLines?.push(line)
        if (line.startsWith('time="')) {
          firstDatedLine ??= line
          lastDatedLine = line
        }
        const event = source.parse(line)
        if (event) {
          events.push(event)
        }
      })
      const headAfter = await readLogFileHead(handle)
      if (headAfter === headBefore) {
        if (pendingLines && onLine) {
          for (const line of pendingLines) {
            onLine(line)
          }
        }
        const firstMs = firstDatedLine ? extractCoreLineMs(firstDatedLine) : undefined
        const lastMs = lastDatedLine ? extractCoreLineMs(lastDatedLine) : undefined
        const lineSpan: CoreCoverageSpan | undefined =
          firstMs !== undefined && lastMs !== undefined && lastMs >= firstMs
            ? [firstMs, lastMs]
            : undefined
        return {
          position: { offset: consumed, head: headBefore },
          events,
          ...(lineSpan ? { lineSpan } : {})
        }
      }
      // 读取途中发生了原地裁剪：丢弃本轮未提交的事件，用最新文件大小重读一次
      size = (await stat(source.filePath)).size
    }
    return { position: known, events: [] }
  } catch {
    return { position: known, events: [] }
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

async function absorbNewLogLines(
  ledger: EvidenceLedger,
  nowMs: number,
  h2DiagPath?: string
): Promise<boolean> {
  const watermarkBefore = ledger.watermarkMs
  let changed = false
  let h2Diag: CursorH2CloseDiagIndex | undefined
  if (!activeEndpointIndex && endpointIndexLoader) {
    const loaded = await endpointIndexLoader().catch(() => undefined)
    if (loaded && !activeEndpointIndex) {
      activeEndpointIndex = loaded
    }
  }
  const [coreFiles, clientFiles, appFiles] = await Promise.all([
    listCoreLogs(activeEndpointIndex),
    listCursorClientLogs(nowMs, CLIENT_LOG_MAX_AGE_MS, () => h2Diag),
    listAppLogs(nowMs)
  ])
  const hasUnreadClientLogs = clientFiles.some((source) => {
    const known = ledger.scanned[source.key]
    return !known || known.offset !== source.size
  })
  if (hasUnreadClientLogs) {
    h2Diag = await readCursorH2CloseDiag(h2DiagPath)
  }
  const sources = [...coreFiles, ...clientFiles, ...appFiles]
  const batch: CursorLogEvent[] = []
  const coreSpans: CoreCoverageSpan[] = []
  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i]
    const isCoreSource = i < coreFiles.length
    const known = ledger.scanned[source.key]
    const { position, events, lineSpan } = await scanLogFile(source, known)
    for (const event of events) {
      batch.push(event)
    }
    if (isCoreSource && lineSpan) {
      coreSpans.push(lineSpan)
    }
    if (position && !(known && position.offset === known.offset && position.head === known.head)) {
      ledger.scanned[source.key] = position
      changed = true
    }
  }
  const window = openEventWindow(ledger, nowMs, coreSpans)
  if (window.floorMs === 0) {
    offlineOutageTracker.reset()
  }
  // 核心日志与 Cursor 客户端日志统一按时间排序喂入，确保 client-disconnect 能精准归属到当时活跃的出口节点
  batch.sort((a, b) => a.atMs - b.atMs || EVENT_KIND_ORDER[a.kind] - EVENT_KIND_ORDER[b.kind])
  for (const event of batch) {
    recordCursorLogEvent(ledger, event, window, offlineOutageTracker)
  }
  offlineOutageTracker.prune(nowMs)
  // 日志被清理后不再保留它的读取位置，台账不会随历史文件无限增长
  const present = new Set(sources.map((source) => source.key))
  for (const name of Object.keys(ledger.scanned)) {
    if (!present.has(name)) {
      delete ledger.scanned[name]
      changed = true
    }
  }
  return changed || ledger.watermarkMs !== watermarkBefore
}

async function runRefresh(
  nowMs: number,
  h2DiagPath?: string
): Promise<ReadonlyMap<string, NodeEvidence>> {
  const ledger = await (current ??= readLedger())
  cachedLedger = ledger
  try {
    const changed = await absorbNewLogLines(ledger, nowMs, h2DiagPath)
    pruneEvidenceLedger(ledger, nowMs)
    if (changed) {
      await persist(ledger)
    }
  } catch {
    // 日志目录读不到：沿用已有台账
  }
  return scoreNodeEvidence(ledger, nowMs)
}

/**
 * 实时传输哨兵捕获到节点宕机波段时立即幂等写入内存台账并异步落盘（60 分钟双向去重，绝不与离线扫描双记）。
 * 当内存台账尚未预热时先完成预热再落账并执行 `onRecorded` 回调，确保订阅方永远读取到已更新的评分而非空缓存。
 */
export function recordLiveProxyOutageEpisode(
  node: string,
  atMs: number,
  onRecorded?: () => void
): boolean {
  if (cachedLedger) {
    const added = recordOutageEpisode(cachedLedger, node, atMs)
    if (added) {
      void persist(cachedLedger)
      onRecorded?.()
    }
    return added
  }
  void warmCursorNodeEvidenceCache()
    .then(() => {
      if (cachedLedger && recordOutageEpisode(cachedLedger, node, atMs)) {
        void persist(cachedLedger)
        onRecorded?.()
      }
    })
    .catch(() => undefined)
  return false
}

/** 仅预热磁盘既有台账 JSON 到内存（零日志扫描、约 1ms，与 `refreshCursorNodeEvidence` 共用同一读盘 Promise 单例），消灭冷启动首轮空台账盲窗。 */
export async function warmCursorNodeEvidenceCache(): Promise<void> {
  if (cachedLedger) {
    return
  }
  try {
    cachedLedger = await (current ??= readLedger())
  } catch {
    // 读盘失败保持空缓存，等待后续增量刷新补齐
  }
}

/** 纯内存读取已载入的稳定度评分（0 磁盘 I/O，未载入时返回空 Map）。 */
export function getCachedCursorNodeEvidence(
  nowMs: number = Date.now()
): ReadonlyMap<string, NodeEvidence> {
  return cachedLedger ? scoreNodeEvidence(cachedLedger, nowMs) : new Map()
}

/** 纯内存读取按订阅原名索引的近 72h Cursor 真实损失摘要（0 磁盘 I/O，未载入时返回空对象）。 */
export function getCachedCursorNodeLosses(
  nowMs: number = Date.now(),
  evidenceMap?: ReadonlyMap<string, NodeEvidence>
): Record<string, CursorPoolNodeLossSummary> {
  if (!cachedLedger) {
    return {}
  }
  const evidence = evidenceMap ?? scoreNodeEvidence(cachedLedger, nowMs)
  return buildCursorNodeLossSummaries(cachedLedger, evidence, nowMs)
}

/** 纯内存读取某分组最近一次切入当前在位节点的时刻（0 磁盘 I/O，未载入或无前任切叶时返回 0），供实时断流守卫跨重启识别滞留老连接。 */
export function getCachedGroupLastSwitchAtMs(group: string, activeOriginalName: string): number {
  return cachedLedger ? getGroupLastSwitchAtMs(cachedLedger.routeHistory, group, activeOriginalName) : 0
}

/** 并发调用共用同一次刷新：两次扫描叠在一起会把同一段日志记两遍。 */
export function refreshCursorNodeEvidence(
  nowMs: number = Date.now(),
  h2DiagPath?: string
): Promise<ReadonlyMap<string, NodeEvidence>> {
  refreshing ??= (async (): Promise<ReadonlyMap<string, NodeEvidence>> => {
    try {
      return await runRefresh(nowMs, h2DiagPath)
    } catch {
      return new Map<string, NodeEvidence>()
    } finally {
      refreshing = undefined
    }
  })()
  return refreshing
}
