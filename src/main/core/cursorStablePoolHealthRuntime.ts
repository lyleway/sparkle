// [INPUT] cursorCrossGroupJitterCore::createCursorCrossGroupJitterGuard/parseExternalDialTimeoutGroup (POS: 跨物理节点/跨外部代理组共享抖动检测纯逻辑) ·
//         cursorStablePoolHealthCore::createCursorPoolHealthTracker/CursorPoolHealthTracker (POS: Cursor 稳定池实时数据面自愈与连续时长纯逻辑) ·
//         cursorStablePoolHealthDisconnect::clearClientDisconnectGroup/ingestClientDisconnectCorroboration/resetClientDisconnectGuard/startClientDisconnectGuard (POS: 实时客户端业务断流波次、单轮佐证与孤立诊断快路径) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Sparkle 分组命名唯一出处) ·
//         cursorRuleInjection::isCursorTrafficHost (POS: Cursor 域名判定唯一出处) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolHealthEvidence::EVICTION_REFRESH_DELAY_MS/warmCursorEvidenceCache/getCachedGroupLastSwitchAtMs/getCursorEvidenceMap/isCursorNodeEvidenceDegraded/collectDegradedOriginalNames/registerCursorEvidenceRefreshListener/cancelPostFailoverEvidenceRefresh/schedulePostFailoverEvidenceRefresh/scheduleDiagExonerationEvidenceRefresh/buildCursorPoolStatus (POS: 稳定池离线台账只读视图、启动预热与去抖补刷) ·
//         cursorStablePoolHealthProbe::LOST_PIN_REPROBE_DELAY_MS/PoolNodeProbeStatus/sleepUnref/probePoolNodeOnce/probePoolNodeTwoRounds/probeLoneDisconnectForGroup/collectSiblingOccupiedNodes (POS: Cursor 稳定池单点、两轮复测与孤立断流双探测诊断原语) ·
//         mihomoProxyDelayCore::isMihomoApiResourceNotFoundError (POS: 节点延迟探测错误判定) ·
//         proxyTransportHealthView::isUdpProxyNodeName (POS: 活跃订阅 UDP/QUIC 节点原名只读判定) ·
//         service/serviceErrors::isServiceConnectionError (POS: service API 连接错误分类) ·
//         systemPowerGuard::getSystemPowerEpoch/isPowerEpochStillValid/isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         tcpDialFailureCore::LOCAL_NETWORK_GRACE_MS/isLocalNetworkFailure/isLocalIpv4NetworkDown/parseTcpDialTarget/isNonNodeDialFailure (POS: 内核拨号失败、本机 IPv4 断网与非节点失败纯判定唯一出处) ·
//         mihomoApi::mihomoChangeProxy/mihomoGroupDetail/subscribeMihomoAlerts (POS: mihomo 控制器访问层) ·
//         config::getAppConfig · utils/errorMessage::describeError · utils/log::appendAppLog
// [OUTPUT] LOST_PIN_REPROBE_DELAY_MS · EVICTION_REFRESH_DELAY_MS · PoolNodeProbeStatus · observeCursorActiveNode · getCursorActiveSinceMs · getCursorActiveSwitchedAtMs · quarantineCursorNode · isCursorNodeQuarantined · isCursorNodeEvidenceDegraded · warmCursorEvidenceCache · getCursorEvidenceMap · registerCursorHealthSwitchListener · registerCursorEvidenceRefreshListener · resetCursorHealthTracker · cancelPostFailoverEvidenceRefresh · getCursorPoolStatus · probePoolNodeOnce · probePoolNodeTwoRounds · failoverCursorGroup · startCursorStablePoolHealthGuard
// [POS] Cursor 稳定池三组独立单控制面故障切换执行器与实时数据面守卫运行时（零写盘）：
//       1) 监听 mihomo 独立告警流，与离线台账共用 `isLocalIpv4NetworkDown` + `LOCAL_NETWORK_GRACE_MS`（30 秒恢复宽限窗）及 `parseTcpDialTarget` + `isCursorTrafficHost`（仅认 Cursor 官方域名）；
//          单 15s 突发窗 ≥ 2 次拨号失败即触发非阻塞两轮独立复测（间隔 3s，瞬抖原地不动、双挂记 `dial-burst switch` 切走）；2 分钟内跨 ≥ 3 个独立突发窗且累计 ≥ 6 次失败即判劣化切换（记 `degraded switch`，抖动期转复测并保留原 `trigger`）；
//       2) 挂载 `cursorStablePoolHealthDisconnect` 每 10s 轻量尾读近 10 分钟热日志，按 `requestId` 去重、经 15s 跨组防抖拦截共享波动后，对单节点静默黑洞批量断流（`client-disconnects`）跳过 3s 探针复测直入 `failoverCursorGroup`（仍要求替补实测 `alive`，防本机断网误切）并记 `degraded switch`；
//       3) 对真实拨号失败与真实客户端断流波次提供唯一互斥的 `failoverCursorGroup` 执行器：结合离线台账劣化名单、15 分钟隔离与兄弟组占用挑选健康替补并实测存活后再无重载改选（全池不可达或处于本机断网宽限窗时原地保底不误切、不隔离）；
//       4) 零磁盘读提供主进程三组独立内存快照 `getCursorPoolStatus`（`CursorPoolSnapshot`）供代理页展示各组连续运行时长、台账实绩与各节点近 72h 实损摘要。

import { getAppConfig } from '../config'
import { isServiceConnectionError } from '../service/serviceErrors'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import {
  createCursorCrossGroupJitterGuard,
  parseExternalDialTimeoutGroup
} from './cursorCrossGroupJitterCore'
import { CURSOR_DEDICATED_GROUP_NAMES, type CursorDedicatedGroupName } from './cursorProxyGroup'
import { isCursorTrafficHost } from './cursorRuleInjection'
import { originalNodeNameOf } from './cursorStablePoolCore'
import {
  createCursorPoolHealthTracker,
  CURSOR_HEALTH_JITTER_QUARANTINE_MS,
  CURSOR_HEALTH_QUARANTINE_MS,
  CURSOR_HEALTH_SETTLE_MS,
  type CursorPoolHealthTracker
} from './cursorStablePoolHealthCore'
import {
  clearClientDisconnectGroup,
  ingestClientDisconnectCorroboration,
  resetClientDisconnectGuard,
  startClientDisconnectGuard
} from './cursorStablePoolHealthDisconnect'
import type { ClientDisconnectCorroborationKind } from './cursorClientDisconnectGuardCore'
import {
  buildCursorPoolStatus,
  cancelPostFailoverEvidenceRefresh,
  collectDegradedOriginalNames,
  EVICTION_REFRESH_DELAY_MS,
  getCachedGroupLastSwitchAtMs,
  getCursorEvidenceMap,
  isCursorNodeEvidenceDegraded,
  registerCursorEvidenceRefreshListener,
  scheduleDiagExonerationEvidenceRefresh,
  schedulePostFailoverEvidenceRefresh,
  warmCursorEvidenceCache
} from './cursorStablePoolHealthEvidence'
import {
  collectSiblingOccupiedNodes,
  LOST_PIN_REPROBE_DELAY_MS,
  probeLoneDisconnectForGroup,
  probePoolNodeOnce,
  probePoolNodeTwoRounds as probeNodeTwoRounds,
  sleepUnref,
  type PoolNodeProbeStatus
} from './cursorStablePoolHealthProbe'
import { mihomoChangeProxy, mihomoGroupDetail, subscribeMihomoAlerts } from './mihomoApi'
import { isMihomoApiResourceNotFoundError } from './mihomoProxyDelayCore'
import { isUdpProxyNodeName } from './proxyTransportHealthView'
import { getSystemPowerEpoch, isPowerEpochStillValid, isSystemPowerReady } from './systemPowerGuard'
import {
  isLocalIpv4NetworkDown,
  isLocalNetworkFailure,
  isNonNodeDialFailure,
  LOCAL_NETWORK_GRACE_MS,
  parseTcpDialTarget
} from './tcpDialFailureCore'

export {
  cancelPostFailoverEvidenceRefresh,
  EVICTION_REFRESH_DELAY_MS,
  getCursorEvidenceMap,
  isCursorNodeEvidenceDegraded,
  LOST_PIN_REPROBE_DELAY_MS,
  probePoolNodeOnce,
  registerCursorEvidenceRefreshListener,
  warmCursorEvidenceCache,
  type PoolNodeProbeStatus
}

const trackers = new Map<CursorDedicatedGroupName, CursorPoolHealthTracker>(
  CURSOR_DEDICATED_GROUP_NAMES.map((group) => [group, createCursorPoolHealthTracker()])
)
const jitterGuard = createCursorCrossGroupJitterGuard()
const switchingGroups = new Set<CursorDedicatedGroupName>()
const verifyingGroups = new Set<CursorDedicatedGroupName>()

let started = false
let lastLocalNetworkDownAtMs = 0
let switchListener: ((group: CursorDedicatedGroupName, toNode: string) => void) | undefined

const logGroup = (group: CursorDedicatedGroupName, message: string): Promise<void> =>
  appendAppLog(`[CursorStablePool]: [${group}] ${message}\n`)
const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

export type CursorFailoverTrigger = {
  readonly kind: 'dial-burst' | 'dial-failures' | 'client-disconnects'
  readonly count: number
  readonly corroboratedBy?: ClientDisconnectCorroborationKind | 'diag-probe'
}

function isInLocalNetworkGrace(nowMs: number): boolean {
  if (lastLocalNetworkDownAtMs <= 0) {
    return false
  }
  if (
    nowMs < lastLocalNetworkDownAtMs ||
    nowMs - lastLocalNetworkDownAtMs > LOCAL_NETWORK_GRACE_MS
  ) {
    lastLocalNetworkDownAtMs = 0
    return false
  }
  return true
}

export function probePoolNodeTwoRounds(
  poolNode: string,
  shouldContinue?: () => boolean
): Promise<PoolNodeProbeStatus> {
  return probeNodeTwoRounds(poolNode, {
    shouldContinue,
    onConfirmedFailure: (node, nowMs) => jitterGuard.recordNodeFailure(node, nowMs)
  })
}

export function observeCursorActiveNode(
  group: CursorDedicatedGroupName,
  node: string,
  nowMs: number = Date.now()
): void {
  const prev = trackers.get(group)?.snapshot().activeNode
  trackers.get(group)?.observeActive(node, nowMs)
  if (prev && prev !== node) {
    clearClientDisconnectGroup(group)
  }
}

/** 读取指定组在指定节点上的连续在位起点时间戳（纯内存 O(1) 读；不匹配或未知返回 0），供跨组碰撞裁决保留老住户。 */
export function getCursorActiveSinceMs(group: CursorDedicatedGroupName, node: string): number {
  if (!node) {
    return 0
  }
  const snap = trackers.get(group)?.snapshot()
  return snap && snap.activeNode === node && snap.sinceMs > 0 ? snap.sinceMs : 0
}

/** 读取指定组最近一次切入指定节点的时刻（进程内切叶优先，冷重启后零 I/O 回退台账 `routeHistory`），用于拦截前任节点的滞留老连接断流。 */
export function getCursorActiveSwitchedAtMs(group: CursorDedicatedGroupName, node: string): number {
  if (!node) {
    return 0
  }
  const snap = trackers.get(group)?.snapshot()
  if (!snap || snap.activeNode !== node) {
    return 0
  }
  if (snap.switchedAtMs > 0) {
    return snap.switchedAtMs
  }
  return getCachedGroupLastSwitchAtMs(group, snap.originalName)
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

/** 注册故障切换回调，供守卫运行时同步新出口快照。 */
export function registerCursorHealthSwitchListener(
  listener: ((group: CursorDedicatedGroupName, toNode: string) => void) | undefined
): void {
  switchListener = listener
}

export function resetCursorHealthTracker(group?: CursorDedicatedGroupName): void {
  if (group) {
    trackers.get(group)?.reset()
    clearClientDisconnectGroup(group)
    return
  }
  jitterGuard.reset()
  lastLocalNetworkDownAtMs = 0
  resetClientDisconnectGuard()
  for (const tracker of trackers.values()) {
    tracker.reset()
  }
}

/** 代理页 IPC 零磁盘读入口：直接返回主进程内存中各 Cursor 专用组的连续运行时长、缓存台账实绩与各节点近 72h 实损摘要。 */
export function getCursorPoolStatus(nowMs: number = Date.now()): CursorPoolSnapshot {
  return buildCursorPoolStatus(trackers, nowMs)
}

function pickGroupReplacements(
  group: CursorDedicatedGroupName,
  tracker: CursorPoolHealthTracker,
  allMembers: readonly string[],
  failedNode: string,
  nowMs: number
): string[] {
  const evidence = getCursorEvidenceMap(nowMs)
  return tracker.pickReplacements(
    allMembers,
    failedNode,
    nowMs,
    collectSiblingOccupiedNodes(trackers, group),
    collectDegradedOriginalNames(evidence),
    evidence,
    isUdpProxyNodeName
  )
}

/** 唯一故障切换执行器（快路径拨号守卫与慢路径 60s 探活共用，按组互斥）：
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
    const candidates = pickGroupReplacements(group, tracker, detail.all, failedNode, Date.now())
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
      if (trigger.kind !== 'client-disconnects' && jitterGuard.isActive(Date.now())) {
        await sleepUnref(LOST_PIN_REPROBE_DELAY_MS)
        if (
          !isPowerEpochStillValid(startEpoch) ||
          isInLocalNetworkGrace(Date.now()) ||
          tracker.snapshot().activeNode !== failedNode
        ) {
          return false
        }
        const recheck = await probePoolNodeOnce(failedNode)
        if (
          recheck === 'unavailable' ||
          !isPowerEpochStillValid(startEpoch) ||
          isInLocalNetworkGrace(Date.now()) ||
          tracker.snapshot().activeNode !== failedNode
        ) {
          return false
        }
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
      clearClientDisconnectGroup(group)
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
      const reasonLabel = trigger.corroboratedBy
        ? `${trigger.kind}+${trigger.corroboratedBy}`
        : trigger.kind
      const verb = trigger.kind === 'dial-burst' ? 'dial-burst switch' : 'degraded switch'
      await logGroup(
        group,
        `${verb} ${displayName(failedNode)} -> ${displayName(candidate)} (${reasonLabel}, count=${trigger.count})`
      )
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
  trigger: CursorFailoverTrigger
): Promise<void> {
  if (originalNodeNameOf(node) === undefined || switchingGroups.has(group) || verifyingGroups.has(group)) {
    return
  }
  verifyingGroups.add(group)
  try {
    const { cursorBidiOptimize = true } = await getAppConfig().catch(() => ({
      cursorBidiOptimize: true
    }))
    if (cursorBidiOptimize === false) return
    const status = await probePoolNodeTwoRounds(
      node,
      () => trackers.get(group)?.snapshot().activeNode === node
    )
    if (
      status !== 'failed' ||
      isInLocalNetworkGrace(Date.now()) ||
      trackers.get(group)?.snapshot().activeNode !== node
    ) {
      return
    }
    await failoverCursorGroup(group, node, trigger)
  } finally {
    verifyingGroups.delete(group)
  }
}

/** 幂等启动实时数据面自愈守卫：订阅 mihomo 独立告警拨号流，并挂载 10s 热文件真实客户端断流巡检（零写盘）。 */
export function startCursorStablePoolHealthGuard(): void {
  if (started) {
    return
  }
  started = true
  subscribeMihomoAlerts((entry) => {
    if (!isSystemPowerReady()) return
    const nowMs = Date.now()
    if (isLocalNetworkFailure(entry.payload)) {
      if (isLocalIpv4NetworkDown(entry.payload)) lastLocalNetworkDownAtMs = nowMs
      return
    }
    if (isInLocalNetworkGrace(nowMs)) return
    const externalGroup = parseExternalDialTimeoutGroup(entry.payload)
    if (externalGroup) {
      jitterGuard.recordExternalDialTimeout(externalGroup, nowMs)
      return
    }
    const parsed = parseTcpDialTarget(entry.payload)
    if (!parsed?.host || !isCursorTrafficHost(parsed.host) || isNonNodeDialFailure(parsed.error)) {
      return
    }
    const dialGroup = parsed.group as CursorDedicatedGroupName
    const tracker = trackers.get(dialGroup)
    if (!tracker) return
    const activeSnap = tracker.snapshot()
    if (
      activeSnap.activeNode &&
      originalNodeNameOf(activeSnap.activeNode) !== undefined &&
      activeSnap.sinceMs > 0 &&
      nowMs - activeSnap.sinceMs >= CURSOR_HEALTH_SETTLE_MS
    ) {
      ingestClientDisconnectCorroboration(
        { group: dialGroup, node: activeSnap.activeNode, atMs: nowMs, kind: 'mihomo-dial' },
        nowMs
      )
    }
    const verdict = tracker.recordDialFailure(nowMs)
    if (!verdict) {
      return
    }
    jitterGuard.recordNodeFailure(verdict.node, nowMs)
    if (verdict.kind === 'degraded') {
      const trigger: CursorFailoverTrigger = { kind: 'dial-failures', count: verdict.count }
      if (jitterGuard.isActive(nowMs)) {
        void verifyAndFailoverOnBurst(dialGroup, verdict.node, trigger)
      } else {
        void failoverCursorGroup(dialGroup, verdict.node, trigger)
      }
    } else {
      void verifyAndFailoverOnBurst(dialGroup, verdict.node, {
        kind: 'dial-burst',
        count: verdict.count
      })
    }
  })
  startClientDisconnectGuard({
    getActiveNode: (group) => trackers.get(group)?.snapshot().activeNode ?? '',
    getActiveSinceMs: getCursorActiveSinceMs,
    getActiveSwitchedAtMs: getCursorActiveSwitchedAtMs,
    isInLocalNetworkGrace,
    onWave: async (verdict): Promise<boolean> => {
      if (!isSystemPowerReady() || isInLocalNetworkGrace(Date.now())) {
        return false
      }
      if (trackers.get(verdict.group)?.snapshot().activeNode !== verdict.node) {
        return false
      }
      return failoverCursorGroup(verdict.group, verdict.node, {
        kind: 'client-disconnects',
        count: verdict.count,
        ...(verdict.corroboratedBy ? { corroboratedBy: verdict.corroboratedBy } : {})
      })
    },
    onLoneDisconnect: (req) =>
      probeLoneDisconnectForGroup({
        group: req.group,
        poolNode: req.node,
        trackers,
        isBusy: () => switchingGroups.has(req.group) || verifyingGroups.has(req.group),
        isInLocalNetworkGrace,
        pickReplacements: pickGroupReplacements,
        log: (message) => logGroup(req.group, message),
        onConfirmedNodeFailure: async () => {
          await failoverCursorGroup(req.group, req.node, {
            kind: 'client-disconnects',
            count: 1,
            corroboratedBy: 'diag-probe'
          })
        },
        onExonerated: scheduleDiagExonerationEvidenceRefresh
      })
  })
}
