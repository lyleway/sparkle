// [INPUT] config::getProfile/getProfileConfig (POS: 活跃订阅配置读取) ·
//         cursorNodeEvidenceScore::isOutageDegradedEvidence (POS: 传输层宕机独立劣化判定) ·
//         cursorNodeEvidenceStore::getCachedCursorNodeEvidence/getCursorEvidenceEndpointIndex/recordLiveProxyOutageEpisode/registerCursorEvidenceEndpointIndexLoader/setCursorEvidenceEndpointIndex (POS: 节点稳定度台账内存写入与端点索引单点共享) ·
//         cursorStablePoolDnsCore::getCachedResolvedServerIps (POS: 缓存公网 IP 只读视图) ·
//         cursorStablePoolRetireCore::isFrequentDeadEvidence (POS: Cursor 稳定池确凿劣化统一判定) ·
//         mihomoApi::subscribeMihomoAlerts (POS: 共享的 mihomo warning 级实时告警 WebSocket Hub) ·
//         overrideProfile::overrideProfile (POS: 订阅覆写层) ·
//         provider::extractProxies (POS: 代理列表提取) ·
//         proxyTransportCore::collectUdpProxyNodeNames (POS: 活跃订阅 UDP/QUIC 节点原名集合提取) ·
//         proxyTransportHealthView::registerDegradedTransportNodeNamesReader/setUdpProxyNodeNames (POS: 全系统传输劣化与 UDP 节点零依赖只读视图桥接) ·
//         proxyTransportOutageCore::buildProxyEndpointIndex/createProxyTransportOutageTracker/EMPTY_PROXY_ENDPOINT_INDEX/parseProxyTransportDialError/ProxyEndpointIndex (POS: 端点精准反查、宕机波段聚类与物理入口双端口熔断纯逻辑) ·
//         systemPowerGuard::isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         tcpDialFailureCore::isLocalIpv4NetworkDown/LOCAL_NETWORK_GRACE_MS (POS: 本机 IPv4 断网恢复宽限窗) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] startProxyTransportHealthBus · refreshProxyTransportEndpointIndex · refreshProxyTransportEndpointIndexFromProfile · registerProxyTransportOutageListener · isProxyTransportHostCircuitOpen · isProxyTransportNodeDegraded · getDegradedTransportNodeNames · resetProxyTransportHealthBusForTest
// [POS] 全系统代理传输健康实时总线（零新增连接、零主动发包）：
//       直接挂载现有共享 `subscribeMihomoAlerts`（`/logs?level=warning`），对每一条全系统代理建连失败告警执行 O(1) 端点精准归因：
//       1) 实时聚类单节点大面积宕机波段（15m 跨 ≥3 分钟 ≥5 连接，60s ≥3 物理入口联动自动豁免），毫秒级幂等写入内存台账并唤醒稳定池无损疏散；
//       2) 同一物理入口 60s 内 ≥2 个不同端口同时建连失败时开启 5 分钟物理入口短路熔断（单端口故障绝不误伤同 IP 健康节点）；
//       3) 向 Cursor 稳定池、地区组/自动选择带宽守卫与各专用组提供统一的 O(1) 只读查询接口，实现「一处撞墙、全系统毫秒级绕行」。

import { getProfile, getProfileConfig } from '../config'
import { appendAppLog } from '../utils/log'
import { isOutageDegradedEvidence } from './cursorNodeEvidenceScore'
import {
  getCachedCursorNodeEvidence,
  getCursorEvidenceEndpointIndex,
  recordLiveProxyOutageEpisode,
  registerCursorEvidenceEndpointIndexLoader,
  setCursorEvidenceEndpointIndex
} from './cursorNodeEvidenceStore'
import { getCachedResolvedServerIps } from './cursorStablePoolDnsCore'
import { isFrequentDeadEvidence } from './cursorStablePoolRetireCore'
import { subscribeMihomoAlerts } from './mihomoApi'
import { overrideProfile } from './overrideProfile'
import { extractProxies } from './provider'
import { collectUdpProxyNodeNames } from './proxyTransportCore'
import {
  registerDegradedTransportNodeNamesReader,
  setUdpProxyNodeNames
} from './proxyTransportHealthView'
import {
  buildProxyEndpointIndex,
  createProxyTransportOutageTracker,
  EMPTY_PROXY_ENDPOINT_INDEX,
  parseProxyTransportDialError,
  type ProxyEndpointIndex
} from './proxyTransportOutageCore'
import { isSystemPowerReady } from './systemPowerGuard'
import { isLocalIpv4NetworkDown, LOCAL_NETWORK_GRACE_MS } from './tcpDialFailureCore'

const STARTUP_GRACE_MS = 60_000
const tracker = createProxyTransportOutageTracker()

let started = false
let endpointIndex: ProxyEndpointIndex = EMPTY_PROXY_ENDPOINT_INDEX
let lastLocalNetworkDownAtMs = 0
let startedAtMs = 0
let loadingProfileIndex: Promise<ProxyEndpointIndex> | undefined
const outageListeners = new Set<(node: string, atMs: number) => void>()

function isInGrace(nowMs: number): boolean {
  if (startedAtMs > 0 && nowMs >= startedAtMs && nowMs - startedAtMs <= STARTUP_GRACE_MS) {
    return true
  }
  if (
    lastLocalNetworkDownAtMs > 0 &&
    nowMs >= lastLocalNetworkDownAtMs &&
    nowMs - lastLocalNetworkDownAtMs <= LOCAL_NETWORK_GRACE_MS
  ) {
    return true
  }
  return false
}

/** 用已知的活跃订阅代理列表即时更新端点反查索引与 UDP 节点名集合（零磁盘读，与稳定池目录刷新零开销同步）。 */
export function refreshProxyTransportEndpointIndex(proxies: readonly unknown[]): ProxyEndpointIndex {
  endpointIndex = buildProxyEndpointIndex(proxies)
  setCursorEvidenceEndpointIndex(endpointIndex)
  setUdpProxyNodeNames(collectUdpProxyNodeNames(proxies))
  return endpointIndex
}

/** 从当前活跃订阅加载并更新代理端点反查索引（并发合并、永不抛出）。 */
export function refreshProxyTransportEndpointIndexFromProfile(): Promise<ProxyEndpointIndex> {
  loadingProfileIndex ??= (async (): Promise<ProxyEndpointIndex> => {
    try {
      const { current } = await getProfileConfig()
      if (!current || current === 'default') {
        return endpointIndex
      }
      const profile = await overrideProfile(current, await getProfile(current))
      return refreshProxyTransportEndpointIndex(extractProxies(profile))
    } catch {
      return endpointIndex
    } finally {
      loadingProfileIndex = undefined
    }
  })()
  return loadingProfileIndex
}

/** 注册实时宕机波段监听（如唤醒稳定池无损疏散新晋劣化席位）。 */
export function registerProxyTransportOutageListener(
  listener: (node: string, atMs: number) => void
): () => void {
  outageListeners.add(listener)
  return () => {
    outageListeners.delete(listener)
  }
}

/** 查询某物理入口主机/IP（或其已解析公网 IP）是否处于 5 分钟双端口短路熔断期（纯内存 O(1)）。 */
export function isProxyTransportHostCircuitOpen(
  server: string | undefined,
  nowMs: number = Date.now(),
  resolvedIps?: readonly string[]
): boolean {
  if (!server) {
    return false
  }
  return tracker.isHostCircuitOpen(server, nowMs, resolvedIps)
}

function currentEndpointIndex(): ProxyEndpointIndex {
  return getCursorEvidenceEndpointIndex() ?? endpointIndex
}

/** 查询某订阅节点是否已在台账中达到 Cursor 确凿劣化（`bad`），供实时宕机回调唤醒稳定池疏散。 */
export function isProxyTransportNodeDegraded(
  node: string,
  nowMs: number = Date.now()
): boolean {
  const ev = getCachedCursorNodeEvidence(nowMs).get(node)
  return isFrequentDeadEvidence(ev)
}

/**
 * 返回当前全系统处于传输层劣化（传输层宕机维度判 `bad` 或所属物理入口正处于 5 分钟双端口熔断期）的节点名集合，
 * 供非 Cursor 组（地区组 / 专用组质量守卫）零探测精准绕行，绝不把纯 Cursor 长流断连 `bad` 节点串台沉底到非 Cursor 组。
 */
export function getDegradedTransportNodeNames(nowMs: number = Date.now()): ReadonlySet<string> {
  const degraded = new Set<string>()
  for (const [name, ev] of getCachedCursorNodeEvidence(nowMs)) {
    if (isOutageDegradedEvidence(ev)) {
      degraded.add(name)
    }
  }
  const index = currentEndpointIndex()
  for (const [name, server] of index.serverByNode) {
    if (
      !degraded.has(name) &&
      tracker.isHostCircuitOpen(server, nowMs, getCachedResolvedServerIps(server, nowMs))
    ) {
      degraded.add(name)
    }
  }
  return degraded
}

function notifyOutageRecorded(node: string, atMs: number, group: string): void {
  void appendAppLog(
    `[ProxyTransportHealth]: recorded transport outage episode for ${node} (group=${group})\n`
  ).catch(() => undefined)
  for (const listener of outageListeners) {
    try {
      listener(node, atMs)
    } catch {
      // 单个监听失败不影响其余监听
    }
  }
}

function handleAlertPayload(payload: string, nowMs: number): void {
  if (isLocalIpv4NetworkDown(payload)) {
    lastLocalNetworkDownAtMs = nowMs
    return
  }
  if (isInGrace(nowMs)) {
    return
  }
  const obs = parseProxyTransportDialError(payload, currentEndpointIndex(), nowMs)
  if (!obs) {
    return
  }
  const result = tracker.recordFailure(obs)
  if (result.hostCircuitOpened && result.hostCircuitOpened.length > 0) {
    void appendAppLog(
      `[ProxyTransportHealth]: host circuit opened for 5m (${result.hostCircuitOpened.length} host(s), multi-port dial failures)\n`
    ).catch(() => undefined)
  }
  if (result.episodeTriggered) {
    const { node, atMs } = result.episodeTriggered
    recordLiveProxyOutageEpisode(node, atMs, () => notifyOutageRecorded(node, atMs, obs.group))
  }
}

/** 幂等启动全系统代理传输健康实时总线（复用现有共享 warning 告警流，零新增连接）。 */
export function startProxyTransportHealthBus(): void {
  if (started) {
    return
  }
  started = true
  startedAtMs = Date.now()
  registerDegradedTransportNodeNamesReader(getDegradedTransportNodeNames)
  registerCursorEvidenceEndpointIndexLoader(() => refreshProxyTransportEndpointIndexFromProfile())
  void refreshProxyTransportEndpointIndexFromProfile()
  subscribeMihomoAlerts((entry) => {
    if (!isSystemPowerReady()) {
      return
    }
    handleAlertPayload(entry.payload, Date.now())
  })
}

/** 仅供单测隔离状态使用。 */
export function resetProxyTransportHealthBusForTest(): void {
  started = false
  endpointIndex = EMPTY_PROXY_ENDPOINT_INDEX
  setCursorEvidenceEndpointIndex(undefined)
  setUdpProxyNodeNames(undefined)
  registerCursorEvidenceEndpointIndexLoader(undefined)
  registerDegradedTransportNodeNamesReader(undefined)
  lastLocalNetworkDownAtMs = 0
  startedAtMs = 0
  loadingProfileIndex = undefined
  outageListeners.clear()
  tracker.reset()
}
