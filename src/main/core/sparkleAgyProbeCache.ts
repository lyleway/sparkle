// [INPUT] dataDir()/sparkle-agy-nodes.json ·
//         utils/atomicFile::writeFileAtomic (POS: 持久化状态的落盘原语) ·
//         utils/bestEffortLog::bestEffortLog (POS: 永不 reject 的日志包装) ·
//         utils/errorMessage::describeError/isMissingFileError (POS: 失败路径上的异常文本化与分类) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] loadSparkleAgyProbeCache · saveSparkleAgyProbeCache
// [POS] agy 节点探测缓存的唯一读写入口：TTL 决定「多久之后必须重测」，与探测/巡检编排解耦。
// 文件缺失按空缓存，损坏或读不了按空缓存并留一行日志（已验证节点的记录丢了，之后只能重测）；写盘走原子写，进程中途退出不会留下写了一半的文件。

import { readFile } from 'fs/promises'
import path from 'path'
import { writeFileAtomic } from '../utils/atomicFile'
import { bestEffortLog } from '../utils/bestEffortLog'
import { dataDir } from '../utils/dirs'
import { describeError, isMissingFileError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import type { AgyNodeProbeRecord } from './sparkleAgyProviderCore'

const CACHE_FILENAME = 'sparkle-agy-nodes.json'

// 日志只用于诊断：写不出（磁盘满 / 权限）不能让读缓存的流程跟着中断。
const writeLog = bestEffortLog(appendAppLog)

const USABLE_CACHE_TTL_MS = 12 * 60 * 60 * 1000
/**
 * 不可用结论只保持 30 分钟：实测这种 400 是**时变**的（同节点 20 分钟内 400 → 200），
 * 缓存太久会让节点被误判封死半天。
 */
const UNUSABLE_CACHE_TTL_MS = 30 * 60 * 1000

function cacheFilePath(): string {
  return path.join(dataDir(), CACHE_FILENAME)
}

function isCacheRecordFresh(record: AgyNodeProbeRecord, nowMs: number): boolean {
  const ttl = record.usable ? USABLE_CACHE_TTL_MS : UNUSABLE_CACHE_TTL_MS
  return nowMs - record.checkedAt < ttl
}

export async function loadSparkleAgyProbeCache(
  nowMs: number = Date.now()
): Promise<Map<string, AgyNodeProbeRecord>> {
  try {
    const raw = JSON.parse(await readFile(cacheFilePath(), 'utf8')) as Record<
      string,
      AgyNodeProbeRecord
    >
    const map = new Map<string, AgyNodeProbeRecord>()
    for (const [key, val] of Object.entries(raw)) {
      if (
        val &&
        typeof val.usable === 'boolean' &&
        typeof val.rttMs === 'number' &&
        typeof val.checkedAt === 'number' &&
        isCacheRecordFresh(val, nowMs)
      ) {
        map.set(key, val)
      }
    }
    return map
  } catch (error) {
    // 文件不存在是首次运行的常态；其它失败（损坏、权限）意味着已验证节点的记录丢了，留一行日志。
    if (!isMissingFileError(error)) {
      await writeLog(
        `[SparkleAgyProbe]: probe cache unreadable, starting empty: ${describeError(error)}\n`
      )
    }
    return new Map()
  }
}

export async function saveSparkleAgyProbeCache(
  cache: ReadonlyMap<string, AgyNodeProbeRecord>
): Promise<void> {
  const serialized = Object.fromEntries(cache.entries())
  await writeFileAtomic(cacheFilePath(), JSON.stringify(serialized, null, 2))
}
