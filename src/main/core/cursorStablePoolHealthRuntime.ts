// [INPUT] cursorCrossGroupJitterCore::createCursorCrossGroupJitterGuard/parseExternalDialTimeoutGroup (POS: 跨物理节点/跨外部代理组共享抖动检测纯逻辑) ·
//         cursorStablePoolHealthCore::createCursorPoolHealthTracker/CursorPoolHealthTracker (POS: Cursor 稳定池实时数据面自愈与连续时长纯逻辑) ·
//         cursorNodeEvidenceCore::EVICTION_CORROBORATION_WINDOW_MS/NodeEvidence (POS: 后验佐证窗口常量与证据类型) ·
//         cursorNodeEvidenceStore::getCachedCursorNodeEvidence/refreshCursorNodeEvidence (POS: 节点稳定度台账内存只读缓存与增量刷新) ·
//         cursorStablePoolRetireCore::isFrequentDeadEvidence (POS: 节点稳定度确凿劣化判定单一事实源) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名与探测目标) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/originalNodeNameOf (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolProbe::classifyCursorProbeError (POS: 探测失败与本地设施不可用分类) ·
//         mihomoProxyDelayCore::isMihomoApiResourceNotFoundError (POS: 节点延迟探测错误判定) ·
//         service/serviceErrors::isServiceConnectionError (POS: service API 连接错误分类) ·
//         systemPowerGuard::getSystemPowerEpoch/isPowerEpochStillValid/isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         tcpDialFailureCore::parseTcpDialLine/isNonNodeDialFailure (POS: 内核拨号失败告警纯解析与非节点失败判定) ·
//         mihomoApi::mihomoChangeProxy/mihomoGroupDetail/mihomoProxyDelay/subscribeMihomoAlerts (POS: mihomo 控制器访问层) ·
//         config::getAppConfig · utils/errorMessage::describeError · utils/log::appendAppLog
// [OUTPUT] LOST_PIN_REPROBE_DELAY_MS · EVICTION_REFRESH_DELAY_MS · PoolNodeProbeStatus · observeCursorActiveNode · getCursorActiveSinceMs · quarantineCursorNode · isCursorNodeQuarantined · isCursorNodeEvidenceDegraded · getCursorEvidenceMap · registerCursorHealthSwitchListener · resetCursorHealthTracker · cancelPostFailoverEvidenceRefresh · getCursorPoolStatus · probePoolNodeOnce · probePoolNodeTwoRounds · failoverCursorGroup · startCursorStablePoolHealthGuard
// [POS] Cursor 稳定池三组独立单控制面故障切换执行器与实时拨号守卫运行时（零写盘零定时器）：
//       1) 监听 mihomo 独立告警流（过滤本机无路由/断网）：单 15s 突发窗 ≥ 2 次拨号失败即触发非阻塞两轮独立复测（间隔 3s，瞬抖原地不动、双挂记 `dial-burst switch` 切走）；2 分钟内跨 ≥ 3 个独立突发窗持续失败即直接判劣化切换（记 `degraded switch`）；
//       2) 仅对真实拨号失败触发的快路径提供唯一互斥的 `failoverCursorGroup` 执行器：结合离线台账劣化名单、15 分钟隔离与兄弟组占用挑选健康替补并实测存活后再无重载改选（全池不可达如本机静默断网时原地保底不误切、不隔离）；
//       3) 零磁盘读提供主进程三组独立内存快照 `getCursorPoolStatus` 供代理页展示各组连续运行时长与台账实绩。

import { getAppConfig } from '../config'
import { isServiceConnectionError } from '../service/serviceErrors'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { EVICTION_CORROBORATION_WINDOW_MS, type NodeEvidence } from './cursorNodeEvidenceCore'
import {
  createCursorCrossGroupJitterGuard,
  parseExternalDialTimeoutGroup
} from './cursorCrossGroupJitterCore'
import { getCachedCursorNodeEvidence, refreshCursorNodeEvidence } from './cursorNodeEvidenceStore'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_DELAY_TEST_URL,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'
import { originalNodeNameOf, POOL_HEALTH_CHECK } from './cursorStablePoolCore'
import {
  createCursorPoolHealthTracker,
  CURSOR_HEALTH_JITTER_QUARANTINE_MS,
  CURSOR_HEALTH_QUARANTINE_MS,
  type CursorPoolHealthTracker
} from './cursorStablePoolHealthCore'
import { classifyCursorProbeError } from './cursorStablePoolProbe'
import { isFrequentDeadEvidence } from './cursorStablePoolRetireCore'
import {
  mihomoChangeProxy,
  mihomoGroupDetail,
  mihomoProxyDelay,
  subscribeMihomoAlerts
} from './mihomoApi'
import { isMihomoApiResourceNotFoundError } from './mihomoProxyDelayCore'
import { getSystemPowerEpoch, isPowerEpochStillValid, isSystemPowerReady } from './systemPowerGuard'
import { isNonNodeDialFailure, parseTcpDialLine } from './tcpDialFailureCore'

const LOCAL_NETWORK_FAILURE = /network is unreachable|no route to host|network is down/i

/** 独立复测首次失败后间隔 3 秒补测 1 次：过滤 2–3 秒瞬抖误切，仅持续断流（≥ 8–13 秒）双挂才切换。 */
export const LOST_PIN_REPROBE_DELAY_MS = 3000

/** failover 后跨过 60 秒后验佐证窗再增量补刷一次台账（+5 秒日志落盘余量），把实损感知盲窗从 30 分钟压到 65 秒。 */
export const EVICTION_REFRESH_DELAY_MS = EVICTION_CORROBORATION_WINDOW_MS + 5_000

const trackers = new Map<CursorDedicatedGroupName, CursorPoolHealthTracker>(
  CURSOR_DEDICATED_GROUP_NAMES.map((group) => [group, createCursorPoolHealthTracker()])
)
const jitterGuard = createCursorCrossGroupJitterGuard()
const switchingGroups = new Set<CursorDedicatedGroupName>()
const verifyingGroups = new Set<CursorDedicatedGroupName>()

let started = false
let switchListener: ((group: CursorDedicatedGroupName, toNode: string) => void) | undefined
let postFailoverRefreshTimer: NodeJS.Timeout | undefined
let postFailoverRefreshDirty = false

const logGroup = (group: CursorDedicatedGroupName, message: string): Promise<void> =>
  appendAppLog(`[CursorStablePool]: [${group}] ${message}\n`)
const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

export type CursorFailoverTrigger = {
  readonly kind: 'dial-burst' | 'dial-failures'
  readonly count: number
}

/** 单点探活三态：区分节点存活、节点实测失败与本地探测设施不可用（并发槽超时 / 控制器断连 / 鉴权或资源缺失），杜绝设施异常误判在位节点死亡。 */
export type PoolNodeProbeStatus = 'alive' | 'failed' | 'unavailable'

async function sleepUnref(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const handle = setTimeout(resolve, ms)
    handle.unref()
  })
}

export async function probePoolNodeOnce(poolNode: string): Promise<PoolNodeProbeStatus> {
  const startEpoch = getSystemPowerEpoch()
  if (!isPowerEpochStillValid(startEpoch)) {
    return 'unavailable'
  }
  try {
    const { delay } = await mihomoProxyDelay(poolNode, CURSOR_DELAY_TEST_URL, {
      timeoutMs: POOL_HEALTH_CHECK.timeout
    })
    if (!isPowerEpochStillValid(startEpoch)) {
      return 'unavailable'
    }
    return typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? 'alive' : 'failed'
  } catch (error) {
    if (!isPowerEpochStillValid(startEpoch)) {
      return 'unavailable'
    }
    return classifyCursorProbeError(error) === 'unavailable' ? 'unavailable' : 'failed'
  }
}

export async function probePoolNodeTwoRounds(
  poolNode: string,
  shouldContinue?: () => boolean
): Promise<PoolNodeProbeStatus> {
  const startEpoch = getSystemPowerEpoch()
  const stillValid = (): boolean =>
    isPowerEpochStillValid(startEpoch) && (!shouldContinue || shouldContinue())
  if (!stillValid()) {
    return 'unavailable'
  }
  const first = await probePoolNodeOnce(poolNode)
  if (first !== 'failed') {
    return first
  }
  if (!stillValid()) {
    return 'unavailable'
  }
  await sleepUnref(LOST_PIN_REPROBE_DELAY_MS)
  if (!stillValid()) {
    return 'unavailable'
  }
  const second = await probePoolNodeOnce(poolNode)
  if (!stillValid()) {
    return 'unavailable'
  }
  if (second === 'failed') {
    jitterGuard.recordNodeFailure(poolNode, Date.now())
  }
  return second
}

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

/** 物理节点确认死亡或劣化切出时，同步广播到全部 3 个 Cursor 专用组隔离 15 分钟（零写盘），防止兄弟组切入刚挂掉的坏节点。 */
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

/** 读取主进程内存中已缓存的节点稳定度证据（零磁盘 IO），供同轮防撞与选路复用同一快照。 */
export function getCursorEvidenceMap(
  nowMs: number = Date.now()
): ReadonlyMap<string, NodeEvidence> {
  return getCachedCursorNodeEvidence(nowMs)
}

/** 取消尚未触发的 failover 后证据补刷定时器（供测试收尾清理）。 */
export function cancelPostFailoverEvidenceRefresh(): void {
  if (postFailoverRefreshTimer) {
    clearTimeout(postFailoverRefreshTimer)
    postFailoverRefreshTimer = undefined
  }
  postFailoverRefreshDirty = false
}

function schedulePostFailoverEvidenceRefresh(): void {
  if (postFailoverRefreshTimer) {
    // 窗口期内再次切换时标记 dirty，确保当前补刷结束后再补一轮覆盖新切换的 60 秒观察窗
    postFailoverRefreshDirty = true
    return
  }
  postFailoverRefreshTimer = setTimeout(() => {
    postFailoverRefreshTimer = undefined
    const needsFollowUp = postFailoverRefreshDirty
    postFailoverRefreshDirty = false
    void refreshCursorNodeEvidence(Date.now())
      .catch(() => undefined)
      .finally(() => {
        if (needsFollowUp || postFailoverRefreshDirty) {
          postFailoverRefreshDirty = false
          schedulePostFailoverEvidenceRefresh()
        }
      })
  }, EVICTION_REFRESH_DELAY_MS)
  postFailoverRefreshTimer.unref()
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

/** 注册故障切换回调，供守卫运行时同步新出口快照。 */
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
  jitterGuard.reset()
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

function collectDegradedOriginalNames(
  evidence: ReadonlyMap<string, NodeEvidence>
): ReadonlySet<string> {
  const degraded = new Set<string>()
  for (const [name, ev] of evidence) {
    if (isFrequentDeadEvidence(ev)) {
      degraded.add(name)
    }
  }
  return degraded
}

/**
 * 唯一故障切换执行器（快路径拨号守卫与慢路径 60s 探活共用，按组互斥）：
 * 仅在池内实测找到至少 1 个存活替补时才执行无重载改选并隔离旧节点；若全池不可达（如本机静默断网），原地保底不误切、不隔离。
 */
export async function failoverCursorGroup(
  group: CursorDedicatedGroupName,
  failedNode: string,
  trigger: CursorFailoverTrigger
): Promise<boolean> {
  const startEpoch = getSystemPowerEpoch()
  if (switchingGroups.has(group) || !isPowerEpochStillValid(startEpoch)) {
    return false
  }
  const tracker = trackers.get(group)
  if (!tracker) {
    return false
  }
  switchingGroups.add(group)
  try {
    const { cursorBidiOptimize = true } = await getAppConfig()
    if (cursorBidiOptimize === false) {
      return false
    }
    const detail = await mihomoGroupDetail(group)
    if (detail.now !== failedNode) {
      tracker.observeActive(detail.now, Date.now())
      return false
    }
    jitterGuard.recordNodeFailure(failedNode, Date.now())
    const siblingOccupied = new Set<string>()
    for (const [otherGroup, otherTracker] of trackers) {
      const active = otherGroup !== group ? otherTracker.snapshot().activeNode : ''
      if (active) {
        siblingOccupied.add(active)
      }
    }
    const nowMs = Date.now()
    const evidence = getCachedCursorNodeEvidence(nowMs)
    const candidates = tracker.pickReplacements(
      detail.all,
      failedNode,
      nowMs,
      siblingOccupied,
      collectDegradedOriginalNames(evidence),
      evidence
    )
    for (const candidate of candidates) {
      if (!isPowerEpochStillValid(startEpoch)) {
        return false
      }
      const status = await probePoolNodeOnce(candidate)
      if (status === 'unavailable' || !isPowerEpochStillValid(startEpoch)) {
        return false
      }
      if (status !== 'alive') {
        continue
      }
      let duringCrossGroupJitter = false
      if (jitterGuard.isActive(Date.now())) {
        await sleepUnref(LOST_PIN_REPROBE_DELAY_MS)
        if (!isPowerEpochStillValid(startEpoch) || tracker.snapshot().activeNode !== failedNode)
          return false
        const recheck = await probePoolNodeOnce(failedNode)
        if (
          recheck === 'unavailable' ||
          !isPowerEpochStillValid(startEpoch) ||
          tracker.snapshot().activeNode !== failedNode
        )
          return false
        if (recheck === 'alive') {
          tracker.clearDialFailures()
          await logGroup(
            group,
            `failover suppressed on ${displayName(failedNode)} (cross-group jitter, recovered on recheck)`
          )
          return false
        }
        const latestDetail = await mihomoGroupDetail(group)
        if (latestDetail.now !== failedNode) {
          tracker.observeActive(latestDetail.now, Date.now())
          return false
        }
        duringCrossGroupJitter = true
      }
      const switched = await mihomoChangeProxy(group, candidate, { source: 'stable-pool-pin' })
      if (!switched) return false
      const switchedAtMs = Date.now()
      const quarantineMs = duringCrossGroupJitter
        ? CURSOR_HEALTH_JITTER_QUARANTINE_MS
        : CURSOR_HEALTH_QUARANTINE_MS
      tracker.markSwitched(failedNode, candidate, switchedAtMs, quarantineMs)
      for (const [otherGroup, otherTracker] of trackers) {
        if (otherGroup !== group) otherTracker.quarantine(failedNode, switchedAtMs, quarantineMs)
      }
      switchListener?.(group, candidate)
      if (duringCrossGroupJitter) {
        await logGroup(
          group,
          `switched ${displayName(failedNode)} -> ${displayName(candidate)} (cross-group jitter; short quarantine)`
        )
        return true
      }
      if (trigger.kind === 'dial-burst') {
        await logGroup(
          group,
          `dial-burst switch ${displayName(failedNode)} -> ${displayName(candidate)} (${trigger.kind}, count=${trigger.count})`
        )
      } else {
        await logGroup(
          group,
          `degraded switch ${displayName(failedNode)} -> ${displayName(candidate)} (${trigger.kind}, count=${trigger.count})`
        )
      }
      schedulePostFailoverEvidenceRefresh()
      return true
    }
    return false
  } catch (error) {
    if (!isServiceConnectionError(error) && !isMihomoApiResourceNotFoundError(error)) {
      await logGroup(
        group,
        `degraded switch ${displayName(failedNode)} failed: ${describeError(error)}`
      ).catch(() => undefined)
    }
    return false
  } finally {
    switchingGroups.delete(group)
  }
}

async function verifyAndFailoverOnBurst(
  group: CursorDedicatedGroupName,
  node: string,
  count: number
): Promise<void> {
  if (
    originalNodeNameOf(node) === undefined ||
    switchingGroups.has(group) ||
    verifyingGroups.has(group)
  ) {
    return
  }
  verifyingGroups.add(group)
  try {
    const { cursorBidiOptimize = true } = await getAppConfig().catch(() => ({
      cursorBidiOptimize: true
    }))
    if (cursorBidiOptimize === false) {
      return
    }
    const status = await probePoolNodeTwoRounds(
      node,
      () => trackers.get(group)?.snapshot().activeNode === node
    )
    if (status !== 'failed') {
      return
    }
    if (trackers.get(group)?.snapshot().activeNode !== node) {
      return
    }
    await failoverCursorGroup(group, node, { kind: 'dial-burst', count })
  } finally {
    verifyingGroups.delete(group)
  }
}

/** 幂等启动实时数据面自愈守卫：仅订阅 mihomo 独立告警拨号流（零磁盘读、零定时器）。 */
export function startCursorStablePoolHealthGuard(): void {
  if (started) {
    return
  }
  started = true
  subscribeMihomoAlerts((entry) => {
    if (!isSystemPowerReady() || LOCAL_NETWORK_FAILURE.test(entry.payload)) {
      return
    }
    const nowMs = Date.now()
    const externalGroup = parseExternalDialTimeoutGroup(entry.payload)
    if (externalGroup) {
      jitterGuard.recordExternalDialTimeout(externalGroup, nowMs)
      return
    }
    const dial = parseTcpDialLine(entry.payload)
    const dialGroup = dial?.group as CursorDedicatedGroupName | undefined
    const tracker = dialGroup ? trackers.get(dialGroup) : undefined
    if (!dial || !dialGroup || !tracker || isNonNodeDialFailure(dial.error)) {
      return
    }
    const verdict = tracker.recordDialFailure(nowMs)
    if (!verdict) {
      return
    }
    jitterGuard.recordNodeFailure(verdict.node, nowMs)
    if (verdict.kind === 'degraded') {
      if (jitterGuard.isActive(nowMs)) {
        void verifyAndFailoverOnBurst(dialGroup, verdict.node, verdict.count)
      } else {
        void failoverCursorGroup(dialGroup, verdict.node, {
          kind: 'dial-failures',
          count: verdict.count
        })
      }
    } else {
      void verifyAndFailoverOnBurst(dialGroup, verdict.node, verdict.count)
    }
  })
}
