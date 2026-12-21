// [INPUT] dataDir()/cursor-node-evidence.json · logDir()/core-*.log (mihomo 核心日志) · logDir()/app-*.log (Sparkle 稳定池钉住与强换日志) ·
//         dirname(dataDir())/Cursor*/logs/*/window*/exthost/anysphere.cursor-agent-host/Cursor Agent Host.*.log (Cursor 客户端传输断连日志) ·
//         dirname(dataDir())/Cursor*/molten/logs/molten.log* 与其引用的 `agent-host-daemon/daemon.log` (Cursor 3.34+ Molten 引擎与恢复续聊传输断连日志) ·
//         utils/dirs::dataDir/logDir ·
//         cursorNodeEvidenceParse::extractMoltenDaemonLogPaths/parseCursorLogLine/parseCursorClientLogLine/parseCursorMoltenLogLine/parseCursorAppLogLine/CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceCore (POS: 节点稳定度台账的纯逻辑)
// [OUTPUT] LogSourceFile · listCursorClientLogs · scanLogFile · readLogFileTailInit · refreshCursorNodeEvidence · getCachedCursorNodeEvidence
// [POS] 节点稳定度台账的 IO：增量读取 mihomo 核心日志、Cursor 客户端 `Cursor Agent Host.*.log`、`molten/logs/molten.log*`、其派生的 `agent-host-daemon/daemon.log` 与 Sparkle `app-*.log` 中的稳定池钉住起算与强制换出记录，
// 合并按时间排序后并入台账并落盘，给出每个节点的稳定度证据。
// 首次运行会回填现存核心日志与近 21 天活跃 Cursor 客户端日志，之后每次只读各文件新增的完整行。
// 台账内存为准、写穿到磁盘，重启后接着上次的读取位置继续；文件缺失、损坏或不可读都按「没有证据」处理，永不抛出。
//
// 为什么读取位置要连同文件开头一起记，并在读完后复核开头：内核运行期间日志服务会从头部原地裁剪核心日志（文件不换、仍在增长），
// 字节位置随之错位；若裁剪恰在分块读取中途发生，未校验就提交会混入撕裂数据。读完后复核开头一致才提交本文件事件，
// 发现中途被裁剪则按新开头重读一次，重读到的旧行由台账的时间水位线滤掉，保证幂等且零撕裂提交。

import { open, readdir, readFile, rename, stat, writeFile } from 'fs/promises'
import type { FileHandle } from 'fs/promises'
import path from 'path'
import { dataDir, logDir } from '../utils/dirs'
import {
  emptyEvidenceLedger,
  openEventWindow,
  parseEvidenceLedger,
  pruneEvidenceLedger,
  recordCursorLogEvent,
  scoreNodeEvidence,
  type EvidenceLedger,
  type NodeEvidence,
  type ScanPosition
} from './cursorNodeEvidenceCore'
import {
  extractMoltenDaemonLogPaths,
  parseCursorAppLogLine,
  parseCursorClientLogLine,
  parseCursorLogLine,
  parseCursorMoltenLogLine,
  type ClientDisconnectEvent,
  type CursorLogEvent
} from './cursorNodeEvidenceParse'
import { resolveCursorDedicatedGroupForDataDir } from './cursorProxyGroup'

const LEDGER_FILENAME = 'cursor-node-evidence.json'
const CORE_LOG_NAME = /^core-.*\.log$/
const APP_LOG_NAME = /^app-.*\.log$/
const MOLTEN_LOG_NAME = /^molten\.log(?:\.\d+)?$/
const CURSOR_CLIENT_DIR_PREFIX = 'Cursor'
const CURSOR_AGENT_HOST_LOG_PREFIX = 'Cursor Agent Host.'
const CURSOR_CLIENT_SCAN_PREFIX = 'cursor-client:'
const CLIENT_LOG_MAX_AGE_MS = 21 * 24 * 60 * 60_000
/** 稳定池强换事件同时计入 21 天长期 Wilson 台账与 72 小时短命熔断，扫描近 21 天内更新过的 app-*.log 即可完整覆盖。 */
const APP_LOG_MAX_AGE_MS = CLIENT_LOG_MAX_AGE_MS
/** 单次读取的块大小：块内的行在同一个同步段里解析完，块越大事件循环被占得越久。 */
const READ_CHUNK_BYTES = 1024 * 1024
/** 文件开头取这么多字节做指纹：每行以高精度时间戳起头，这段足以把文件的任意两个开头区分开。 */
const HEAD_FINGERPRINT_BYTES = 64
const NEWLINE = 0x0a

export interface LogSourceFile {
  readonly key: string
  readonly filePath: string
  readonly size: number
  readonly mtimeMs: number
  readonly parse: (line: string) => CursorLogEvent | undefined
}

const EVENT_KIND_ORDER: Readonly<Record<CursorLogEvent['kind'], number>> = {
  startup: 0,
  'local-network-down': 0,
  route: 1,
  failure: 2,
  'client-disconnect': 3,
  'pool-pin': 4,
  'pool-eviction': 5
}

/** 首次访问时从磁盘载入，之后以内存为准。 */
let current: Promise<EvidenceLedger> | undefined
/** 最近一次已载入的内存台账快照：供 UI 零磁盘读取，绝不触发扫盘。 */
let cachedLedger: EvidenceLedger | undefined
/** 写盘串行化：重叠的写入会交错出损坏的 JSON；排队后最后一次快照即最终内容。 */
let persisting: Promise<void> = Promise.resolve()
let refreshing: Promise<ReadonlyMap<string, NodeEvidence>> | undefined
/** `molten.log*` 增量 `daemon.log` 路径缓存（避免每次枚举重复整读数 MB 文件，同时解除 8MB 上限）。 */
const moltenDaemonCache = new Map<string, { offset: number; head: string; paths: Set<string> }>()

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
  persisting = persisting
    .then(async () => {
      // 先写临时文件再改名：写到一半被打断时旧台账依然完整
      const temporary = `${ledgerPath()}.tmp`
      await writeFile(temporary, snapshot, 'utf8')
      await rename(temporary, ledgerPath())
    })
    .catch(() => undefined)
  return persisting
}

/** 按修改时间从旧到新：核心日志按大小轮转、文件名不带零填充日期，名字排序不等于时间顺序。 */
async function listCoreLogs(): Promise<LogSourceFile[]> {
  try {
    const names = (await readdir(logDir())).filter((name) => CORE_LOG_NAME.test(name))
    const stats = await Promise.all(
      names.map(async (name): Promise<LogSourceFile> => {
        const filePath = path.join(logDir(), name)
        const { size, mtimeMs } = await stat(filePath)
        return { key: name, filePath, size, mtimeMs, parse: parseCursorLogLine }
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
    const stats = await Promise.all(
      names.map(async (name): Promise<LogSourceFile | undefined> => {
        const filePath = path.join(logDir(), name)
        const info = await stat(filePath).catch(() => undefined)
        if (!info || info.mtimeMs < cutoffMs) {
          return undefined
        }
        return {
          key: name,
          filePath,
          size: info.size,
          mtimeMs: info.mtimeMs,
          parse: parseCursorAppLogLine
        }
      })
    )
    return stats
      .filter((item): item is LogSourceFile => item !== undefined)
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
  } catch {
    return []
  }
}

// 扫描与 Sparkle 同级的应用数据目录下的 Cursor* 实例（可指定 `maxAgeMs` 仅枚举近期热文件）：
// 1) logs/<session>/window*/exthost/anysphere.cursor-agent-host/Cursor Agent Host.*.log
// 2) molten/logs/molten.log*（Cursor 3.34+ Molten 引擎）
export async function listCursorClientLogs(
  nowMs: number,
  maxAgeMs: number = CLIENT_LOG_MAX_AGE_MS
): Promise<LogSourceFile[]> {
  const appDataRoot = path.dirname(dataDir())
  const cutoffMs = nowMs - maxAgeMs
  const found: LogSourceFile[] = []
  const topEntries = await readdir(appDataRoot).catch(() => [])
  for (const appDir of topEntries) {
    if (!appDir.startsWith(CURSOR_CLIENT_DIR_PREFIX)) {
      continue
    }
    const group = resolveCursorDedicatedGroupForDataDir(appDir)
    const tagGroup =
      (parser: (line: string) => ClientDisconnectEvent | undefined) =>
      (line: string): ClientDisconnectEvent | undefined => {
        const event = parser(line)
        return event ? { ...event, group } : undefined
      }
    const parseClient = tagGroup(parseCursorClientLogLine)
    const parseMolten = tagGroup(parseCursorMoltenLogLine)
    const logsRoot = path.join(appDataRoot, appDir, 'logs')
    const sessions = await readdir(logsRoot).catch(() => [])
    for (const session of sessions) {
      const sessionDir = path.join(logsRoot, session)
      const windows = await readdir(sessionDir).catch(() => [])
      for (const win of windows) {
        if (!win.startsWith('window')) {
          continue
        }
        const hostDir = path.join(sessionDir, win, 'exthost', 'anysphere.cursor-agent-host')
        const files = await readdir(hostDir).catch(() => [])
        for (const name of files) {
          if (!name.startsWith(CURSOR_AGENT_HOST_LOG_PREFIX) || !name.endsWith('.log')) {
            continue
          }
          const filePath = path.join(hostDir, name)
          const info = await stat(filePath).catch(() => undefined)
          if (!info || info.mtimeMs < cutoffMs) {
            continue
          }
          const rel = path.relative(appDataRoot, filePath)
          found.push({
            key: `${CURSOR_CLIENT_SCAN_PREFIX}${rel}`,
            filePath,
            size: info.size,
            mtimeMs: info.mtimeMs,
            parse: parseClient
          })
        }
      }
    }
    const moltenDir = path.join(appDataRoot, appDir, 'molten', 'logs')
    const moltenFiles = await readdir(moltenDir).catch(() => [])
    const daemonPaths = new Set<string>()
    for (const name of moltenFiles) {
      if (!MOLTEN_LOG_NAME.test(name)) {
        continue
      }
      const filePath = path.join(moltenDir, name)
      const info = await stat(filePath).catch(() => undefined)
      if (!info || info.mtimeMs < cutoffMs) {
        continue
      }
      const rel = path.relative(appDataRoot, filePath)
      found.push({
        key: `${CURSOR_CLIENT_SCAN_PREFIX}${rel}`,
        filePath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        parse: parseMolten
      })
      for (const daemonPath of await readMoltenDaemonPaths(filePath, info.size)) {
        daemonPaths.add(daemonPath)
      }
    }
    for (const daemonPath of daemonPaths) {
      const info = await stat(daemonPath).catch(() => undefined)
      if (!info || info.mtimeMs < cutoffMs) {
        continue
      }
      found.push({
        key: `${CURSOR_CLIENT_SCAN_PREFIX}daemon:${appDir}:${daemonPath}`,
        filePath: daemonPath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        parse: parseClient
      })
    }
  }
  return found.sort((a, b) => a.mtimeMs - b.mtimeMs)
}

async function readHead(handle: FileHandle): Promise<string> {
  const buffer = Buffer.alloc(HEAD_FINGERPRINT_BYTES)
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
  return buffer.toString('hex', 0, bytesRead)
}

/** 分块读取 `[from, size)` 里的完整行，仅把消费偏移推进到最后一个换行，避免多字节字符与半行撕裂。 */
async function readChunkedLines(
  handle: FileHandle,
  from: number,
  size: number,
  onLine: (line: string) => void
): Promise<number> {
  let consumed = from
  try {
    let position = from
    let carry = Buffer.alloc(0)
    while (position < size) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - position))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0) {
        break
      }
      position += bytesRead
      const data = Buffer.concat([carry, chunk.subarray(0, bytesRead)])
      const lastNewline = data.lastIndexOf(NEWLINE)
      if (lastNewline < 0) {
        carry = data
        continue
      }
      for (const line of data.toString('utf8', 0, lastNewline).split('\n')) {
        onLine(line)
      }
      carry = Buffer.from(data.subarray(lastNewline + 1))
      consumed = position - carry.length
    }
  } catch {
    // 读到一半出错：已处理的部分都在 consumed 之内，外层校验开头一致后才提交
  }
  return consumed
}

/** 增量扫描 `molten.log*` 中新增行的 `daemon.log` 路径（按 64B 文件头 + 偏移缓存，零重复整读、无 8MB 上限）。 */
async function readMoltenDaemonPaths(filePath: string, size: number): Promise<string[]> {
  const cached = moltenDaemonCache.get(filePath)
  const handle = await open(filePath, 'r').catch(() => undefined)
  if (!handle) {
    moltenDaemonCache.delete(filePath)
    return []
  }
  try {
    const headBefore = await readHead(handle)
    const sameFile = cached !== undefined && cached.head === headBefore && cached.offset <= size
    if (sameFile && cached.offset === size) {
      return [...cached.paths]
    }
    const paths = sameFile ? new Set(cached.paths) : new Set<string>()
    const from = sameFile ? cached.offset : 0
    const consumed = await readChunkedLines(handle, from, size, (line) => {
      if (line.includes('spawned agent-host-daemon')) {
        for (const found of extractMoltenDaemonLogPaths(line)) {
          paths.add(found)
        }
      }
    })
    const headAfter = await readHead(handle)
    if (headAfter === headBefore) {
      moltenDaemonCache.set(filePath, { offset: consumed, head: headBefore, paths })
      return [...paths]
    }
    return cached ? [...cached.paths] : []
  } catch {
    return cached ? [...cached.paths] : []
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** 仅捕获文件当前末尾偏移与 64B 文件头指纹（零历史回放），供实时尾读首次接入热文件时跳过旧记录。 */
export async function readLogFileTailInit(
  source: Pick<LogSourceFile, 'filePath' | 'size'>
): Promise<ScanPosition | undefined> {
  const handle = await open(source.filePath, 'r').catch(() => undefined)
  if (!handle) {
    return undefined
  }
  try {
    return { offset: source.size, head: await readHead(handle) }
  } catch {
    return undefined
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/**
 * 续读一份日志文件，返回新的读取位置与本文件已校验无撕裂的新增事件；读不了就原样返回旧位置，别连累其余文件。
 * 开头与上次不同、或文件比上次读到的位置还短，说明它被裁剪、截断或同名重建过，旧位置已不可信，只能从头读。
 * 读取结束后复核开头：若中途恰好撞上原地裁剪，不提交撕裂结果，立即按新开头重读一次。
 */
export async function scanLogFile(
  source: LogSourceFile,
  known: ScanPosition | undefined,
  onLine?: (line: string) => void
): Promise<{ position: ScanPosition | undefined; events: CursorLogEvent[] }> {
  const handle = await open(source.filePath, 'r').catch(() => undefined)
  if (!handle) {
    return { position: known, events: [] }
  }
  try {
    let size = source.size
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headBefore = await readHead(handle)
      const from =
        attempt === 0 && known?.head === headBefore && known.offset <= size ? known.offset : 0
      const events: CursorLogEvent[] = []
      const pendingLines: string[] | undefined = onLine ? [] : undefined
      const consumed = await readChunkedLines(handle, from, size, (line) => {
        pendingLines?.push(line)
        const event = source.parse(line)
        if (event) {
          events.push(event)
        }
      })
      const headAfter = await readHead(handle)
      if (headAfter === headBefore) {
        if (pendingLines && onLine) {
          for (const line of pendingLines) {
            onLine(line)
          }
        }
        return { position: { offset: consumed, head: headBefore }, events }
      }
      // 读取途中发生了原地裁剪：丢弃本轮未提交的事件，用最新文件大小重读一次
      size = (await stat(source.filePath)).size
    }
    return { position: known, events: [] }
  } catch {
    return { position: known, events: [] }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function absorbNewLogLines(ledger: EvidenceLedger, nowMs: number): Promise<boolean> {
  const watermarkBefore = ledger.watermarkMs
  const window = openEventWindow(ledger, nowMs)
  let changed = false
  const [coreFiles, clientFiles, appFiles] = await Promise.all([
    listCoreLogs(),
    listCursorClientLogs(nowMs),
    listAppLogs(nowMs)
  ])
  const sources = [...coreFiles, ...clientFiles, ...appFiles]
  const batch: CursorLogEvent[] = []
  for (const source of sources) {
    const known = ledger.scanned[source.key]
    const { position, events } = await scanLogFile(source, known)
    for (const event of events) {
      batch.push(event)
    }
    if (position && !(known && position.offset === known.offset && position.head === known.head)) {
      ledger.scanned[source.key] = position
      changed = true
    }
  }
  // 核心日志与 Cursor 客户端日志统一按时间排序喂入，确保 client-disconnect 能精准归属到当时活跃的出口节点
  batch.sort((a, b) => a.atMs - b.atMs || EVENT_KIND_ORDER[a.kind] - EVENT_KIND_ORDER[b.kind])
  for (const event of batch) {
    recordCursorLogEvent(ledger, event, window)
  }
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

async function runRefresh(nowMs: number): Promise<ReadonlyMap<string, NodeEvidence>> {
  const ledger = await (current ??= readLedger())
  cachedLedger = ledger
  try {
    const changed = await absorbNewLogLines(ledger, nowMs)
    pruneEvidenceLedger(ledger, nowMs)
    if (changed) {
      await persist(ledger)
    }
  } catch {
    // 日志目录读不到：沿用已有台账
  }
  return scoreNodeEvidence(ledger, nowMs)
}

/** 纯内存读取已载入的稳定度评分（0 磁盘 I/O，未载入时返回空 Map）。 */
export function getCachedCursorNodeEvidence(
  nowMs: number = Date.now()
): ReadonlyMap<string, NodeEvidence> {
  return cachedLedger ? scoreNodeEvidence(cachedLedger, nowMs) : new Map()
}

/** 并发调用共用同一次刷新：两次扫描叠在一起会把同一段日志记两遍。 */
export function refreshCursorNodeEvidence(
  nowMs: number = Date.now()
): Promise<ReadonlyMap<string, NodeEvidence>> {
  refreshing ??= runRefresh(nowMs)
    .catch(() => new Map<string, NodeEvidence>())
    .finally(() => {
      refreshing = undefined
    })
  return refreshing
}
