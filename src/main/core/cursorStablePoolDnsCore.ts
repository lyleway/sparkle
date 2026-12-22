// [INPUT] 无本地依赖
// [OUTPUT] normalizeServerHost · isIpLiteral · isPublicRoutableIp · formatIpFailureDomain · extractPublicIpsFromDnsResponse · resolvePoolServerDomainsWithQuery · getCachedResolvedServerIps · clearPoolDnsCacheForTest
// [POS] Cursor 稳定池真实 IP 故障域解析的纯逻辑与并发缓存调度：识别 IP 字面量、过滤 TUN fake-ip（198.18.0.0/15）与保留/内网段、
//       解析 mihomo `/dns/query` JSON 响应，并提供有限并发 + 内存 TTL 缓存的批量解析调度；零本地依赖，可直接单测。

const IPV4_EXACT = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const IPV6_CHARS = /^[0-9a-f:]+$/
const DNS_CONCURRENCY = 6
const CACHE_HIT_TTL_MS = 30 * 60 * 1000
const CACHE_MISS_TTL_MS = 2 * 60 * 1000
const MAX_CACHE_ENTRIES = 512

interface DnsCacheEntry {
  readonly domains: readonly string[]
  readonly ips: readonly string[]
  readonly expiresAtMs: number
}

const dnsCache = new Map<string, DnsCacheEntry>()

/** 规范化服务器主机名（去空格、转小写、去 IPv6 方括号）。 */
export function normalizeServerHost(server: string): string {
  return server
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
}

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const match = IPV4_EXACT.exec(host)
  if (!match) {
    return undefined
  }
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const
  if (octets.some((octet) => octet < 0 || octet > 255)) {
    return undefined
  }
  return [octets[0], octets[1], octets[2], octets[3]]
}

/** 是否为 IPv4 或 IPv6 字面量（字面量无需发 DNS 查询）。 */
export function isIpLiteral(server: string): boolean {
  const host = normalizeServerHost(server)
  if (parseIpv4Octets(host)) {
    return true
  }
  return host.includes(':') && IPV6_CHARS.test(host)
}

function isPublicIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127 || a >= 224) {
    return false
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return false
  }
  if (a === 169 && b === 254) {
    return false
  }
  if ((a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return false
  }
  // RFC 2544 / mihomo TUN fake-ip 默认网段 198.18.0.0/15
  if (a === 198 && (b === 18 || b === 19)) {
    return false
  }
  return true
}

function isPublicIpv6(host: string): boolean {
  if (!host.includes(':') || !IPV6_CHARS.test(host) || host === '::' || host === '::1') {
    return false
  }
  const first = host.split(':')[0]
  if (!first) {
    return false
  }
  const padded = first.padStart(4, '0')
  return !(
    padded.startsWith('fe8') ||
    padded.startsWith('fe9') ||
    padded.startsWith('fea') ||
    padded.startsWith('feb') ||
    padded.startsWith('fc') ||
    padded.startsWith('fd') ||
    padded.startsWith('ff')
  )
}

/** 仅接受公网可路由 IPv4 / IPv6，严格排除 mihomo fake-ip（198.18.0.0/15）及保留/内网地址。 */
export function isPublicRoutableIp(ip: string): boolean {
  const host = normalizeServerHost(ip)
  const v4 = parseIpv4Octets(host)
  return v4 ? isPublicIpv4(v4) : isPublicIpv6(host)
}

interface DnsAnswerRecord {
  type?: unknown
  data?: unknown
}

/** 从 mihomo `GET /dns/query` 响应中提取排序去重后的公网 IP（仅认 A=1 / AAAA=28，忽略 CNAME 与 fake-ip）。 */
export function extractPublicIpsFromDnsResponse(response: unknown): string[] {
  if (typeof response !== 'object' || response === null) {
    return []
  }
  const { Status, Answer } = response as { Status?: unknown; Answer?: unknown }
  if (Status !== 0 || !Array.isArray(Answer)) {
    return []
  }
  const ips = new Set<string>()
  for (const item of Answer) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const { type, data } = item as DnsAnswerRecord
    if ((type === 1 || type === 28) && typeof data === 'string') {
      const normalized = normalizeServerHost(data)
      if (isPublicRoutableIp(normalized)) {
        ips.add(normalized)
      }
    }
  }
  return [...ips].sort()
}

function readCached(host: string, nowMs: number): DnsCacheEntry | undefined {
  const entry = dnsCache.get(host)
  if (!entry) {
    return undefined
  }
  if (entry.expiresAtMs <= nowMs) {
    dnsCache.delete(host)
    return undefined
  }
  return entry
}

function writeCached(
  host: string,
  domains: readonly string[],
  ips: readonly string[],
  nowMs: number
): void {
  if (dnsCache.size >= MAX_CACHE_ENTRIES) {
    for (const [key, entry] of dnsCache) {
      if (entry.expiresAtMs <= nowMs) {
        dnsCache.delete(key)
      }
    }
    if (dnsCache.size >= MAX_CACHE_ENTRIES) {
      dnsCache.clear()
    }
  }
  const ttl = domains.length > 0 ? CACHE_HIT_TTL_MS : CACHE_MISS_TTL_MS
  dnsCache.set(host, { domains, ips, expiresAtMs: nowMs + ttl })
}

/** 将规范化 IP 或主机名映射为故障域（IPv4 `/24`、IPv6 `/48`、其余保留规范化主机名）。 */
export function formatIpFailureDomain(server: string): string {
  const host = normalizeServerHost(server)
  const v4 = parseIpv4Octets(host)
  if (v4) {
    return `${v4[0]}.${v4[1]}.${v4[2]}.0/24`
  }
  if (host.includes(':')) {
    return `v6:${host.split(':').slice(0, 3).join(':')}`
  }
  return host
}

async function resolveSingleHost(
  host: string,
  query: (host: string, recordType: 'A' | 'AAAA') => Promise<string[]>,
  nowMs: number
): Promise<readonly string[]> {
  const cached = readCached(host, nowMs)
  if (cached !== undefined) {
    return cached.domains
  }
  const v4 = await query(host, 'A')
  const ips = v4.length > 0 ? v4 : await query(host, 'AAAA')
  const domains = [...new Set(ips.map((ip) => formatIpFailureDomain(ip)))].sort()
  writeCached(host, domains, ips, nowMs)
  return domains
}

/** 只读返回最近一次 DNS 解析缓存的公网 IP 列表（零网络调用），供传输层物理入口短路熔断精确匹配。 */
export function getCachedResolvedServerIps(
  server: string,
  nowMs: number = Date.now()
): readonly string[] {
  const host = normalizeServerHost(server)
  if (!host || isIpLiteral(host)) {
    return []
  }
  return readCached(host, nowMs)?.ips ?? []
}

/**
 * 使用注入的 DNS 查询器批量把候选服务器域名解析为真实公网 IP 故障域（IPv4 `/24`、IPv6 `/48`）。
 * IP 字面量与解析失败的域名不出现在结果中，上游自然回退至规范化主机名。永不抛出。
 */
export async function resolvePoolServerDomainsWithQuery(
  servers: readonly string[],
  query: (host: string, recordType: 'A' | 'AAAA') => Promise<string[]>,
  nowMs: number = Date.now()
): Promise<ReadonlyMap<string, readonly string[]>> {
  const hosts = [
    ...new Set(
      servers
        .map((server) => normalizeServerHost(server))
        .filter((host) => host.length > 0 && !isIpLiteral(host))
    )
  ]
  const resolved = new Map<string, readonly string[]>()
  if (hosts.length === 0) {
    return resolved
  }

  let cursor = 0
  const workerCount = Math.min(DNS_CONCURRENCY, hosts.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < hosts.length) {
        const index = cursor
        cursor += 1
        const host = hosts[index]
        const domains = await resolveSingleHost(host, query, nowMs).catch(() => [])
        if (domains.length > 0) {
          resolved.set(host, domains)
        }
      }
    })
  )
  return resolved
}

export function clearPoolDnsCacheForTest(): void {
  dnsCache.clear()
}
