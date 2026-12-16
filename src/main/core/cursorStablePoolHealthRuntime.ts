// [INPUT] cursorStablePoolHealthCore::createCursorPoolHealthTracker/CursorActiveSnapshot/CursorHealthVerdict (POS: Cursor 稳定池实时数据面自愈与连续时长纯逻辑) ·
//         cursorNodeEvidenceParse::parseCursorClientLogLine/parseCursorMoltenLogLine (POS: 节点稳定度台账的日志解析) ·
//         cursorNodeEvidenceStore::getCachedCursorNodeEvidence (POS: 节点稳定度台账内存只读缓存) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名与探测目标) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/originalNodeNameOf (POS: Cursor 稳定池纯逻辑) ·
//         tcpDialFailureCore::parseTcpDialFailureGroup (POS: 内核拨号失败告警纯解析) ·
//         mihomoApi::mihomoChangeProxy/mihomoGroupDetail/mihomoProxyDelay/subscribeMihomoAlerts (POS: mihomo 控制器访问层) ·
//         config::getAppConfig · utils/dirs::dataDir · utils/log::appendAppLog
// [OUTPUT] observeCursorActiveNode · quarantineCursorNode · resetCursorHealthTracker · getCursorPoolStatus · startCursorStablePoolHealthGuard
// [POS] Cursor 稳定池实时数据面自愈守卫的零写盘低开销运行时：
//       1) 零磁盘 I/O 监听 mihomo 独立告警流（固定 warning 级、无限重连）中的 `[TCP] dial 🎯 Cursor 专用` 拨号失败；
//       2) 低开销追尾近 2 小时内活跃的 `Cursor Agent Host.*.log` 与 `molten/logs/molten.log`（每 5 分钟发现活跃文件、每 15 秒仅 `stat`，文件未增长不打开不读取，截断回卷从头补读，首次发现直接跳到文件尾）；
//       3) 数据面连续劣化时单点复测池内未隔离备选并无重载改钉（不关健康流、0 额外磁盘写）；
//       4) 零磁盘读提供主进程内存快照 `getCursorPoolStatus` 供代理页展示连续运行时长与台账实绩。

import { open, readdir, stat } from 'fs/promises'
import path from 'path'
import { getAppConfig } from '../config'
import { dataDir } from '../utils/dirs'
import { appendAppLog } from '../utils/log'
import {
  parseCursorClientLogLine,
  parseCursorMoltenLogLine,
  type ClientDisconnectEvent
} from './cursorNodeEvidenceParse'
import { getCachedCursorNodeEvidence } from './cursorNodeEvidenceStore'
import { CURSOR_DEDICATED_GROUP_NAME, CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { originalNodeNameOf, POOL_HEALTH_CHECK } from './cursorStablePoolCore'
import {
  createCursorPoolHealthTracker,
  CURSOR_HEALTH_WINDOW_MS,
  type CursorHealthVerdict
} from './cursorStablePoolHealthCore'
import {
  mihomoChangeProxy,
  mihomoGroupDetail,
  mihomoProxyDelay,
  subscribeMihomoAlerts
} from './mihomoApi'
import { parseTcpDialFailureGroup } from './tcpDialFailureCore'

const CURSOR_CLIENT_DIR_PREFIX = 'Cursor'
const CURSOR_AGENT_HOST_LOG_PREFIX = 'Cursor Agent Host.'
const MOLTEN_ACTIVE_LOG_NAME = 'molten.log'

/** 仅追尾最近 2 小时内有写入的活跃 Cursor 客户端日志（通常 2–6 个文件），绝不反复扫几百个历史冷文件。 */
const ACTIVE_CLIENT_LOG_WINDOW_MS = 2 * 60 * 60_000
/** 每 5 分钟才重扫一次活跃文件列表，最小化目录遍历开销。 */
const DISCOVERY_INTERVAL_MS = 5 * 60_000
/** 每 15 秒仅对少量活跃文件做 `stat`：字节数不变直接跳过，0 字节磁盘读。 */
const TAIL_POLL_INTERVAL_MS = 15_000
/** 单次增量读取上限（256 KiB），避免异常大块日志阻塞事件循环。 */
const MAX_TAIL_READ_BYTES = 256 * 1024
/** 实时追尾容忍的时钟轻微超前上限（60 秒），超过则视为异常时间戳丢弃。 */
const FUTURE_EVENT_TOLERANCE_MS = 60_000

type ClientLogParser = (line: string) => ClientDisconnectEvent | undefined

interface TrackedClientLog {
  offset: number
  readonly parse: ClientLogParser
}

const tracker = createCursorPoolHealthTracker()
const trackedFiles = new Map<string, TrackedClientLog>()

let started = false
let switching = false
let tailing = false
let lastDiscoveryAtMs = 0
let tailTimer: NodeJS.Timeout | undefined

const log = (message: string): Promise<void> => appendAppLog(`[CursorStablePool]: ${message}\n`)
const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

export function observeCursorActiveNode(node: string, nowMs: number = Date.now()): void {
  tracker.observeActive(node, nowMs)
}

/** 仅在内存中把刚因探针死亡或冷却放弃而换下的池成员隔离 15 分钟（零写盘），防止数据面自愈立刻乒乓切回。 */
export function quarantineCursorNode(node: string, nowMs: number = Date.now()): void {
  tracker.quarantine(node, nowMs)
}

export function resetCursorHealthTracker(): void {
  tracker.reset()
}

/** 代理页 IPC 零磁盘读入口：直接返回主进程内存中的连续运行时长与缓存台账实绩。 */
export function getCursorPoolStatus(nowMs: number = Date.now()): CursorPoolStatus {
  const snap = tracker.snapshot()
  if (!snap.activeNode || snap.sinceMs <= 0) {
    return { activeNode: '', originalName: '', sinceMs: 0 }
  }
  const ev = getCachedCursorNodeEvidence(nowMs).get(snap.originalName)
  return {
    activeNode: snap.activeNode,
    originalName: snap.originalName,
    sinceMs: snap.sinceMs,
    ...(ev
      ? {
          attempts: Math.round(ev.attempts),
          failures: Math.round(ev.attempts * ev.failureRate),
          failureRate: ev.failureRate,
          tier: ev.tier
        }
      : {})
  }
}

async function handleDegraded(verdict: CursorHealthVerdict): Promise<void> {
  if (switching) {
    return
  }
  switching = true
  try {
    const { cursorBidiOptimize = true } = await getAppConfig()
    if (cursorBidiOptimize === false) {
      return
    }
    const group = await mihomoGroupDetail(CURSOR_DEDICATED_GROUP_NAME)
    if (group.now !== verdict.node) {
      tracker.observeActive(group.now, Date.now())
      return
    }
    const candidates = tracker.pickReplacements(group.all, verdict.node, Date.now())
    for (const candidate of candidates) {
      const ok = await mihomoProxyDelay(candidate, CURSOR_DELAY_TEST_URL, {
        timeoutMs: POOL_HEALTH_CHECK.timeout
      })
        .then((res) => typeof res.delay === 'number' && res.delay > 0)
        .catch(() => false)
      if (!ok) {
        continue
      }
      await mihomoChangeProxy(CURSOR_DEDICATED_GROUP_NAME, candidate, {
        source: 'stable-pool-pin'
      })
      tracker.markSwitched(verdict.node, candidate, Date.now())
      await log(
        `degraded switch ${displayName(verdict.node)} -> ${displayName(candidate)} (${verdict.reason}, count=${verdict.count})`
      )
      return
    }
  } catch {
    // 控制器暂不可达或池组尚未建成时静默跳过，不打断其它服务
  } finally {
    switching = false
  }
}

/** 每个 Cursor 实例只看最新的前 4 个会话目录（按时间戳名降序），不漏长驻会话且不遍历几十个历史旧目录。 */
const MAX_RECENT_SESSIONS_PER_APP = 4

async function discoverActiveClientLogs(nowMs: number): Promise<void> {
  const appDataRoot = path.dirname(dataDir())
  const cutoffMs = nowMs - ACTIVE_CLIENT_LOG_WINDOW_MS
  const fresh = new Set<string>()
  const topEntries = await readdir(appDataRoot).catch(() => [])
  for (const appDir of topEntries) {
    if (!appDir.startsWith(CURSOR_CLIENT_DIR_PREFIX)) {
      continue
    }
    const logsRoot = path.join(appDataRoot, appDir, 'logs')
    const sessions = (await readdir(logsRoot).catch(() => []))
      .filter((name) => /^\d{8}T\d{6}$/.test(name))
      .sort()
      .slice(-MAX_RECENT_SESSIONS_PER_APP)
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
          fresh.add(filePath)
          // 首次发现活跃文件直接对齐文件末尾：只盯后续新增的实时断连，不重读历史
          if (!trackedFiles.has(filePath)) {
            trackedFiles.set(filePath, { offset: info.size, parse: parseCursorClientLogLine })
          }
        }
      }
    }
    const moltenPath = path.join(appDataRoot, appDir, 'molten', 'logs', MOLTEN_ACTIVE_LOG_NAME)
    const moltenInfo = await stat(moltenPath).catch(() => undefined)
    if (moltenInfo && moltenInfo.mtimeMs >= cutoffMs) {
      fresh.add(moltenPath)
      if (!trackedFiles.has(moltenPath)) {
        trackedFiles.set(moltenPath, { offset: moltenInfo.size, parse: parseCursorMoltenLogLine })
      }
    }
  }
  for (const filePath of trackedFiles.keys()) {
    if (!fresh.has(filePath)) {
      trackedFiles.delete(filePath)
    }
  }
}

async function readAppendedDisconnects(
  filePath: string,
  offset: number,
  size: number,
  parse: ClientLogParser
): Promise<{
  nextOffset: number
  eventTimes: number[]
}> {
  const start = size - offset > MAX_TAIL_READ_BYTES ? size - MAX_TAIL_READ_BYTES : offset
  const length = size - start
  const handle = await open(filePath, 'r').catch(() => undefined)
  if (!handle) {
    return { nextOffset: offset, eventTimes: [] }
  }
  try {
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buffer, 0, length, start)
    if (bytesRead <= 0) {
      return { nextOffset: offset, eventTimes: [] }
    }
    const lastNewline = buffer.lastIndexOf(0x0a, bytesRead - 1)
    if (lastNewline < 0) {
      return { nextOffset: start, eventTimes: [] }
    }
    const text = buffer.toString('utf8', 0, lastNewline)
    const eventTimes: number[] = []
    for (const line of text.split('\n')) {
      const event = parse(line)
      if (event) {
        eventTimes.push(event.atMs)
      }
    }
    return { nextOffset: start + lastNewline + 1, eventTimes }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function pollActiveClientLogs(): Promise<void> {
  if (tailing) {
    return
  }
  tailing = true
  try {
    const { cursorBidiOptimize = true } = await getAppConfig()
    if (cursorBidiOptimize === false) {
      return
    }
    const nowMs = Date.now()
    if (nowMs - lastDiscoveryAtMs >= DISCOVERY_INTERVAL_MS) {
      await discoverActiveClientLogs(nowMs)
      lastDiscoveryAtMs = nowMs
    }
    const freshEventTimes: number[] = []
    const freshnessFloorMs = nowMs - CURSOR_HEALTH_WINDOW_MS
    const freshnessCeilingMs = nowMs + FUTURE_EVENT_TOLERANCE_MS
    for (const [filePath, entry] of trackedFiles) {
      const info = await stat(filePath).catch(() => undefined)
      if (!info) {
        trackedFiles.delete(filePath)
        continue
      }
      // 日志轮转或截断后长度变小：从 0 补读新内容，配合事件真实 `atMs` 新鲜度过滤避免误触发历史旧断连
      const readOffset = info.size < entry.offset ? 0 : entry.offset
      if (info.size === readOffset) {
        entry.offset = readOffset
        continue
      }
      const { nextOffset, eventTimes } = await readAppendedDisconnects(
        filePath,
        readOffset,
        info.size,
        entry.parse
      )
      entry.offset = nextOffset
      for (const atMs of eventTimes) {
        if (atMs >= freshnessFloorMs && atMs <= freshnessCeilingMs) {
          freshEventTimes.push(atMs)
        }
      }
    }
    if (freshEventTimes.length > 0) {
      freshEventTimes.sort((a, b) => a - b)
      for (const atMs of freshEventTimes) {
        const verdict = tracker.recordClientDisconnect(atMs)
        if (verdict) {
          await handleDegraded(verdict)
          break
        }
      }
    }
  } catch {
    // 追尾日志异常绝不影响主进程稳定性
  } finally {
    tailing = false
  }
}

/** 幂等启动实时数据面自愈守卫：订阅独立告警拨号流 + 低开销活跃客户端日志增量追尾。 */
export function startCursorStablePoolHealthGuard(): void {
  if (started) {
    return
  }
  started = true
  subscribeMihomoAlerts((entry) => {
    if (parseTcpDialFailureGroup(entry) !== CURSOR_DEDICATED_GROUP_NAME) {
      return
    }
    const verdict = tracker.recordDialFailure(Date.now())
    if (verdict) {
      void handleDegraded(verdict)
    }
  })
  tailTimer = setInterval(() => {
    void pollActiveClientLogs()
  }, TAIL_POLL_INTERVAL_MS)
  tailTimer.unref()
}
