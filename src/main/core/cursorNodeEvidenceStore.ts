// [INPUT] dataDir()/cursor-node-evidence.json · logDir()/core-*.log (mihomo 核心日志) · utils/dirs::dataDir/logDir ·
//         cursorNodeEvidenceParse::parseCursorLogLine (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceCore (POS: 节点稳定度台账的纯逻辑)
// [OUTPUT] refreshCursorNodeEvidence
// [POS] 节点稳定度台账的 IO：把核心日志里还没读过的部分增量并入台账、落盘，并给出每个节点的稳定度证据。
// 首次运行会回填磁盘上现存的全部核心日志（上百 MB，实测不到 1 秒），之后每次只读各文件新增的完整行。
// 台账内存为准、写穿到磁盘，重启后接着上次的读取位置继续；文件缺失、损坏或不可读都按「没有证据」处理，
// 日志目录读不到时稳定池照旧挑座位，只是少了稳定度这一项排序依据。永不抛出。
//
// 为什么读取位置要连同文件开头一起记：内核运行期间日志服务会从头部原地裁剪核心日志（文件不换、仍在增长），
// 字节位置随之错位——文件只要重新长过旧位置，光比大小就看不出被裁剪过，会跳过中间一段没读过的内容。
// 开头变了就整份重读，重读到的旧行由台账的时间水位线滤掉，所以重读是幂等的。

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
  type EventWindow,
  type EvidenceLedger,
  type NodeEvidence,
  type ScanPosition
} from './cursorNodeEvidenceCore'
import { parseCursorLogLine } from './cursorNodeEvidenceParse'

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
 * 读 `[from, size)` 里的完整行并记入台账，返回已消费到的字节位置。只消费到最后一个换行：
 * 半行留给下次，且按字节在换行处切分，不会把多字节字符劈开。读到一半出错就停在已处理的位置，保证不重复计数。
 */
async function readEvents(
  handle: FileHandle,
  ledger: EvidenceLedger,
  from: number,
  size: number,
  window: EventWindow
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
        const event = parseCursorLogLine(line)
        if (event) {
          recordCursorLogEvent(ledger, event, window)
        }
      }
      carry = Buffer.from(data.subarray(lastNewline + 1))
      consumed = position - carry.length
    }
  } catch {
    // 读到一半出错：已入账的部分都在 consumed 之内，下次从这里继续
  }
  return consumed
}

/**
 * 续读一份核心日志，返回新的读取位置；读不了（比如核心以 root 运行时日志无权读取）就原样返回旧位置，别连累其余文件。
 * 开头与上次不同、或文件比上次读到的位置还短，说明它被裁剪、截断或同名重建过，旧位置已不可信，只能从头读。
 */
async function scanFile(
  ledger: EvidenceLedger,
  file: string,
  known: ScanPosition | undefined,
  size: number,
  window: EventWindow
): Promise<ScanPosition | undefined> {
  const handle = await open(file, 'r').catch(() => undefined)
  if (!handle) {
    return known
  }
  try {
    // 指纹必须在读内容之前取：读的过程中日志若又被裁剪，记下的是旧开头，下一轮自然判为已变
    const head = await readHead(handle)
    const from = known?.head === head && known.offset <= size ? known.offset : 0
    return { offset: await readEvents(handle, ledger, from, size, window), head }
  } catch {
    return known
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function absorbNewLogLines(ledger: EvidenceLedger, nowMs: number): Promise<boolean> {
  const watermarkBefore = ledger.watermarkMs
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
  // 日志被清理后不再保留它的读取位置，台账不会随历史文件无限增长
  const present = new Set(files.map((file) => file.name))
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
