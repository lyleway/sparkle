// [INPUT] dataDir()/cursor-node-evidence.json · logDir()/core-*.log (mihomo 核心日志) · utils/dirs::dataDir/logDir ·
//         cursorNodeEvidenceParse::parseCursorLogLine/CursorLogEvent (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceCore (POS: 节点稳定度台账的纯逻辑)
// [OUTPUT] refreshCursorNodeEvidence
// [POS] 节点稳定度台账的 IO：把核心日志里还没读过的部分增量并入台账、结算已过系统性观察窗的失败并落盘，给出每个节点的稳定度证据。
// 首次运行会回填磁盘上现存的全部核心日志（上百 MB，实测不到 1 秒），之后每次只读各文件新增的完整行。
// 台账内存为准、写穿到磁盘，重启后接着上次的读取位置继续；文件缺失、损坏或不可读都按「没有证据」处理，
// 日志目录读不到时稳定池照旧挑座位，只是少了稳定度这一项排序依据。永不抛出。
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
  flushPendingFailures,
  openEventWindow,
  parseEvidenceLedger,
  pruneEvidenceLedger,
  recordCursorLogEvent,
  scoreNodeEvidence,
  type EventWindow,
  type EvidenceLedger,
  type NodeEvidence,
  type ScanPosition
} from './cursorNodeEvidenceCore'
import { parseCursorLogLine, type CursorLogEvent } from './cursorNodeEvidenceParse'

const LEDGER_FILENAME = 'cursor-node-evidence.json'
const CORE_LOG_NAME = /^core-.*\.log$/
/** 单次读取的块大小：块内的行在同一个同步段里解析完，块越大事件循环被占得越久。 */
const READ_CHUNK_BYTES = 1024 * 1024
/** 文件开头取这么多字节做指纹：每行以纳秒精度的时间戳起头，这段足以把文件的任意两个开头区分开。 */
const HEAD_FINGERPRINT_BYTES = 64
const NEWLINE = 0x0a

/** 首次访问时从磁盘载入，之后以内存为准。 */
let current: Promise<EvidenceLedger> | undefined
/** 写盘串行化：重叠的写入会交错出损坏的 JSON；排队后最后一次快照即最终内容。 */
let persisting: Promise<void> = Promise.resolve()
let refreshing: Promise<ReadonlyMap<string, NodeEvidence>> | undefined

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

/** 按修改时间从旧到新：核心日志按大小轮转、文件名不带零填充日期，名字排序不等于时间顺序，而事件必须按时间喂入。 */
async function listCoreLogs(): Promise<Array<{ name: string; size: number }>> {
  const names = (await readdir(logDir())).filter((name) => CORE_LOG_NAME.test(name))
  const stats = await Promise.all(
    names.map(async (name) => {
      const { size, mtimeMs } = await stat(path.join(logDir(), name))
      return { name, size, mtimeMs }
    })
  )
  return stats.sort((a, b) => a.mtimeMs - b.mtimeMs)
}

async function readHead(handle: FileHandle): Promise<string> {
  const buffer = Buffer.alloc(HEAD_FINGERPRINT_BYTES)
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
  return buffer.toString('hex', 0, bytesRead)
}

/**
 * 读 `[from, size)` 里的完整行并解析成事件列表，返回已消费到的字节位置（只落到最后一个换行）。
 * 先暂存事件、待外层复核文件开头未被中途裁剪后再统一入账，防止服务原地裁头与分块读取撞车造成撕裂提交。
 */
async function readEvents(
  handle: FileHandle,
  from: number,
  size: number
): Promise<{ consumed: number; events: CursorLogEvent[] }> {
  let consumed = from
  const events: CursorLogEvent[] = []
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
        const event = parseCursorLogLine(line)
        if (event) {
          events.push(event)
        }
      }
      carry = Buffer.from(data.subarray(lastNewline + 1))
      consumed = position - carry.length
    }
  } catch {
    // 读到一半出错：已解析的部分都在 consumed 之内，外层校验开头一致后才入账
  }
  return { consumed, events }
}

/**
 * 续读一份核心日志，返回新的读取位置；读不了（比如核心以 root 运行时日志无权读取）就原样返回旧位置，别连累其余文件。
 * 开头与上次不同、或文件比上次读到的位置还短，说明它被裁剪、截断或同名重建过，旧位置已不可信，只能从头读。
 * 读取结束后复核开头：若中途恰好撞上原地裁剪，不提交撕裂结果，立即按新开头重读一次。
 */
async function scanFile(
  ledger: EvidenceLedger,
  file: string,
  known: ScanPosition | undefined,
  initialSize: number,
  window: EventWindow
): Promise<ScanPosition | undefined> {
  const handle = await open(file, 'r').catch(() => undefined)
  if (!handle) {
    return known
  }
  try {
    let size = initialSize
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headBefore = await readHead(handle)
      const from =
        attempt === 0 && known?.head === headBefore && known.offset <= size ? known.offset : 0
      const { consumed, events } = await readEvents(handle, from, size)
      const headAfter = await readHead(handle)
      if (headAfter === headBefore) {
        for (const event of events) {
          recordCursorLogEvent(ledger, event, window)
        }
        return { offset: consumed, head: headBefore }
      }
      // 读取途中发生了原地裁剪：丢弃本轮未提交的事件，用最新文件大小重读一次
      size = (await stat(file)).size
    }
    return known
  } catch {
    return known
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function absorbNewLogLines(ledger: EvidenceLedger, nowMs: number): Promise<boolean> {
  const watermarkBefore = ledger.watermarkMs
  const pendingBefore = ledger.pendingFailures.length
  const window = openEventWindow(ledger, nowMs)
  let changed = false
  const files = await listCoreLogs()
  for (const { name, size } of files) {
    const known = ledger.scanned[name]
    const next = await scanFile(ledger, path.join(logDir(), name), known, size, window)
    if (next && !(known && next.offset === known.offset && next.head === known.head)) {
      ledger.scanned[name] = next
      changed = true
    }
  }
  flushPendingFailures(ledger, nowMs)
  // 日志被清理后不再保留它的读取位置，台账不会随历史文件无限增长
  const present = new Set(files.map((file) => file.name))
  for (const name of Object.keys(ledger.scanned)) {
    if (!present.has(name)) {
      delete ledger.scanned[name]
      changed = true
    }
  }
  return (
    changed ||
    ledger.watermarkMs !== watermarkBefore ||
    ledger.pendingFailures.length !== pendingBefore
  )
}

async function runRefresh(nowMs: number): Promise<ReadonlyMap<string, NodeEvidence>> {
  const ledger = await (current ??= readLedger())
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
