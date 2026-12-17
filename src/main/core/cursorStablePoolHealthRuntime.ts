// [INPUT] cursorStablePoolHealthCore::createCursorPoolHealthTracker/CursorPoolHealthTracker/CursorHealthVerdict (POS: Cursor 稳定池实时数据面自愈与连续时长纯逻辑) ·
//         cursorNodeEvidenceStore::getCachedCursorNodeEvidence (POS: 节点稳定度台账内存只读缓存) ·
//         cursorStablePoolRetireCore::isFrequentDeadEvidence (POS: 节点稳定度确凿劣化判定单一事实源) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名与探测目标) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/originalNodeNameOf (POS: Cursor 稳定池纯逻辑) ·
//         mihomoProxyDelayCore::isMihomoApiResourceNotFoundError (POS: 节点延迟探测错误判定) ·
//         service/serviceErrors::isServiceConnectionError (POS: service API 连接错误分类) ·
//         tcpDialFailureCore::parseTcpDialFailureGroup (POS: 内核拨号失败告警纯解析) ·
//         mihomoApi::mihomoChangeProxy/mihomoGroupDetail/mihomoProxyDelay/subscribeMihomoAlerts (POS: mihomo 控制器访问层) ·
//         config::getAppConfig · utils/errorMessage::describeError · utils/log::appendAppLog
// [OUTPUT] observeCursorActiveNode · getCursorActiveSinceMs · quarantineCursorNode · isCursorNodeQuarantined · isCursorNodeEvidenceDegraded · registerCursorHealthSwitchListener · resetCursorHealthTracker · getCursorPoolStatus · startCursorStablePoolHealthGuard
// [POS] Cursor 稳定池三组独立实时数据面自愈守卫的零写盘零定时轮询运行时：
//       1) 零磁盘 I/O 监听 mihomo 独立告警流（固定 warning 级、无限重连）中各 Cursor 专用组的拨号失败（过滤本机无路由/断网）；实时层严禁解析 Cursor 私有客户端日志；
//       2) 仅对发生真实拨号劣化的单组结合离线台账劣化名单（跳过已知频繁断流节点）单点复测并无重载改钉（零波及另两组健康流、0 额外磁盘写）；
//       3) 零磁盘读提供主进程三组独立内存快照 `getCursorPoolStatus` 供代理页展示各组连续运行时长与台账实绩。

import { getAppConfig } from '../config'
import { isServiceConnectionError } from '../service/serviceErrors'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { getCachedCursorNodeEvidence } from './cursorNodeEvidenceStore'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_DELAY_TEST_URL,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'
import { originalNodeNameOf, POOL_HEALTH_CHECK } from './cursorStablePoolCore'
import {
  createCursorPoolHealthTracker,
  type CursorHealthVerdict,
  type CursorPoolHealthTracker
} from './cursorStablePoolHealthCore'
import { isFrequentDeadEvidence } from './cursorStablePoolRetireCore'
import {
  mihomoChangeProxy,
  mihomoGroupDetail,
  mihomoProxyDelay,
  subscribeMihomoAlerts
} from './mihomoApi'
import { isMihomoApiResourceNotFoundError } from './mihomoProxyDelayCore'
import { parseTcpDialFailureGroup } from './tcpDialFailureCore'

const LOCAL_NETWORK_FAILURE = /network is unreachable|no route to host|network is down/i

const trackers = new Map<CursorDedicatedGroupName, CursorPoolHealthTracker>(
  CURSOR_DEDICATED_GROUP_NAMES.map((group) => [group, createCursorPoolHealthTracker()])
)
const switchingGroups = new Set<CursorDedicatedGroupName>()

let started = false
let switchListener: ((group: CursorDedicatedGroupName, toNode: string) => void) | undefined

const logGroup = (group: CursorDedicatedGroupName, message: string): Promise<void> =>
  appendAppLog(`[CursorStablePool]: [${group}] ${message}\n`)
const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

export function observeCursorActiveNode(
  group: CursorDedicatedGroupName,
  node: string,
  nowMs: number = Date.now()
): void {
  trackers.get(group)?.observeActive(node, nowMs)
}

/** 读取指定组在指定节点上的连续在位起点时间戳（纯内存 O(1) 读；不匹配或未知返回 0），供跨组碰撞裁决保留老住户。 */
export function getCursorActiveSinceMs(group: CursorDedicatedGroupName, node: string): number {
  if (!node) {
    return 0
  }
  const snap = trackers.get(group)?.snapshot()
  return snap && snap.activeNode === node && snap.sinceMs > 0 ? snap.sinceMs : 0
}

/** 物理节点在任一组判死或冷却放弃时，同步广播到全部 3 个 Cursor 专用组隔离 15 分钟（零写盘），防止兄弟组切入刚挂掉的坏节点。 */
export function quarantineCursorNode(
  _group: CursorDedicatedGroupName,
  node: string,
  nowMs: number = Date.now()
): void {
  for (const tracker of trackers.values()) {
    tracker.quarantine(node, nowMs)
  }
}

/** 查询节点是否处于 15 分钟故障隔离期内（纯内存 O(1) 读，供三组防撞协调跳过刚挂掉的节点）。 */
export function isCursorNodeQuarantined(node: string, nowMs: number = Date.now()): boolean {
  for (const tracker of trackers.values()) {
    if (tracker.isQuarantined(node, nowMs)) {
      return true
    }
  }
  return false
}

/** 查询池节点在离线稳定度台账中是否已确凿劣化（纯内存 O(1) 读，供三组防撞协调跳过待淘汰坏席位）。 */
export function isCursorNodeEvidenceDegraded(
  poolNode: string,
  nowMs: number = Date.now()
): boolean {
  const originalName = originalNodeNameOf(poolNode)
  if (!originalName) {
    return false
  }
  return isFrequentDeadEvidence(getCachedCursorNodeEvidence(nowMs).get(originalName))
}

/** 注册数据面劣化切换回调，供粘性固定控制器立即 `adoptPin` 同步新出口，消除 0–3 秒竞态窗口。 */
export function registerCursorHealthSwitchListener(
  listener: ((group: CursorDedicatedGroupName, toNode: string) => void) | undefined
): void {
  switchListener = listener
}

export function resetCursorHealthTracker(group?: CursorDedicatedGroupName): void {
  if (group) {
    trackers.get(group)?.reset()
    return
  }
  for (const tracker of trackers.values()) {
    tracker.reset()
  }
}

/** 代理页 IPC 零磁盘读入口：直接返回主进程内存中各 Cursor 专用组的连续运行时长与缓存台账实绩。 */
export function getCursorPoolStatus(nowMs: number = Date.now()): CursorPoolStatusMap {
  const evidenceMap = getCachedCursorNodeEvidence(nowMs)
  const result: CursorPoolStatusMap = {}
  for (const [group, tracker] of trackers) {
    const snap = tracker.snapshot()
    if (!snap.activeNode || snap.sinceMs <= 0) {
      result[group] = { activeNode: '', originalName: '', sinceMs: 0 }
      continue
    }
    const ev = evidenceMap.get(snap.originalName)
    result[group] = {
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
  return result
}

function collectDegradedOriginalNames(nowMs: number): ReadonlySet<string> {
  const degraded = new Set<string>()
  for (const [name, ev] of getCachedCursorNodeEvidence(nowMs)) {
    if (isFrequentDeadEvidence(ev)) {
      degraded.add(name)
    }
  }
  return degraded
}

async function handleDegraded(
  group: CursorDedicatedGroupName,
  verdict: CursorHealthVerdict
): Promise<void> {
  if (switchingGroups.has(group)) {
    return
  }
  const tracker = trackers.get(group)
  if (!tracker) {
    return
  }
  switchingGroups.add(group)
  try {
    const { cursorBidiOptimize = true } = await getAppConfig()
    if (cursorBidiOptimize === false) {
      return
    }
    const detail = await mihomoGroupDetail(group)
    if (detail.now !== verdict.node) {
      tracker.observeActive(detail.now, Date.now())
      return
    }
    const siblingOccupied = new Set<string>()
    for (const [otherGroup, otherTracker] of trackers) {
      const active = otherGroup !== group ? otherTracker.snapshot().activeNode : ''
      if (active) {
        siblingOccupied.add(active)
      }
    }
    const nowMs = Date.now()
    const candidates = tracker.pickReplacements(
      detail.all,
      verdict.node,
      nowMs,
      siblingOccupied,
      collectDegradedOriginalNames(nowMs)
    )
    for (const candidate of candidates) {
      const ok = await mihomoProxyDelay(candidate, CURSOR_DELAY_TEST_URL, {
        timeoutMs: POOL_HEALTH_CHECK.timeout
      })
        .then((res) => typeof res.delay === 'number' && res.delay > 0)
        .catch(() => false)
      if (!ok) {
        continue
      }
      await mihomoChangeProxy(group, candidate, {
        source: 'stable-pool-pin'
      })
      const switchedAtMs = Date.now()
      tracker.markSwitched(verdict.node, candidate, switchedAtMs)
      for (const [otherGroup, otherTracker] of trackers) {
        if (otherGroup !== group) {
          otherTracker.quarantine(verdict.node, switchedAtMs)
        }
      }
      switchListener?.(group, candidate)
      await logGroup(
        group,
        `degraded switch ${displayName(verdict.node)} -> ${displayName(candidate)} (${verdict.reason}, count=${verdict.count})`
      )
      return
    }
  } catch (error) {
    if (!isServiceConnectionError(error) && !isMihomoApiResourceNotFoundError(error)) {
      await logGroup(
        group,
        `degraded switch ${displayName(verdict.node)} failed: ${describeError(error)}`
      ).catch(() => undefined)
    }
  } finally {
    switchingGroups.delete(group)
  }
}

/** 幂等启动实时数据面自愈守卫：仅订阅 mihomo 独立告警拨号流（零磁盘读、零定时器）。 */
export function startCursorStablePoolHealthGuard(): void {
  if (started) {
    return
  }
  started = true
  subscribeMihomoAlerts((entry) => {
    if (LOCAL_NETWORK_FAILURE.test(entry.payload)) {
      return
    }
    const dialGroup = parseTcpDialFailureGroup(entry) as CursorDedicatedGroupName | undefined
    const tracker = dialGroup ? trackers.get(dialGroup) : undefined
    if (!dialGroup || !tracker) {
      return
    }
    const verdict = tracker.recordDialFailure(Date.now())
    if (verdict) {
      void handleDegraded(dialGroup, verdict)
    }
  })
}
