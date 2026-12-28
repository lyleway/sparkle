// [INPUT] cursorClientDisconnectGuardCore::createCursorClientDisconnectGuard/ClientDisconnectCorroboration/ClientDisconnectWaveVerdict/LoneDisconnectDiagRequest (POS: 断流波次与孤立诊断守卫纯逻辑) ·
//         cursorClientLogDiscovery::createCursorClientLineParser (POS: 共享按组客户端断连解析器与连接出生时刻溯源) ·
//         cursorClientLogParse::parseCursorMoltenCorroborationAtMs (POS: Molten 后台流并发掉线佐证解析) ·
//         cursorH2CloseDiag::readCursorH2CloseDiag/CursorH2CloseDiagIndex (POS: 可选 HTTP/2 关流诊断协议层佐证与多会话塌方判定) ·
//         cursorNodeEvidenceParse::extractMoltenDaemonLogPaths (POS: 增量提取 molten 新增 daemon.log 路径) ·
//         cursorNodeEvidenceStore::listCursorClientLogs/readLogFileTailInit/scanLogFile/LogSourceFile (POS: 节点稳定度台账热文件枚举与防撕裂续读) ·
//         cursorNodeEvidenceCore::CONNECTION_BIRTH_SWITCH_MARGIN_MS/ScanPosition (POS: 切叶握手重叠余量与扫描位置类型) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/CursorDedicatedGroupName/resolveCursorDedicatedGroupForDataDir (POS: Sparkle 分组命名与客户端目录映射唯一出处) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: 稳定池原名剥离) ·
//         cursorStablePoolHealthCore::CURSOR_HEALTH_SETTLE_MS (POS: 新出口 60 秒站稳期常量) ·
//         systemPowerGuard::isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         config::getAppConfig
// [OUTPUT] CLIENT_DISCONNECT_POLL_INTERVAL_MS · CLIENT_DISCONNECT_HOT_FILE_MAX_AGE_MS · CLIENT_DISCONNECT_DISCOVERY_INTERVAL_MS · ClientDisconnectGuardDeps · ingestClientDisconnectCorroboration · pollClientDisconnectsOnce · clearClientDisconnectGroup · resetClientDisconnectGuard · stopClientDisconnectGuard · startClientDisconnectGuard
// [POS] Cursor 稳定池实时业务断流快路径运行时（零写盘、不改离线台账偏移、不重扫 21 天历史）：
//       每 10 秒仅续读近 10 分钟活跃热文件（首次遇存量文件直接定位 EOF 跳过历史；空闲轮零 I/O，有文件增长时先按需刷新 `h2-close-diag.jsonl` 佐证未见 `GOAWAY` 的活跃 TCP FIN 强拆与连接出生时刻再扫增量行），
//       在 `molten.log` 增量行中顺手发现新 `daemon.log`（零重复整读），
//       按 `requestId` 去重、按连接出生时刻 `bornAtMs` 拦截前任节点的滞留老连接（`bornAtMs < switchedAtMs + 5s`）、守 60s 站稳期与 15s 跨组防抖（待决波次精准单次定时唤醒，切成功才锁 60s 冷却），回调主切换执行器无重载切走并隔离。

import type { Stats } from 'fs'
import { stat } from 'fs/promises'
import path from 'path'
import { getAppConfig } from '../config'
import {
  createCursorClientDisconnectGuard,
  type ClientDisconnectCorroboration,
  type ClientDisconnectWaveVerdict,
  type LoneDisconnectDiagRequest
} from './cursorClientDisconnectGuardCore'
import { createCursorClientLineParser } from './cursorClientLogDiscovery'
import { parseCursorMoltenCorroborationAtMs } from './cursorClientLogParse'
import { readCursorH2CloseDiag, type CursorH2CloseDiagIndex } from './cursorH2CloseDiag'
import { CONNECTION_BIRTH_SWITCH_MARGIN_MS, type ScanPosition } from './cursorNodeEvidenceCore'
import { extractMoltenDaemonLogPaths } from './cursorNodeEvidenceParse'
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
  /** 最近一次切入当前节点的时刻（未发生切叶时为 0）：用于拦截前任节点滞留老连接断流嫁祸新节点。 */
  readonly getActiveSwitchedAtMs?: (group: CursorDedicatedGroupName, node: string) => number
  readonly isInLocalNetworkGrace: (nowMs: number) => boolean
  readonly onWave: (verdict: ClientDisconnectWaveVerdict) => Promise<boolean>
  /** 满 15s 无跨组波动且未升级波次的孤立单次断流诊断回调（限频 60s/组）。 */
  readonly onLoneDisconnect?: (req: LoneDisconnectDiagRequest) => Promise<void>
  /** 可选 `h2-close-diag.jsonl` 路径覆盖（缺省读 `defaultCursorH2CloseDiagPath()`，测试可显式注入）。 */
  readonly h2DiagPath?: string
}

const guard = createCursorClientDisconnectGuard()
const positions = new Map<string, ScanPosition>()
const scannedMtimeMs = new Map<string, number>()
const turnStarts = new Map<string, number>()
let cachedSources: LogSourceFile[] = []
let currentH2Diag: CursorH2CloseDiagIndex | undefined
let activeDeps: ClientDisconnectGuardDeps | undefined
let lastDiscoveryAtMs = 0
let bootstrapped = false
let resetEpoch = 0
let timer: NodeJS.Timeout | undefined
let flushTimer: NodeJS.Timeout | undefined
let polling = false

async function safeStat(filePath: string): Promise<Stats | undefined> {
  try {
    return await stat(filePath)
  } catch {
    return undefined
  }
}

async function isCursorBidiOptimizeEnabled(): Promise<boolean> {
  try {
    const { cursorBidiOptimize = true } = await getAppConfig()
    return cursorBidiOptimize !== false
  } catch {
    return true
  }
}

async function dispatchWave(
  deps: ClientDisconnectGuardDeps,
  verdict: ClientDisconnectWaveVerdict,
  completionNow: () => number
): Promise<void> {
  let switched: boolean
  try {
    switched = await deps.onWave(verdict)
  } catch {
    switched = false
  }
  guard.completeWave(verdict, switched, completionNow())
}

function clearFlushTimer(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
}

async function runScheduledPoll(deps: ClientDisconnectGuardDeps): Promise<void> {
  try {
    await pollClientDisconnectsOnce(deps)
  } catch {
    // 后台定时器兜底吞错，绝不中断主进程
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
      void runScheduledPoll(deps)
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

/** 由 mihomo 实时告警流或外围模块喂入同节点隧道黑洞佐证（单独自绝不切走，仅加速单轮真实断流确认）。 */
export function ingestClientDisconnectCorroboration(
  signal: ClientDisconnectCorroboration,
  nowMs: number = Date.now()
): void {
  guard.ingestCorroboration(signal, nowMs)
  if (activeDeps) {
    scheduleFlushWakeup(activeDeps, nowMs)
  }
}

/** 清空断流守卫内存状态与热文件偏移，但保留已启动的轮询定时器（防止运行期 reset 永久停摆）。 */
export function resetClientDisconnectGuard(): void {
  resetEpoch += 1
  clearFlushTimer()
  guard.reset()
  positions.clear()
  scannedMtimeMs.clear()
  turnStarts.clear()
  cachedSources = []
  currentH2Diag = undefined
  lastDiscoveryAtMs = 0
  bootstrapped = false
}

/** 停止轮询定时器并彻底重置状态（仅用于测试清理或彻底停用）。 */
export function stopClientDisconnectGuard(): void {
  if (timer) {
    clearInterval(timer)
    timer = undefined
  }
  activeDeps = undefined
  resetClientDisconnectGuard()
}

/** 单轮轻量尾读（导出供单测直接驱动时钟与依赖注入）。 */
export async function pollClientDisconnectsOnce(
  deps: ClientDisconnectGuardDeps,
  nowMs?: number,
  listSources: (
    atMs: number,
    maxAgeMs: number,
    getH2Diag?: () => CursorH2CloseDiagIndex | undefined,
    turnStartsMap?: Map<string, number>
  ) => Promise<LogSourceFile[]> = listCursorClientLogs
): Promise<ClientDisconnectWaveVerdict[]> {
  if (polling || !isSystemPowerReady()) {
    return []
  }
  const hasExplicitNow = nowMs !== undefined
  const tickMs = nowMs ?? Date.now()
  polling = true
  const epoch = resetEpoch
  const getH2Diag = (): CursorH2CloseDiagIndex | undefined => currentH2Diag
  try {
    const enabled = await isCursorBidiOptimizeEnabled()
    if (epoch !== resetEpoch || !enabled) {
      return []
    }
    const needDiscovery =
      !bootstrapped ||
      cachedSources.length === 0 ||
      tickMs < lastDiscoveryAtMs ||
      tickMs - lastDiscoveryAtMs >= CLIENT_DISCONNECT_DISCOVERY_INTERVAL_MS
    if (needDiscovery) {
      const discovered = await listSources(
        tickMs,
        CLIENT_DISCONNECT_HOT_FILE_MAX_AGE_MS,
        getH2Diag,
        turnStarts
      )
      if (epoch !== resetEpoch) {
        return []
      }
      cachedSources = discovered
      lastDiscoveryAtMs = tickMs
      const alive = new Set(cachedSources.map((item) => item.key))
      for (const key of positions.keys()) {
        if (!alive.has(key)) {
          positions.delete(key)
          scannedMtimeMs.delete(key)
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
    const corroborations: ClientDisconnectCorroboration[] = []
    const discoveredDaemons: { appDir: string; daemonPath: string }[] = []
    const toScan: { source: LogSourceFile; known: ScanPosition | undefined }[] = []

    for (const cached of cachedSources) {
      const info = await safeStat(cached.filePath)
      if (epoch !== resetEpoch) {
        return []
      }
      if (!info) {
        positions.delete(cached.key)
        scannedMtimeMs.delete(cached.key)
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
          scannedMtimeMs.set(source.key, info.mtimeMs)
        }
        continue
      }
      if (!known || info.size !== known.offset || info.mtimeMs !== scannedMtimeMs.get(source.key)) {
        toScan.push({ source, known })
      }
    }

    const pendingLoneDiags = guard.listPendingLoneDiags()
    if (toScan.length > 0 || pendingLoneDiags.length > 0) {
      currentH2Diag = await readCursorH2CloseDiag(deps.h2DiagPath)
      if (epoch !== resetEpoch) {
        return []
      }
    }
    if (currentH2Diag && pendingLoneDiags.length > 0) {
      for (const pending of pendingLoneDiags) {
        if (
          deps.getActiveNode(pending.group) === pending.node &&
          currentH2Diag.hasMultiSessionCollapseAt(pending.group, pending.atMs)
        ) {
          corroborations.push({
            group: pending.group,
            node: pending.node,
            atMs: pending.atMs,
            kind: 'h2-collapse'
          })
        }
      }
    }

    for (const { source, known } of toScan) {
      const moltenAppDir = isMoltenKey(source.key) ? appDirFromSourceKey(source.key) : undefined
      const moltenGroup = moltenAppDir
        ? resolveCursorDedicatedGroupForDataDir(moltenAppDir)
        : undefined
      const moltenCorrSeconds = new Set<number>()
      const onLine = moltenAppDir
        ? (line: string): void => {
            if (line.includes('spawned agent-host-daemon')) {
              for (const daemonPath of extractMoltenDaemonLogPaths(line)) {
                discoveredDaemons.push({ appDir: moltenAppDir, daemonPath })
              }
            }
            if (moltenGroup) {
              const corrAtMs = parseCursorMoltenCorroborationAtMs(line)
              if (corrAtMs !== undefined) {
                const sec = Math.floor(corrAtMs / 1_000)
                if (!moltenCorrSeconds.has(sec)) {
                  moltenCorrSeconds.add(sec)
                  const activeNode = deps.getActiveNode(moltenGroup)
                  if (activeNode && originalNodeNameOf(activeNode) !== undefined) {
                    const sinceMs = deps.getActiveSinceMs(moltenGroup, activeNode)
                    if (sinceMs <= 0 || corrAtMs - sinceMs >= CURSOR_HEALTH_SETTLE_MS) {
                      corroborations.push({
                        group: moltenGroup,
                        node: activeNode,
                        atMs: corrAtMs,
                        kind: 'molten-peer'
                      })
                    }
                  }
                }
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
        scannedMtimeMs.set(source.key, source.mtimeMs)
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
        const switchedAtMs = deps.getActiveSwitchedAtMs?.(group, activeNode) ?? 0
        if (
          switchedAtMs > 0 &&
          event.bornAtMs !== undefined &&
          event.bornAtMs < switchedAtMs + CONNECTION_BIRTH_SWITCH_MARGIN_MS
        ) {
          continue
        }
        collected.push({
          group,
          node: activeNode,
          atMs: event.atMs,
          ...(event.requestId ? { requestId: event.requestId } : {}),
          source: sourceTag(source.key)
        })
        if (currentH2Diag?.hasMultiSessionCollapseAt(group, event.atMs)) {
          corroborations.push({
            group,
            node: activeNode,
            atMs: event.atMs,
            kind: 'h2-collapse'
          })
        }
      }
    }

    if (discoveredDaemons.length > 0) {
      const knownKeys = new Set(cachedSources.map((item) => item.key))
      for (const { appDir, daemonPath } of discoveredDaemons) {
        const resolvedPath = path.resolve(daemonPath)
        const key = `${CURSOR_CLIENT_SCAN_PREFIX}daemon:${appDir}:${resolvedPath}`
        if (knownKeys.has(key)) {
          continue
        }
        const info = await safeStat(resolvedPath)
        if (epoch !== resetEpoch) {
          return []
        }
        if (!info) {
          continue
        }
        const group = resolveCursorDedicatedGroupForDataDir(appDir)
        const parse = createCursorClientLineParser(group, getH2Diag, turnStarts)
        cachedSources.push({
          key,
          filePath: resolvedPath,
          size: info.size,
          mtimeMs: info.mtimeMs,
          parse
        })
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

    // 必须先按时间升序把全部组的新增断流与同节点佐证喂入守卫，再统一 flush，确保同轮到达的跨组事件能彼此拦截。
    collected.sort((a, b) => a.atMs - b.atMs)
    corroborations.sort((a, b) => a.atMs - b.atMs)
    for (const signal of collected) {
      guard.ingest(signal, tickMs)
    }
    for (const corr of corroborations) {
      guard.ingestCorroboration(corr, tickMs)
    }
    const verdicts = guard.flush(tickMs)
    const completionNow = hasExplicitNow ? (): number => tickMs : Date.now
    for (const verdict of verdicts) {
      void dispatchWave(deps, verdict, completionNow)
    }
    if (deps.onLoneDisconnect) {
      for (const req of guard.drainReadyLoneDiags(tickMs)) {
        void deps.onLoneDisconnect(req).catch(() => undefined)
      }
    }
    scheduleFlushWakeup(deps, tickMs)
    return verdicts
  } finally {
    polling = false
  }
}

/** 幂等启动每 10 秒一次的热文件真实断流巡检。 */
export function startClientDisconnectGuard(deps: ClientDisconnectGuardDeps): void {
  activeDeps = deps
  if (timer) {
    return
  }
  timer = setInterval(() => {
    void runScheduledPoll(deps)
  }, CLIENT_DISCONNECT_POLL_INTERVAL_MS)
  timer.unref()
}
