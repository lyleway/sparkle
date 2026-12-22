// [INPUT] cursorStablePoolDnsCore::isIpLiteral/normalizeServerHost (POS: 服务器主机名规范化与 IP 字面量判定) ·
//         tcpDialFailureCore::isLocalNetworkFailure (POS: 本机断网判定唯一出处)
// [OUTPUT] ProxyEndpointIndex · EMPTY_PROXY_ENDPOINT_INDEX · ProxyTransportDialObservation · buildProxyEndpointIndex · resolveProxyEndpointNode · extractProxyDialErrorEndpoint · extractProxyDialErrorNode · parseProxyTransportDialError
// [POS] 全系统代理服务器端点反查索引与传输层拨号失败解析纯逻辑（零 IO、零时钟）：
//       1) 从活跃订阅构建零冲突的 `server:port` 精确映射与全订阅唯一域名端口映射（重名/共享端口与纯 IP 端口绝不入唯一端口表，确保归因宁漏不误）；
//       2) 从 mihomo 告警（实时 WebSocket payload 或离线 `core-*.log` 行）提取明确的代理服务器建连层不可达错误，严格排除直连/内部探针组、本机断网与目标站自身地址 `dstHost:dstPort`。

import { isIpLiteral, normalizeServerHost } from './cursorStablePoolDnsCore'
import { isLocalNetworkFailure } from './tcpDialFailureCore'

const IGNORED_GROUPS = new Set(['DIRECT', '🎯 全球直连', '🍎 苹果服务'])

/** 离线核心日志行前缀时间戳与 payload 拆分。 */
const CORE_LOG_LINE = /^time="([^"]+)" level=warning msg="(.+)"$/
/** `[TCP] dial <group> (match <rule>) <src>[(<proc>)] --> <dstHost>:<dstPort> error: <err>` */
const TCP_DIAL_PAYLOAD =
  /^\[TCP\] dial (.+?) \(match .*?\) (\d{1,3}(?:\.\d{1,3}){3}:\d+)(?:\(.*?\))? --> ([^\s:]+):(\d+) error: (.+)$/
/** 仅匹配明确的代理服务器传输层不可达错误（必含代理层前缀 `failed to create session:` 或 `connect error:`），彻底隔离 `DIRECT` 组目标站超时与目标 HTTP/证书错。 */
const PROXY_TRANSPORT_ERROR_RE =
  /(?:failed to create session:|connect error:\s*(?:dial tcp |read tcp |context deadline exceeded|unexpected EOF|EOF|i\/o timeout|connect:\s*connection refused))/i
/** 从 `error:` 子串提取代理服务器端点（兼容 IPv4 / 域名 / `[IPv6]`）。 */
const ERROR_ENDPOINT_RE =
  /(?:dial tcp |read tcp [^ ]+->|^|\s)(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+):(\d+)(?:: | connect error:)/

export interface ProxyEndpointIndex {
  /** `normalizedServer:port` → 唯一订阅原名（重名冲突已剔除）。 */
  readonly exactByEndpoint: ReadonlyMap<string, string>
  /** 全订阅唯一归属单个域名代理的端口 → 订阅原名（共享端口或纯 IP 代理不入表）。 */
  readonly uniqueDomainPort: ReadonlyMap<number, string>
  /** 订阅原名 → 规范化 server 主机名/IP。 */
  readonly serverByNode: ReadonlyMap<string, string>
}

export const EMPTY_PROXY_ENDPOINT_INDEX: ProxyEndpointIndex = {
  exactByEndpoint: new Map(),
  uniqueDomainPort: new Map(),
  serverByNode: new Map()
}

export interface ProxyTransportDialObservation {
  readonly atMs: number
  readonly group: string
  readonly connection: string
  readonly endpointHost: string
  readonly endpointPort: number
  /** 精确匹配到的订阅原名；无法唯一确定时为 undefined（仅参与物理入口双端口熔断，绝不瞎猜归因）。 */
  readonly node?: string
  /** 匹配节点在订阅中配置的规范化 server（域名节点时可与 `endpointHost` IP 不同）。 */
  readonly configuredServer?: string
}

function parsePort(value: unknown): number | undefined {
  const port = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

/** 从活跃订阅的 `proxies` 构建零冲突代理端点反查索引。 */
export function buildProxyEndpointIndex(proxies: readonly unknown[]): ProxyEndpointIndex {
  const exactDraft = new Map<string, string | null>()
  const portDraft = new Map<number, string | null>()
  const serverByNode = new Map<string, string>()

  for (const raw of proxies) {
    if (typeof raw !== 'object' || raw === null) {
      continue
    }
    const record = raw as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const rawServer = typeof record.server === 'string' ? record.server : ''
    const port = parsePort(record.port)
    if (!name || !rawServer || port === undefined) {
      continue
    }
    const server = normalizeServerHost(rawServer)
    if (!server) {
      continue
    }
    serverByNode.set(name, server)
    const exactKey = `${server}:${port}`
    const prevExact = exactDraft.get(exactKey)
    if (prevExact === undefined) {
      exactDraft.set(exactKey, name)
    } else if (prevExact !== name) {
      exactDraft.set(exactKey, null)
    }
    const prevPort = portDraft.get(port)
    if (prevPort === undefined) {
      portDraft.set(port, isIpLiteral(server) ? null : name)
    } else if (prevPort !== name) {
      portDraft.set(port, null)
    }
  }

  const exactByEndpoint = new Map<string, string>()
  for (const [key, value] of exactDraft) {
    if (value !== null) {
      exactByEndpoint.set(key, value)
    }
  }
  const uniqueDomainPort = new Map<number, string>()
  for (const [port, value] of portDraft) {
    if (value !== null) {
      uniqueDomainPort.set(port, value)
    }
  }
  return { exactByEndpoint, uniqueDomainPort, serverByNode }
}

/** 按精确 `host:port` → 全订阅唯一域名端口顺序反查唯一节点名；无法唯一确定返回 undefined。 */
export function resolveProxyEndpointNode(
  endpointHost: string,
  endpointPort: number,
  index: ProxyEndpointIndex
): string | undefined {
  const host = normalizeServerHost(endpointHost)
  if (!host || !Number.isInteger(endpointPort) || endpointPort < 1 || endpointPort > 65535) {
    return undefined
  }
  return index.exactByEndpoint.get(`${host}:${endpointPort}`) ?? index.uniqueDomainPort.get(endpointPort)
}

/** 从 `error:` 后的错误文本提取代理端点（严格排除与目标 `dstHost:dstPort` 相同的地址）。 */
export function extractProxyDialErrorEndpoint(
  errText: string,
  dstHost: string,
  dstPort: number
): { readonly host: string; readonly port: number } | undefined {
  const match = ERROR_ENDPOINT_RE.exec(errText)
  if (!match) {
    return undefined
  }
  const host = normalizeServerHost(match[1])
  const port = Number(match[2])
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined
  }
  if (host === normalizeServerHost(dstHost) && port === dstPort) {
    return undefined
  }
  return { host, port }
}

/** 从 `error:` 后的错误文本精确反查代理节点名（供 Cursor 自身失败行优先端点归因）。 */
export function extractProxyDialErrorNode(
  errText: string,
  dstHost: string,
  dstPort: number,
  index: ProxyEndpointIndex | undefined
): string | undefined {
  if (
    !index ||
    (index.exactByEndpoint.size === 0 && index.uniqueDomainPort.size === 0) ||
    !PROXY_TRANSPORT_ERROR_RE.test(errText)
  ) {
    return undefined
  }
  const endpoint = extractProxyDialErrorEndpoint(errText, dstHost, dstPort)
  if (!endpoint) {
    return undefined
  }
  return resolveProxyEndpointNode(endpoint.host, endpoint.port, index)
}

/**
 * 解析一条代理传输层建连失败告警（同时支持实时 WebSocket `payload` 与离线 `core-*.log` 行）：
 * - 离线行自动解析行首 `time="..."`；
 * - 实时 payload 需由调用方传入 `fallbackAtMs`。
 */
export function parseProxyTransportDialError(
  lineOrPayload: string,
  index: ProxyEndpointIndex,
  fallbackAtMs?: number
): ProxyTransportDialObservation | undefined {
  if (!lineOrPayload.includes('[TCP] dial ')) {
    return undefined
  }
  let atMs: number
  let payload: string
  if (lineOrPayload.startsWith('time="')) {
    if (!lineOrPayload.includes('level=warning')) {
      return undefined
    }
    const coreMatch = CORE_LOG_LINE.exec(lineOrPayload)
    if (!coreMatch) {
      return undefined
    }
    atMs = Date.parse(coreMatch[1])
    payload = coreMatch[2]
  } else {
    if (fallbackAtMs === undefined || !Number.isFinite(fallbackAtMs)) {
      return undefined
    }
    atMs = fallbackAtMs
    payload = lineOrPayload
  }
  if (Number.isNaN(atMs) || isLocalNetworkFailure(payload)) {
    return undefined
  }
  const match = TCP_DIAL_PAYLOAD.exec(payload)
  if (!match) {
    return undefined
  }
  const [, group, source, dstHost, dstPortStr, errText] = match
  if (IGNORED_GROUPS.has(group) || group.startsWith('__sparkle')) {
    return undefined
  }
  if (!PROXY_TRANSPORT_ERROR_RE.test(errText)) {
    return undefined
  }
  const dstPort = Number(dstPortStr)
  const endpoint = extractProxyDialErrorEndpoint(errText, dstHost, dstPort)
  if (!endpoint) {
    return undefined
  }
  const node = resolveProxyEndpointNode(endpoint.host, endpoint.port, index)
  const configuredServer = node ? index.serverByNode.get(node) : undefined
  return {
    atMs,
    group,
    connection: `${source}>${dstHost}`,
    endpointHost: endpoint.host,
    endpointPort: endpoint.port,
    ...(node ? { node } : {}),
    ...(configuredServer ? { configuredServer } : {})
  }
}
