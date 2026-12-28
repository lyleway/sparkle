// [INPUT] 无本地依赖
// [OUTPUT] ProxyTransport · resolveProxyTransport · isUdpTransportProxy · collectUdpProxyNodeNames
// [POS] 节点底层传输协议（TCP / UDP）单一真源判定（供主进程 Cursor 稳定池传输故障域上限与渲染进程代理节点卡片/详情弹窗经 @sparkle-core 共用）：
//       严格按代理协议自身的承载传输层分类（区分于 mihomo `udp: true` 仅表示“允许转发 UDP 载荷”），代理组与内建策略一律返回 undefined。不碰 IO。

export type ProxyTransport = 'tcp' | 'udp'

const UDP_PROXY_TYPES: ReadonlySet<string> = new Set([
  'hysteria',
  'hysteria2',
  'tuic',
  'wireguard',
  'masque'
])

const TCP_PROXY_TYPES: ReadonlySet<string> = new Set([
  'shadowsocks',
  'ss',
  'shadowsocksr',
  'ssr',
  'snell',
  'socks5',
  'http',
  'vmess',
  'vless',
  'trojan',
  'anytls',
  'ssh',
  'mieru',
  'sudoku'
])

function readLowerString(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * 判定代理节点的底层传输协议：
 * - `hysteria` / `hysteria2` / `tuic` / `wireguard` / `masque` 等原生 UDP/QUIC 协议返回 `'udp'`；
 * - 常规 TCP 协议返回 `'tcp'`（若订阅原配置显式指定 `transport: 'udp'` 或 `network: 'quic' | 'udp'`，按 `'udp'` 归类）；
 * - 代理组（`Selector` / `Fallback` / `URLTest` / `LoadBalance` / `Relay`）与内建策略（`Direct` / `Reject` 等）返回 `undefined`。
 */
export function resolveProxyTransport(
  type: unknown,
  record?: Readonly<Record<string, unknown>>
): ProxyTransport | undefined {
  const normalized = readLowerString(type)
  if (normalized.length === 0) {
    return undefined
  }
  if (UDP_PROXY_TYPES.has(normalized)) {
    return 'udp'
  }
  if (!TCP_PROXY_TYPES.has(normalized)) {
    return undefined
  }
  const transport = readLowerString(record?.transport)
  const network = readLowerString(record?.network)
  if (transport === 'udp' || network === 'udp' || network === 'quic') {
    return 'udp'
  }
  return 'tcp'
}

export function isUdpTransportProxy(
  type: unknown,
  record?: Readonly<Record<string, unknown>>
): boolean {
  return resolveProxyTransport(type, record) === 'udp'
}

/** 从订阅代理数组中提取所有底层传输为 UDP/QUIC 的节点原名集合（纯函数、去重）。 */
export function collectUdpProxyNodeNames(proxies: readonly unknown[]): ReadonlySet<string> {
  const udpNames = new Set<string>()
  for (const item of proxies) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const record = item as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name : ''
    if (name.length > 0 && resolveProxyTransport(record.type, record) === 'udp') {
      udpNames.add(name)
    }
  }
  return udpNames
}
