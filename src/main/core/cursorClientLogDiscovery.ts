// [INPUT] cursorH2CloseDiag::CursorH2CloseDiagIndex (POS: 可选 HTTP/2 关流诊断协议层佐证索引) ·
//         cursorNodeEvidenceParse::extractMoltenDaemonLogPaths/parseCursorClientLogLine/parseCursorMoltenLogLine/ClientDisconnectEvent/CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorProxyGroup::resolveCursorDedicatedGroupForDataDir (POS: Cursor 客户端目录到专用组的映射)
// [OUTPUT] LogSourceFile · MoltenDaemonCacheEntry · readLogFileHead · readLogFileChunkedLines · discoverCursorClientLogs
// [POS] Cursor 客户端日志枚举与安全分块读取工具（无全局状态、零 Electron 依赖）：
//       提供 64B 文件头指纹读取、防多字节字符撕裂的按行分块读取、`molten.log*` 增量 `daemon.log` 路径提取，
//       以及 `Cursor*/logs/.../Cursor Agent Host.*.log`、`molten/logs/molten.log*` 和其派生 `daemon.log` 的统一枚举与按组解析器装配（支持可选实时 `h2-close-diag` getter）。

import type { Stats } from 'fs'
import { open, readdir, stat } from 'fs/promises'
import type { FileHandle } from 'fs/promises'
import path from 'path'
import type { CursorH2CloseDiagIndex } from './cursorH2CloseDiag'
import {
  extractMoltenDaemonLogPaths,
  parseCursorClientLogLine,
  parseCursorMoltenLogLine,
  type ClientDisconnectEvent,
  type CursorLogEvent
} from './cursorNodeEvidenceParse'
import { resolveCursorDedicatedGroupForDataDir } from './cursorProxyGroup'

const MOLTEN_LOG_NAME = /^molten\.log(?:\.\d+)?$/
const CURSOR_CLIENT_DIR_PREFIX = 'Cursor'
const CURSOR_AGENT_HOST_LOG_PREFIX = 'Cursor Agent Host.'
const CURSOR_CLIENT_SCAN_PREFIX = 'cursor-client:'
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

/**
 * 扫描应用数据根目录下的所有 Cursor* 实例热日志（按修改时间升序）：
 * 1) `logs/<session>/window*\/exthost/anysphere.cursor-agent-host/Cursor Agent Host.*.log`
 * 2) `molten/logs/molten.log*` 及其派生的 `agent-host-daemon/daemon.log`
 * 传入 `getH2Diag` 实时 getter 时，允许 `parseCursorClientLogLine` 对带 `requestId` 的 `connectCode="Canceled"` 执行协议层强拆佐证。
 */
export async function discoverCursorClientLogs(
  appDataRoot: string,
  nowMs: number,
  maxAgeMs: number,
  moltenDaemonCache: Map<string, MoltenDaemonCacheEntry>,
  getH2Diag?: () => CursorH2CloseDiagIndex | undefined
): Promise<LogSourceFile[]> {
  const cutoffMs = nowMs - maxAgeMs
  const found: LogSourceFile[] = []
  const topEntries = await safeReaddir(appDataRoot)
  for (const appDir of topEntries) {
    if (!appDir.startsWith(CURSOR_CLIENT_DIR_PREFIX)) {
      continue
    }
    const group = resolveCursorDedicatedGroupForDataDir(appDir)
    const parseClient = (line: string): ClientDisconnectEvent | undefined => {
      const h2Diag = getH2Diag?.()
      const event = parseCursorClientLogLine(
        line,
        h2Diag ? { confirmCanceledAbruptFin: (atMs) => h2Diag.isAbruptFinAt(group, atMs) } : undefined
      )
      return event ? { ...event, group } : undefined
    }
    const parseMolten = (line: string): ClientDisconnectEvent | undefined => {
      const event = parseCursorMoltenLogLine(line)
      return event ? { ...event, group } : undefined
    }
    const logsRoot = path.join(appDataRoot, appDir, 'logs')
    const sessions = await safeReaddir(logsRoot)
    for (const session of sessions) {
      const sessionDir = path.join(logsRoot, session)
      const windows = await safeReaddir(sessionDir)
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
        daemonPaths.add(daemonPath)
      }
    }
    for (const daemonPath of daemonPaths) {
      const info = await safeStat(daemonPath)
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
