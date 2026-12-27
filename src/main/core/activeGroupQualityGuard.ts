// [INPUT] activeGroupQualityEngine::createActiveGroupQualityGuard (POS: 地区组与专用组按需带宽守护引擎) ·
//         activeGroupQualityCore::ActiveGroupSnapshot (POS: 地区组与专用组按需带宽守护纯决策层) ·
//         config::getProfile/getProfileConfig (POS: 订阅配置读取) ·
//         mihomoApi::mihomoChangeProxy/mihomoCloseConnections/mihomoGetConnections/mihomoGroups/subscribeMihomoLogs (POS: mihomo 控制器访问层) ·
//         nodeThroughputMemory (POS: 跨组 30 分钟健康吞吐缓存) ·
//         provider::extractProxies (POS: 订阅节点提取) ·
//         proxyTransportHealthBus::getDegradedTransportNodeNames (POS: 全系统传输层宕机劣化节点共享视图) ·
//         sparkleAgyProbeCache/sparkleAgyProviderCore/sparkleAgyReputation/sparkleAgyState (POS: agy 已放行节点校验) ·
//         sparkleManagedPins (POS: Sparkle 带宽守护托管固定表) ·
//         sparkleNodeQualityCache::loadSunkNodeNames/markNodesSunk (POS: 共享沉底节点缓存) ·
//         sparkleThroughputProbe::CONTROL_TARGET/GOOGLE_TARGET/measureNodeThroughput (POS: 单节点下载吞吐实测) ·
//         systemPowerGuard::getSystemPowerEpoch/isPowerEpochStillValid/isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] startActiveGroupQualityGuard: 启动地区组与专用组按需带宽质量守护
// [POS] 地区组与专用组按需带宽守护的运行时接线层：把真实的控制器、吞吐探针、共享缓存、agy 放行台账与定时器接到 activeGroupQualityEngine。

import { getProfile, getProfileConfig } from '../config'
import { appendAppLog } from '../utils/log'
import type { ActiveGroupSnapshot } from './activeGroupQualityCore'
import { createActiveGroupQualityGuard } from './activeGroupQualityEngine'
import {
  mihomoChangeProxy,
  mihomoCloseConnections,
  mihomoGetConnections,
  mihomoGroups,
  subscribeMihomoLogs
} from './mihomoApi'
import {
  forgetHealthyThroughputNode,
  isRecentlyHealthyThroughputNode,
  rememberHealthyThroughputNode
} from './nodeThroughputMemory'
import { extractProxies } from './provider'
import { getDegradedTransportNodeNames } from './proxyTransportHealthBus'
import { loadSparkleAgyProbeCache } from './sparkleAgyProbeCache'
import { agyProxyName, type AgyProxyRecord } from './sparkleAgyProviderCore'
import { agyProvenAt } from './sparkleAgyReputation'
import { loadAgyProviderMemory } from './sparkleAgyState'
import { isSparkleManagedPin, setSparkleManagedPin } from './sparkleManagedPins'
import { loadSunkNodeNames, markNodesSunk } from './sparkleNodeQualityCache'
import { CONTROL_TARGET, GOOGLE_TARGET, measureNodeThroughput } from './sparkleThroughputProbe'
import { getSystemPowerEpoch, isPowerEpochStillValid, isSystemPowerReady } from './systemPowerGuard'

function toSnapshot(group: ControllerMixedGroup): ActiveGroupSnapshot {
  return {
    name: group.name,
    type: group.type,
    now: group.now,
    fixed: group.fixed,
    testUrl: group.testUrl,
    members: group.all.map((member) => ({
      name: member.name,
      isGroup: 'all' in member,
      alive: member.alive,
      history: member.history,
      extra: member.extra
    }))
  }
}

async function loadCurrentAgyAllowedNodes(nowMs: number): Promise<ReadonlySet<string>> {
  try {
    const { current } = await getProfileConfig()
    if (!current || current === 'default') {
      return new Set()
    }
    const [profile, cache, { proofs }] = await Promise.all([
      getProfile(current),
      loadSparkleAgyProbeCache(),
      loadAgyProviderMemory()
    ])
    const proxies = extractProxies(profile) as AgyProxyRecord[]
    const allowed = new Set<string>()
    for (const proxy of proxies) {
      if (agyProvenAt(proxy, cache, proofs, nowMs) !== undefined) {
        const name = agyProxyName(proxy)
        if (name) {
          allowed.add(name)
        }
      }
    }
    return allowed
  } catch {
    return new Set()
  }
}

const defaultGuard = createActiveGroupQualityGuard({
  subscribeLogs: (listener) =>
    subscribeMihomoLogs((entry) => {
      if (isSystemPowerReady()) {
        listener(entry)
      }
    }),
  loadConnections: mihomoGetConnections,
  loadGroups: async () => (await mihomoGroups()).map(toSnapshot),
  measure: async (node, role) => {
    const startEpoch = getSystemPowerEpoch()
    if (!isPowerEpochStillValid(startEpoch)) {
      return { kind: 'unavailable', reason: 'system power/network settling' }
    }
    const reading = await measureNodeThroughput(
      node,
      role === 'primary' ? GOOGLE_TARGET : CONTROL_TARGET
    )
    return isPowerEpochStillValid(startEpoch)
      ? reading
      : { kind: 'unavailable', reason: 'system power/network settling' }
  },
  loadSunk: async () => {
    const nowMs = Date.now()
    const sunk = await loadSunkNodeNames(nowMs)
    const degraded = getDegradedTransportNodeNames(nowMs)
    if (degraded.size === 0) {
      return sunk
    }
    const merged = new Set(sunk)
    for (const name of degraded) {
      merged.add(name)
    }
    return merged
  },
  markSunk: markNodesSunk,
  isRecentlyHealthy: isRecentlyHealthyThroughputNode,
  rememberHealthy: rememberHealthyThroughputNode,
  forgetHealthy: forgetHealthyThroughputNode,
  isManagedPin: isSparkleManagedPin,
  setManagedPin: setSparkleManagedPin,
  switchGroup: (group, node) => mihomoChangeProxy(group, node, { source: 'auto' }),
  closeConnections: mihomoCloseConnections,
  loadAgyAllowedNodes: loadCurrentAgyAllowedNodes,
  log: appendAppLog,
  now: Date.now,
  scheduleTimeout: (task, delayMs) => {
    const timer = setTimeout(task, delayMs)
    timer.unref()
    return () => clearTimeout(timer)
  },
  scheduleInterval: (task, intervalMs) => {
    const timer = setInterval(() => {
      if (isSystemPowerReady()) {
        task()
      }
    }, intervalMs)
    timer.unref()
    return () => clearInterval(timer)
  }
})

/** 幂等：内核就绪后启动地区组与专用组的按需带宽质量守护（闲置组零探测）。 */
export const startActiveGroupQualityGuard = defaultGuard.start
