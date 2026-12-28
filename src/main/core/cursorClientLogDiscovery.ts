// [INPUT] cursorClientLogParse::isolatedCursorDaemonLogCandidates (POS: 按 Cursor 实例目录推导隔离家目录 daemon.log 兜底路径) ·
//         cursorH2CloseDiag::CursorH2CloseDiagIndex (POS: 可选 HTTP/2 关流诊断协议层佐证索引) ·
//         cursorNodeEvidenceParse::extractMoltenDaemonLogPaths/parseCursorClientTurnStartLine/parseCursorClientLogLine/parseCursorMoltenLogLine/ClientDisconnectEvent/CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorProxyGroup::CursorDedicatedGroupName/resolveCursorDedicatedGroupForDataDir (POS: Cursor 客户端目录到专用组的映射)
// [OUTPUT] COLD_SESSION_MAX_AGE_MS · COLD_SESSION_RECHECK_INTERVAL_MS · ColdSessionFileMeta · ColdSessionCacheEntry · LogSourceFile · MoltenDaemonCacheEntry · readLogFileHead · readLogFileChunkedLines · createCursorClientLineParser · createCursorMoltenLineParser · discoverCursorClientLogs
// [POS] Cursor 客户端日志枚举与安全分块读取工具（无全局状态、零 Electron 依赖）：
//       提供 64B 文件头指纹读取、防多字节字符撕裂的按行分块读取、`molten.log*` 增量 `daemon.log` 路径提取、
//       共享按组客户端/Molten 断连解析器装配（合并 `h2-close-diag` 协议层连接出生时刻与 `Selected Agent Host turn runtime` 起始时刻），
//       以及带冷会话 30 分钟低频复查缓存的 `Cursor*/logs/.../Cursor Agent Host.*.log`、`molten/logs/molten.log*` 和其派生 `daemon.log` 统一枚举（高频轮询跳过 >24h 无写入的历史目录，老窗口复活自动唤醒）。

import type { Stats } from 'fs'
import { open, readdir, stat } from 'fs/promises'
import type { FileHandle } from 'fs/promises'
import path from 'path'
import { isolatedCursorDaemonLogCandidates } from './cursorClientLogParse'
import type { CursorH2CloseDiagIndex } from './cursorH2CloseDiag'
import {
  extractMoltenDaemonLogPaths,
  parseCursorClientLogLine,
  parseCursorClientTurnStartLine,
  parseCursorMoltenLogLine,
  type ClientDisconnectEvent,
  type CursorLogEvent
} from './cursorNodeEvidenceParse'
import {
  resolveCursorDedicatedGroupForDataDir,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'

const MOLTEN_LOG_NAME = /^molten\.log(?:\.\d+)?$/
const SESSION_TIMESTAMP_DIR = /^\d{8}T\d{6}$/
const CURSOR_CLIENT_DIR_PREFIX = 'Cursor'
const CURSOR_AGENT_HOST_LOG_PREFIX = 'Cursor Agent Host.'
const CURSOR_CLIENT_SCAN_PREFIX = 'cursor-client:'
/** 单次读取的块大小：块内的行在同一个同步段里解析完，块越大事件循环被占得越久。 */
const READ_CHUNK_BYTES = 1024 * 1024
/** 文件开头取这么多字节做指纹：每行以高精度时间戳起头，这段足以把文件的任意两个开头区分开。 */
const HEAD_FINGERPRINT_BYTES = 64
const NEWLINE = 0x0a
const MAX_TURN_START_ENTRIES = 2048
const TURN_START_RETENTION_MS = 6 * 60 * 60_000

/** 超过该时长未写入的 Cursor 会话目录视作冷会话，进入低频复查缓存以消除每 10 秒递归扫描上百个历史文件。 */
export const COLD_SESSION_MAX_AGE_MS = 24 * 60 * 60_000
/** 冷会话目录复查节流间隔（30 分钟）：确保休眠超过 24 小时的老窗口重新聊天时仍能自动升回热集，零漏报。 */
export const COLD_SESSION_RECHECK_INTERVAL_MS = 30 * 60_000

export interface ColdSessionFileMeta {
  readonly key: string
  readonly filePath: string
  readonly size: number
  readonly mtimeMs: number
}

export interface ColdSessionCacheEntry {
  readonly checkedAtMs: number
  readonly files: readonly ColdSessionFileMeta[]
}

export interface LogSourceFile {
  readonly key: string
  readonly filePath: string
  readonly size: number
  readonly mtimeMs: number
  readonly parse: (line: string) => CursorLogEvent | undefined
}

export interface MoltenDaemonCacheEntry {
  readonly offset: number
  readonly head: string
  readonly paths: Set<string>
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

async function safeStat(filePath: string): Promise<Stats | undefined> {
  try {
    return await stat(filePath)
  } catch {
    return undefined
  }
}

async function safeOpenRead(filePath: string): Promise<FileHandle | undefined> {
  try {
    return await open(filePath, 'r')
  } catch {
    return undefined
  }
}

async function safeClose(handle: FileHandle): Promise<void> {
  try {
    await handle.close()
  } catch {
    // 句柄关闭失败不影响已读结果
  }
}

export async function readLogFileHead(handle: FileHandle): Promise<string> {
  const buffer = Buffer.alloc(HEAD_FINGERPRINT_BYTES)
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
  return buffer.toString('hex', 0, bytesRead)
}

/** 分块读取 `[from, size)` 里的完整行，仅把消费偏移推进到最后一个换行，避免多字节字符与半行撕裂。 */
export async function readLogFileChunkedLines(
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
async function readMoltenDaemonPaths(
  filePath: string,
  size: number,
  cache: Map<string, MoltenDaemonCacheEntry>
): Promise<string[]> {
  const cached = cache.get(filePath)
  const handle = await safeOpenRead(filePath)
  if (!handle) {
    cache.delete(filePath)
    return []
  }
  try {
    const headBefore = await readLogFileHead(handle)
    const sameFile = cached !== undefined && cached.head === headBefore && cached.offset <= size
    if (sameFile && cached.offset === size) {
      return [...cached.paths]
    }
    const paths = sameFile ? new Set(cached.paths) : new Set<string>()
    const from = sameFile ? cached.offset : 0
    const consumed = await readLogFileChunkedLines(handle, from, size, (line) => {
      if (line.includes('spawned agent-host-daemon')) {
        for (const found of extractMoltenDaemonLogPaths(line)) {
          paths.add(found)
        }
      }
    })
    const headAfter = await readLogFileHead(handle)
    if (headAfter === headBefore) {
      cache.set(filePath, { offset: consumed, head: headBefore, paths })
      return [...paths]
    }
    return cached ? [...cached.paths] : []
  } catch {
    return cached ? [...cached.paths] : []
  } finally {
    await safeClose(handle)
  }
}

function rememberTurnStart(
  turnStarts: Map<string, number>,
  requestId: string,
  atMs: number
): void {
  turnStarts.set(requestId, atMs)
  if (turnStarts.size <= MAX_TURN_START_ENTRIES) {
    return
  }
  const cutoffMs = atMs - TURN_START_RETENTION_MS
  for (const [id, ts] of turnStarts) {
    if (ts < cutoffMs) {
      turnStarts.delete(id)
    }
  }
  while (turnStarts.size > MAX_TURN_START_ENTRIES) {
    const oldest = turnStarts.keys().next().value
    if (oldest === undefined) {
      break
    }
    turnStarts.delete(oldest)
  }
}

/** 构造按组客户端日志行解析器：同步记录请求启动时刻，并合并 `h2-close-diag` 佐证与连接出生时刻。 */
export function createCursorClientLineParser(
  group: CursorDedicatedGroupName,
  getH2Diag?: () => CursorH2CloseDiagIndex | undefined,
  turnStarts?: Map<string, number>
): (line: string) => ClientDisconnectEvent | undefined {
  return (line: string): ClientDisconnectEvent | undefined => {
    if (turnStarts) {
      const start = parseCursorClientTurnStartLine(line)
      if (start) {
        rememberTurnStart(turnStarts, start.requestId, start.atMs)
        return undefined
      }
    }
    const h2Diag = getH2Diag?.()
    const event = parseCursorClientLogLine(line, {
      ...(h2Diag
        ? { confirmCanceledAbruptFin: (atMs) => h2Diag.matchAbruptFinAt(group, atMs) }
        : {}),
      resolveBornAtMs: (atMs, requestId) => {
        const h2Born = h2Diag?.findConnectionBornAt(group, atMs)
        const turnBorn = requestId ? turnStarts?.get(requestId) : undefined
        if (h2Born !== undefined && turnBorn !== undefined) {
          return Math.min(h2Born, turnBorn)
        }
        return h2Born ?? turnBorn
      }
    })
    return event ? { ...event, group } : undefined
  }
}

/** 构造按组 Molten 日志行解析器：在 `duration_ms - pre_network_ms` 基础上叠加可选 `h2-close-diag` 协议层连接出生时刻。 */
export function createCursorMoltenLineParser(
  group: CursorDedicatedGroupName,
  getH2Diag?: () => CursorH2CloseDiagIndex | undefined
): (line: string) => ClientDisconnectEvent | undefined {
  return (line: string): ClientDisconnectEvent | undefined => {
    const h2Diag = getH2Diag?.()
    const event = parseCursorMoltenLogLine(
      line,
      h2Diag ? { resolveBornAtMs: (atMs) => h2Diag.findConnectionBornAt(group, atMs) } : undefined
    )
    return event ? { ...event, group } : undefined
  }
}

/**
 * 扫描应用数据根目录下的所有 Cursor* 实例热日志（按修改时间升序）：
 * 1) `logs/<session>/window*\/exthost/anysphere.cursor-agent-host/Cursor Agent Host.*.log`
 * 2) `molten/logs/molten.log*` 及其派生的 `agent-host-daemon/daemon.log`
 * 传入 `getH2Diag` 实时 getter 与 `turnStarts` 映射时，同步执行强拆佐证与连接出生时刻溯源。
 */
export async function discoverCursorClientLogs(
  appDataRoot: string,
  nowMs: number,
  maxAgeMs: number,
  moltenDaemonCache: Map<string, MoltenDaemonCacheEntry>,
  getH2Diag?: () => CursorH2CloseDiagIndex | undefined,
  turnStarts?: Map<string, number>,
  coldSessionCache?: Map<string, ColdSessionCacheEntry>,
  userHomeDir?: string
): Promise<LogSourceFile[]> {
  const cutoffMs = nowMs - maxAgeMs
  const coldCutoffMs = nowMs - COLD_SESSION_MAX_AGE_MS
  const found: LogSourceFile[] = []
  const seenDaemonPaths = new Set<string>()
  const seenSessions = coldSessionCache ? new Set<string>() : undefined
  const topEntries = await safeReaddir(appDataRoot)
  for (const appDir of topEntries) {
    if (!appDir.startsWith(CURSOR_CLIENT_DIR_PREFIX)) {
      continue
    }
    const group = resolveCursorDedicatedGroupForDataDir(appDir)
    const parseClient = createCursorClientLineParser(group, getH2Diag, turnStarts)
    const parseMolten = createCursorMoltenLineParser(group, getH2Diag)
    const logsRoot = path.join(appDataRoot, appDir, 'logs')
    const sessions = (await safeReaddir(logsRoot)).sort()
    // 运行中的 Cursor 进程只持续写入最新 1 个会话目录：永不冷缓存该目录，彻底消除长开窗口闲置 >24h 后复聊的 30m 盲窗；
    // 其余历史已退出目录继续 30m 冷缓存，兼得零盲窗与 ~10x 遍历加速。
    const latestSession =
      sessions.filter((name) => SESSION_TIMESTAMP_DIR.test(name)).at(-1) ?? sessions.at(-1)
    for (const session of sessions) {
      const sessionDir = path.join(logsRoot, session)
      const isLatestSession = session === latestSession
      seenSessions?.add(sessionDir)
      if (isLatestSession) {
        coldSessionCache?.delete(sessionDir)
      }
      const cachedCold = isLatestSession ? undefined : coldSessionCache?.get(sessionDir)
      if (
        cachedCold &&
        nowMs >= cachedCold.checkedAtMs &&
        nowMs - cachedCold.checkedAtMs < COLD_SESSION_RECHECK_INTERVAL_MS
      ) {
        for (const meta of cachedCold.files) {
          if (meta.mtimeMs >= cutoffMs) {
            found.push({ ...meta, parse: parseClient })
          }
        }
        continue
      }
      const windows = await safeReaddir(sessionDir)
      const sessionFiles: ColdSessionFileMeta[] = []
      let latestMtimeMs = 0
      for (const win of windows) {
        if (!win.startsWith('window')) {
          continue
        }
        const hostDir = path.join(sessionDir, win, 'exthost', 'anysphere.cursor-agent-host')
        const files = await safeReaddir(hostDir)
        for (const name of files) {
          if (!name.startsWith(CURSOR_AGENT_HOST_LOG_PREFIX) || !name.endsWith('.log')) {
            continue
          }
          const filePath = path.join(hostDir, name)
          const info = await safeStat(filePath)
          if (!info) {
            continue
          }
          if (info.mtimeMs > latestMtimeMs) {
            latestMtimeMs = info.mtimeMs
          }
          const rel = path.relative(appDataRoot, filePath)
          const meta: ColdSessionFileMeta = {
            key: `${CURSOR_CLIENT_SCAN_PREFIX}${rel}`,
            filePath,
            size: info.size,
            mtimeMs: info.mtimeMs
          }
          sessionFiles.push(meta)
          if (info.mtimeMs >= cutoffMs) {
            found.push({ ...meta, parse: parseClient })
          }
        }
      }
      if (coldSessionCache && !isLatestSession) {
        if (latestMtimeMs < coldCutoffMs) {
          coldSessionCache.set(sessionDir, { checkedAtMs: nowMs, files: sessionFiles })
        } else {
          coldSessionCache.delete(sessionDir)
        }
      }
    }
    const moltenDir = path.join(appDataRoot, appDir, 'molten', 'logs')
    const moltenFiles = await safeReaddir(moltenDir)
    const daemonPaths = new Set<string>()
    for (const name of moltenFiles) {
      if (!MOLTEN_LOG_NAME.test(name)) {
        continue
      }
      const filePath = path.join(moltenDir, name)
      const info = await safeStat(filePath)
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
      for (const daemonPath of await readMoltenDaemonPaths(filePath, info.size, moltenDaemonCache)) {
        daemonPaths.add(path.resolve(daemonPath))
      }
    }
    if (userHomeDir) {
      for (const candidatePath of isolatedCursorDaemonLogCandidates(appDir, userHomeDir)) {
        daemonPaths.add(path.resolve(candidatePath))
      }
    }
    for (const daemonPath of daemonPaths) {
      if (seenDaemonPaths.has(daemonPath)) {
        continue
      }
      const info = await safeStat(daemonPath)
      if (!info || info.mtimeMs < cutoffMs) {
        continue
      }
      seenDaemonPaths.add(daemonPath)
      found.push({
        key: `${CURSOR_CLIENT_SCAN_PREFIX}daemon:${appDir}:${daemonPath}`,
        filePath: daemonPath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        parse: parseClient
      })
    }
  }
  if (coldSessionCache && seenSessions) {
    for (const key of coldSessionCache.keys()) {
      if (!seenSessions.has(key)) {
        coldSessionCache.delete(key)
      }
    }
  }
  return found.sort((a, b) => a.mtimeMs - b.mtimeMs)
}
