// [INPUT] cursorStablePoolDnsCore::normalizeServerHost (POS: 服务器主机名规范化) ·
//         proxyTransportEndpointCore (POS: 代理端点反查索引与传输层拨号失败解析纯逻辑)
// [OUTPUT] OUTAGE_DETECT_WINDOW_MS · OUTAGE_MIN_CONNECTIONS · OUTAGE_MIN_DISTINCT_MINUTES · OUTAGE_EPISODE_MERGE_MS · CORRELATED_OUTAGE_WINDOW_MS · CORRELATED_OUTAGE_MIN_NODES · HOST_CIRCUIT_WINDOW_MS · HOST_CIRCUIT_MIN_PORTS · HOST_CIRCUIT_OPEN_MS · ProxyEndpointIndex · EMPTY_PROXY_ENDPOINT_INDEX · ProxyTransportDialObservation · OutageTrackResult · ProxyTransportOutageTracker · buildProxyEndpointIndex · resolveProxyEndpointNode · extractProxyDialErrorEndpoint · extractProxyDialErrorNode · parseProxyTransportDialError · createProxyTransportOutageTracker
// [POS] 全系统代理传输层宕机波段聚类与物理入口短路熔断的纯逻辑（零 IO、零时钟、均摊 O(1)、可脱离 mihomo 单测）：
//       1) 统一转出 `proxyTransportEndpointCore` 的零冲突端点索引与告警解析入口；
//       2) 在 15 分钟窗内以「跨 ≥ 3 个不同分钟且 ≥ 5 条独立连接」收敛为 1 次单节点宕机波段（60 分钟内自动合并去重），配合 60 秒 ≥ 3 个不同物理入口（`endpointHost`）联动豁免防上游/出口抖动误杀；
//       3) 当同一物理入口在 60 秒内出现 ≥ 2 个不同端口同时建连失败时，开启 5 分钟物理入口短路熔断（单端口故障绝不触发，保护同 IP 健康兄弟端口）。

import { normalizeServerHost } from './cursorStablePoolDnsCore'
import type { ProxyTransportDialObservation } from './proxyTransportEndpointCore'

export {
  buildProxyEndpointIndex,
  EMPTY_PROXY_ENDPOINT_INDEX,
  extractProxyDialErrorEndpoint,
  extractProxyDialErrorNode,
  parseProxyTransportDialError,
  resolveProxyEndpointNode,
  type ProxyEndpointIndex,
  type ProxyTransportDialObservation
} from './proxyTransportEndpointCore'

/** 单节点传输层宕机波段的检测滑动窗（15 分钟）。 */
export const OUTAGE_DETECT_WINDOW_MS = 15 * 60_000

/** 触发单节点宕机波段所需的最小独立连接失败数。 */
export const OUTAGE_MIN_CONNECTIONS = 5

/** 触发单节点宕机波段所需跨越的最小不同分钟数（防止瞬间并发重试触发）。 */
export const OUTAGE_MIN_DISTINCT_MINUTES = 3

/** 同节点连续宕机波段的合并归并窗（60 分钟内无论实时与离线多次触发均合并为 1 次）。 */
export const OUTAGE_EPISODE_MERGE_MS = 60 * 60_000

/** 跨物理入口联动抖动免责时间窗（60 秒）。 */
export const CORRELATED_OUTAGE_WINDOW_MS = 60_000

/** 60 秒内至少这么多不同物理入口（`endpointHost`）同时报代理传输失败，即判定上游/出口级联动抖动、全量豁免（单台物理机多端口同挂不被误判为联动抖动）。 */
export const CORRELATED_OUTAGE_MIN_NODES = 3

/** 物理入口短路熔断的端口并发统计窗（60 秒）。 */
export const HOST_CIRCUIT_WINDOW_MS = 60_000

/** 同一物理入口触发短路熔断所需的最小不同故障端口数（单端口故障绝不误伤同 IP 健康节点）。 */
export const HOST_CIRCUIT_MIN_PORTS = 2

/** 物理入口短路熔断避让时长（5 分钟后自动恢复，永不永久拉黑）。 */
export const HOST_CIRCUIT_OPEN_MS = 5 * 60_000

const FUTURE_TOLERANCE_MS = 60_000
const MAX_TRACKED_NODES = 512
const MAX_RECENT_FAIL_HOSTS = 128
const MAX_SAMPLES_PER_NODE = 32

export interface OutageTrackResult {
  readonly episodeTriggered?: {
    readonly node: string
    readonly atMs: number
  }
  readonly hostCircuitOpened?: readonly string[]
}

export interface ProxyTransportOutageTracker {
  recordFailure: (obs: ProxyTransportDialObservation) => OutageTrackResult
  isHostCircuitOpen: (
    server: string,
    nowMs: number,
    resolvedIps?: readonly string[]
  ) => boolean
  getOpenCircuitHosts: (nowMs: number) => readonly string[]
  prune: (nowMs: number) => void
  reset: () => void
}

interface NodeDialWindow {
  /** connection -> atMs（有界保留最新 MAX_SAMPLES_PER_NODE 条不同连接）。 */
  readonly connections: Map<string, number>
  /** minuteKey -> latestAtMs（15 分钟窗内至多约 16 项）。 */
  readonly minutes: Map<number, number>
}

interface HostPortEntry {
  readonly atMs: number
  readonly configuredServer?: string
}

/** 创建代理传输层宕机波段与物理入口短路熔断追踪器（纯内存、无 IO、均摊 O(1)、可注入时钟）。 */
export function createProxyTransportOutageTracker(): ProxyTransportOutageTracker {
  const recentHosts60s = new Map<string, number>()
  const nodeWindows = new Map<string, NodeDialWindow>()
  const lastEpisodeAtMs = new Map<string, number>()
  const hostPorts = new Map<string, Map<number, HostPortEntry>>()
  const openCircuitUntil = new Map<string, number>()

  function trimRecentHosts(nowMs: number): void {
    for (const [host, atMs] of recentHosts60s) {
      if (nowMs - atMs > CORRELATED_OUTAGE_WINDOW_MS || atMs > nowMs + FUTURE_TOLERANCE_MS) {
        recentHosts60s.delete(host)
      }
    }
    while (recentHosts60s.size > MAX_RECENT_FAIL_HOSTS) {
      const oldest = recentHosts60s.keys().next().value
      if (oldest === undefined) {
        break
      }
      recentHosts60s.delete(oldest)
    }
  }

  function isHostEntryActive(host: string, nowMs: number): boolean {
    const until = openCircuitUntil.get(host)
    if (until === undefined) {
      return false
    }
    if (nowMs >= until || until - nowMs > HOST_CIRCUIT_OPEN_MS + FUTURE_TOLERANCE_MS) {
      openCircuitUntil.delete(host)
      return false
    }
    return true
  }

  function recordHostPortFailure(obs: ProxyTransportDialObservation): string[] {
    const host = obs.endpointHost
    let ports = hostPorts.get(host)
    if (!ports) {
      ports = new Map()
      hostPorts.set(host, ports)
    }
    for (const [port, entry] of ports) {
      if (
        obs.atMs - entry.atMs > HOST_CIRCUIT_WINDOW_MS ||
        entry.atMs > obs.atMs + FUTURE_TOLERANCE_MS
      ) {
        ports.delete(port)
      }
    }
    ports.set(obs.endpointPort, {
      atMs: obs.atMs,
      ...(obs.configuredServer ? { configuredServer: obs.configuredServer } : {})
    })
    if (ports.size < HOST_CIRCUIT_MIN_PORTS) {
      return []
    }
    const expiresAt = obs.atMs + HOST_CIRCUIT_OPEN_MS
    const opened: string[] = []
    const markOpen = (key: string): void => {
      const prev = openCircuitUntil.get(key) ?? 0
      if (expiresAt > prev) {
        openCircuitUntil.set(key, expiresAt)
        if (prev <= obs.atMs) {
          opened.push(key)
        }
      }
    }
    markOpen(host)
    for (const entry of ports.values()) {
      if (entry.configuredServer && entry.configuredServer !== host) {
        markOpen(entry.configuredServer)
      }
    }
    return opened
  }

  function pruneNodeWindow(win: NodeDialWindow, nowMs: number): void {
    for (const [conn, atMs] of win.connections) {
      if (nowMs - atMs > OUTAGE_DETECT_WINDOW_MS || atMs > nowMs + FUTURE_TOLERANCE_MS) {
        win.connections.delete(conn)
      }
    }
    for (const [minuteKey, atMs] of win.minutes) {
      if (nowMs - atMs > OUTAGE_DETECT_WINDOW_MS || atMs > nowMs + FUTURE_TOLERANCE_MS) {
        win.minutes.delete(minuteKey)
      }
    }
  }

  function recordFailure(obs: ProxyTransportDialObservation): OutageTrackResult {
    const { atMs, node, endpointHost } = obs
    trimRecentHosts(atMs)
    recentHosts60s.delete(endpointHost)
    recentHosts60s.set(endpointHost, atMs)
    if (recentHosts60s.size >= CORRELATED_OUTAGE_MIN_NODES) {
      return {}
    }

    const hostCircuitOpened = recordHostPortFailure(obs)
    if (!node) {
      return hostCircuitOpened.length > 0 ? { hostCircuitOpened } : {}
    }

    let win = nodeWindows.get(node)
    if (!win) {
      win = { connections: new Map(), minutes: new Map() }
      nodeWindows.set(node, win)
    }
    pruneNodeWindow(win, atMs)
    if (!win.connections.has(obs.connection)) {
      win.connections.set(obs.connection, atMs)
      if (win.connections.size > MAX_SAMPLES_PER_NODE) {
        const oldest = win.connections.keys().next().value
        if (oldest !== undefined) {
          win.connections.delete(oldest)
        }
      }
    }
    const minuteKey = Math.floor(atMs / 60_000)
    const prevMinuteAt = win.minutes.get(minuteKey) ?? 0
    if (atMs > prevMinuteAt) {
      win.minutes.set(minuteKey, atMs)
    }
    if (nodeWindows.size > MAX_TRACKED_NODES) {
      prune(atMs)
    }

    if (
      win.connections.size < OUTAGE_MIN_CONNECTIONS ||
      win.minutes.size < OUTAGE_MIN_DISTINCT_MINUTES
    ) {
      return hostCircuitOpened.length > 0 ? { hostCircuitOpened } : {}
    }

    const prevEpisode = lastEpisodeAtMs.get(node)
    if (prevEpisode !== undefined && Math.abs(atMs - prevEpisode) <= OUTAGE_EPISODE_MERGE_MS) {
      lastEpisodeAtMs.set(node, Math.max(prevEpisode, atMs))
      return hostCircuitOpened.length > 0 ? { hostCircuitOpened } : {}
    }
    lastEpisodeAtMs.set(node, atMs)
    return {
      episodeTriggered: { node, atMs },
      ...(hostCircuitOpened.length > 0 ? { hostCircuitOpened } : {})
    }
  }

  function isHostCircuitOpen(
    server: string,
    nowMs: number,
    resolvedIps?: readonly string[]
  ): boolean {
    const normalized = normalizeServerHost(server)
    if (normalized && isHostEntryActive(normalized, nowMs)) {
      return true
    }
    if (resolvedIps) {
      for (const ip of resolvedIps) {
        if (isHostEntryActive(normalizeServerHost(ip), nowMs)) {
          return true
        }
      }
    }
    return false
  }

  function getOpenCircuitHosts(nowMs: number): readonly string[] {
    const active: string[] = []
    for (const host of [...openCircuitUntil.keys()]) {
      if (isHostEntryActive(host, nowMs)) {
        active.push(host)
      }
    }
    return active
  }

  function prune(nowMs: number): void {
    trimRecentHosts(nowMs)
    for (const [node, win] of nodeWindows) {
      pruneNodeWindow(win, nowMs)
      if (win.connections.size === 0 && win.minutes.size === 0) {
        nodeWindows.delete(node)
      }
    }
    for (const [node, atMs] of lastEpisodeAtMs) {
      if (Math.abs(nowMs - atMs) > OUTAGE_EPISODE_MERGE_MS * 2) {
        lastEpisodeAtMs.delete(node)
      }
    }
    for (const [host, ports] of hostPorts) {
      for (const [port, entry] of ports) {
        if (
          nowMs - entry.atMs > HOST_CIRCUIT_WINDOW_MS ||
          entry.atMs > nowMs + FUTURE_TOLERANCE_MS
        ) {
          ports.delete(port)
        }
      }
      if (ports.size === 0) {
        hostPorts.delete(host)
      }
    }
    for (const host of [...openCircuitUntil.keys()]) {
      isHostEntryActive(host, nowMs)
    }
  }

  function reset(): void {
    recentHosts60s.clear()
    nodeWindows.clear()
    lastEpisodeAtMs.clear()
    hostPorts.clear()
    openCircuitUntil.clear()
  }

  return { recordFailure, isHostCircuitOpen, getOpenCircuitHosts, prune, reset }
}
