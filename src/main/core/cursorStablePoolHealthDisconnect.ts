// [INPUT] cursorClientDisconnectGuardCore::createCursorClientDisconnectGuard/ClientDisconnectWaveVerdict (POS: 断流波次守卫纯逻辑) ·
//         cursorNodeEvidenceParse::extractMoltenDaemonLogPaths/parseCursorClientLogLine/ClientDisconnectEvent (POS: 增量提取 molten 新增 daemon.log 路径与解析) ·
//         cursorNodeEvidenceStore::listCursorClientLogs/readLogFileTailInit/scanLogFile/LogSourceFile (POS: 节点稳定度台账热文件枚举与防撕裂续读) ·
//         cursorNodeEvidenceCore::ScanPosition (POS: 字节偏移 + 64B 文件头指纹类型) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/CursorDedicatedGroupName/resolveCursorDedicatedGroupForDataDir (POS: Sparkle 分组命名与客户端目录映射唯一出处) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: 稳定池原名剥离) ·
//         cursorStablePoolHealthCore::CURSOR_HEALTH_SETTLE_MS (POS: 新出口 60 秒站稳期常量) ·
//         systemPowerGuard::isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         config::getAppConfig
// [OUTPUT] CLIENT_DISCONNECT_POLL_INTERVAL_MS · CLIENT_DISCONNECT_HOT_FILE_MAX_AGE_MS · CLIENT_DISCONNECT_DISCOVERY_INTERVAL_MS · ClientDisconnectGuardDeps · pollClientDisconnectsOnce · clearClientDisconnectGroup · resetClientDisconnectGuard · stopClientDisconnectGuard · startClientDisconnectGuard
// [POS] Cursor 稳定池实时业务断流快路径运行时（零写盘、不改离线台账偏移、不重扫 21 天历史）：
//       每 10 秒仅续读近 10 分钟活跃热文件（首次遇存量文件直接定位 EOF 跳过历史），在 `molten.log` 增量行中顺手发现新 `daemon.log`（零重复整读），
//       按 `requestId` 去重、守 60s 站稳期与 15s 跨组防抖（待决波次精准单次定时唤醒，切成功才锁 60s 冷却），回调主切换执行器无重载切走并隔离。

import { stat } from 'fs/promises'
import { getAppConfig } from '../config'
import type { ScanPosition } from './cursorNodeEvidenceCore'
import {
  extractMoltenDaemonLogPaths,
  parseCursorClientLogLine,
  type ClientDisconnectEvent
} from './cursorNodeEvidenceParse'
import {
  listCursorClientLogs,
  readLogFileTailInit,
  scanLogFile,
  type LogSourceFile
} from './cursorNodeEvidenceStore'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  resolveCursorDedicatedGroupForDataDir,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'
import { CURSOR_HEALTH_SETTLE_MS } from './cursorStablePoolHealthCore'
import {
  createCursorClientDisconnectGuard,
  type ClientDisconnectWaveVerdict
} from './cursorClientDisconnectGuardCore'
import { isSystemPowerReady } from './systemPowerGuard'

/** 高频热文件尾读周期（10 秒）：轻量续读少量活跃文件新增字节，平衡响应速度与 CPU 开销。 */
export const CLIENT_DISCONNECT_POLL_INTERVAL_MS = 10_000

/** 仅枚举与续读近 10 分钟内更新过的 Cursor 客户端热日志，杜绝扫描 21 天历史目录。 */
export const CLIENT_DISCONNECT_HOT_FILE_MAX_AGE_MS = 10 * 60_000

/** 活跃热文件清单重新枚举间隔（60 秒；新增 `daemon.log` 由 `molten.log` 增量行实时发现，无需重扫目录）。 */
export const CLIENT_DISCONNECT_DISCOVERY_INTERVAL_MS = 60_000

const CURSOR_CLIENT_SCAN_PREFIX = 'cursor-client:'
const MIN_FLUSH_TIMER_MS = 50

export interface ClientDisconnectGuardDeps {
  readonly getActiveNode: (group: CursorDedicatedGroupName) => string
  readonly getActiveSinceMs: (group: CursorDedicatedGroupName, node: string) => number
  readonly isInLocalNetworkGrace: (nowMs: number) => boolean
  readonly onWave: (verdict: ClientDisconnectWaveVerdict) => Promise<boolean>
}

const guard = createCursorClientDisconnectGuard()
const positions = new Map<string, ScanPosition>()
let cachedSources: LogSourceFile[] = []
let lastDiscoveryAtMs = 0
let bootstrapped = false
let resetEpoch = 0
let timer: NodeJS.Timeout | undefined
let flushTimer: NodeJS.Timeout | undefined
let polling = false

function clearFlushTimer(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
}

function scheduleFlushWakeup(deps: ClientDisconnectGuardDeps, nowMs: number): void {
  clearFlushTimer()
  if (!timer) {
    return
  }
  const delayMs = guard.nextFlushDelayMs(nowMs)
  if (delayMs === undefined || delayMs >= CLIENT_DISCONNECT_POLL_INTERVAL_MS) {
    return
  }
  flushTimer = setTimeout(
    () => {
      flushTimer = undefined
      void pollClientDisconnectsOnce(deps).catch(() => undefined)
    },
    Math.max(MIN_FLUSH_TIMER_MS, delayMs)
  )
  flushTimer.unref()
}

function appDirFromSourceKey(key: string): string | undefined {
  if (!key.startsWith(CURSOR_CLIENT_SCAN_PREFIX)) {
    return undefined
  }
  const rest = key.slice(CURSOR_CLIENT_SCAN_PREFIX.length)
  return rest.split(/[\\/]/)[0] || undefined
}

function isMoltenKey(key: string): boolean {
  return key.includes('/molten/') || key.includes('\\molten\\')
}

function sourceTag(key: string): string {
  if (key.includes(':daemon:')) {
    return 'daemon'
  }
  if (isMoltenKey(key)) {
    return 'molten'
  }
  return 'agent-host'
}

export function clearClientDisconnectGroup(group: CursorDedicatedGroupName): void {
  guard.clearGroup(group)
}

/** 清空断流守卫内存状态与热文件偏移，但保留已启动的轮询定时器（防止运行期 reset 永久停摆）。 */
export function resetClientDisconnectGuard(): void {
  resetEpoch += 1
  clearFlushTimer()
  guard.reset()
  positions.clear()
  cachedSources = []
  lastDiscoveryAtMs = 0
  bootstrapped = false
}

/** 停止轮询定时器并彻底重置状态（仅用于测试清理或彻底停用）。 */
export function stopClientDisconnectGuard(): void {
  if (timer) {
    clearInterval(timer)
    timer = undefined
  }
  resetClientDisconnectGuard()
}

/** 单轮轻量尾读（导出供单测直接驱动时钟与依赖注入）。 */
export async function pollClientDisconnectsOnce(
  deps: ClientDisconnectGuardDeps,
  nowMs?: number,
  listSources: (atMs: number, maxAgeMs: number) => Promise<LogSourceFile[]> = listCursorClientLogs
): Promise<ClientDisconnectWaveVerdict[]> {
  if (polling || !isSystemPowerReady()) {
    return []
  }
  const hasExplicitNow = nowMs !== undefined
  const tickMs = nowMs ?? Date.now()
  polling = true
  const epoch = resetEpoch
  try {
    const { cursorBidiOptimize = true } = await getAppConfig().catch(() => ({
      cursorBidiOptimize: true
    }))
    if (epoch !== resetEpoch || cursorBidiOptimize === false) {
      return []
    }
    const needDiscovery =
      !bootstrapped ||
      cachedSources.length === 0 ||
      tickMs < lastDiscoveryAtMs ||
      tickMs - lastDiscoveryAtMs >= CLIENT_DISCONNECT_DISCOVERY_INTERVAL_MS
    if (needDiscovery) {
      const discovered = await listSources(tickMs, CLIENT_DISCONNECT_HOT_FILE_MAX_AGE_MS)
      if (epoch !== resetEpoch) {
        return []
      }
      cachedSources = discovered
      lastDiscoveryAtMs = tickMs
      const alive = new Set(cachedSources.map((item) => item.key))
      for (const key of positions.keys()) {
        if (!alive.has(key)) {
          positions.delete(key)
        }
      }
    }
    const isInitialSeed = !bootstrapped
    bootstrapped = true

    const collected: {
      group: CursorDedicatedGroupName
      node: string
      atMs: number
      requestId?: string
      source: string
    }[] = []
    const discoveredDaemons: { appDir: string; daemonPath: string }[] = []

    for (const cached of cachedSources) {
      const info = await stat(cached.filePath).catch(() => undefined)
      if (epoch !== resetEpoch) {
        return []
      }
      if (!info) {
        positions.delete(cached.key)
        continue
      }
      const source: LogSourceFile = { ...cached, size: info.size, mtimeMs: info.mtimeMs }
      const known = positions.get(source.key)
      if (!known && isInitialSeed) {
        // 首次接入全部存量热文件直接定位 EOF（零历史回放）；后续新发现的文件从头读（靠 90s 陈旧窗过滤）。
        const tail = await readLogFileTailInit(source)
        if (epoch !== resetEpoch) {
          return []
        }
        if (tail) {
          positions.set(source.key, tail)
        }
        continue
      }
      const moltenAppDir = isMoltenKey(source.key) ? appDirFromSourceKey(source.key) : undefined
      const onLine = moltenAppDir
        ? (line: string): void => {
            if (line.includes('spawned agent-host-daemon')) {
              for (const daemonPath of extractMoltenDaemonLogPaths(line)) {
                discoveredDaemons.push({ appDir: moltenAppDir, daemonPath })
              }
            }
          }
        : undefined
      const { position, events } = await scanLogFile(source, known, onLine)
      if (epoch !== resetEpoch) {
        return []
      }
      if (position) {
        positions.set(source.key, position)
      }
      for (const event of events) {
        if (event.kind !== 'client-disconnect' || !event.group) {
          continue
        }
        const group = event.group as CursorDedicatedGroupName
        const activeNode = deps.getActiveNode(group)
        if (!activeNode || originalNodeNameOf(activeNode) === undefined) {
          continue
        }
        const sinceMs = deps.getActiveSinceMs(group, activeNode)
        if (sinceMs > 0 && event.atMs - sinceMs < CURSOR_HEALTH_SETTLE_MS) {
          continue
        }
        collected.push({
          group,
          node: activeNode,
          atMs: event.atMs,
          ...(event.requestId ? { requestId: event.requestId } : {}),
          source: sourceTag(source.key)
        })
      }
    }

    if (discoveredDaemons.length > 0) {
      const knownKeys = new Set(cachedSources.map((item) => item.key))
      for (const { appDir, daemonPath } of discoveredDaemons) {
        const key = `${CURSOR_CLIENT_SCAN_PREFIX}daemon:${appDir}:${daemonPath}`
        if (knownKeys.has(key)) {
          continue
        }
        const info = await stat(daemonPath).catch(() => undefined)
        if (epoch !== resetEpoch) {
          return []
        }
        if (!info) {
          continue
        }
        const group = resolveCursorDedicatedGroupForDataDir(appDir)
        const parse = (line: string): ClientDisconnectEvent | undefined => {
          const event = parseCursorClientLogLine(line)
          return event ? { ...event, group } : undefined
        }
        cachedSources.push({ key, filePath: daemonPath, size: info.size, mtimeMs: info.mtimeMs, parse })
        knownKeys.add(key)
      }
    }

    if (deps.isInLocalNetworkGrace(tickMs)) {
      for (const group of CURSOR_DEDICATED_GROUP_NAMES) {
        guard.clearGroup(group)
      }
      clearFlushTimer()
      return []
    }

    // 必须先按时间升序把全部组的新增断流喂入守卫，再统一 flush，确保同轮到达的跨组事件能彼此拦截。
    collected.sort((a, b) => a.atMs - b.atMs)
    for (const signal of collected) {
      guard.ingest(signal, tickMs)
    }
    const verdicts = guard.flush(tickMs)
    const completionNow = hasExplicitNow ? (): number => tickMs : Date.now
    for (const verdict of verdicts) {
      void deps
        .onWave(verdict)
        .then((switched) => {
          guard.completeWave(verdict, switched, completionNow())
        })
        .catch(() => {
          guard.completeWave(verdict, false, completionNow())
        })
    }
    scheduleFlushWakeup(deps, tickMs)
    return verdicts
  } finally {
    polling = false
  }
}

/** 幂等启动每 10 秒一次的热文件真实断流巡检。 */
export function startClientDisconnectGuard(deps: ClientDisconnectGuardDeps): void {
  if (timer) {
    return
  }
  timer = setInterval(() => {
    void pollClientDisconnectsOnce(deps).catch(() => undefined)
  }, CLIENT_DISCONNECT_POLL_INTERVAL_MS)
  timer.unref()
}
