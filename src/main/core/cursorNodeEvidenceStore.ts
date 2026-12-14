// [INPUT] dataDir()/cursor-node-evidence.json · logDir()/core-*.log (mihomo 核心日志) · utils/dirs::dataDir/logDir ·
//         cursorNodeEvidenceParse::parseCursorLogLine (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceCore (POS: 节点稳定度台账的纯逻辑)
// [OUTPUT] refreshCursorNodeEvidence
// [POS] 节点稳定度台账的 IO：把核心日志里还没读过的部分增量并入台账、落盘，并给出每个节点的稳定度证据。
// 首次运行会回填磁盘上现存的全部核心日志（上百 MB，实测不到 1 秒），之后每次只读各文件新增的完整行。
// 台账内存为准、写穿到磁盘，重启后接着上次的读取位置继续；文件缺失、损坏或不可读都按「没有证据」处理，
// 日志目录读不到时稳定池照旧挑座位，只是少了稳定度这一项排序依据。永不抛出。

import { open, readdir, readFile, rename, stat, writeFile } from 'fs/promises'
import path from 'path'
import { dataDir, logDir } from '../utils/dirs'
import {
  emptyEvidenceLedger,
  parseEvidenceLedger,
  pruneEvidenceLedger,
  recordCursorLogEvent,
  scoreNodeEvidence,
  type EvidenceLedger,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
import { parseCursorLogLine } from './cursorNodeEvidenceParse'

const LEDGER_FILENAME = 'cursor-node-evidence.json'
const CORE_LOG_NAME = /^core-.*\.log$/
/** 单次读取的块大小：块内的行在同一个同步段里解析完，块越大事件循环被占得越久。 */
const READ_CHUNK_BYTES = 1024 * 1024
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

/**
 * 读 `[from, size)` 里的完整行并记入台账，返回已消费到的字节位置。只消费到最后一个换行：
 * 半行留给下次，且按字节在换行处切分，不会把多字节字符劈开。读到一半出错就停在已处理的位置，保证不重复计数。
 */
async function scanFile(
  ledger: EvidenceLedger,
  file: string,
  from: number,
  size: number
): Promise<number> {
  // 核心以 root 运行时日志可能读不了：跳过这个文件，别连累其余文件
  const handle = await open(file, 'r').catch(() => undefined)
  if (!handle) {
    return from
  }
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
          recordCursorLogEvent(ledger, event)
        }
      }
      carry = Buffer.from(data.subarray(lastNewline + 1))
      consumed = position - carry.length
    }
  } catch {
    // 读到一半出错：已入账的部分都在 consumed 之内，下次从这里继续
  } finally {
    await handle.close().catch(() => undefined)
  }
  return consumed
}

async function absorbNewLogLines(ledger: EvidenceLedger): Promise<boolean> {
  let changed = false
  const files = await listCoreLogs()
  for (const { name, size } of files) {
    const known = ledger.scanned[name] ?? 0
    // 文件比上次读到的位置还短，说明被截断或同名重建，只能从头读
    const from = known > size ? 0 : known
    if (from !== known) {
      ledger.scanned[name] = from
      changed = true
    }
    if (from === size) {
      continue
    }
    const consumed = await scanFile(ledger, path.join(logDir(), name), from, size)
    if (consumed !== from) {
      ledger.scanned[name] = consumed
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
  return changed
}

async function runRefresh(nowMs: number): Promise<ReadonlyMap<string, NodeEvidence>> {
  const ledger = await (current ??= readLedger())
  try {
    const changed = await absorbNewLogLines(ledger)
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
