// [INPUT] 无本地依赖
// [OUTPUT] BROWSER_DOH_BYPASS_GUARD_RULES · ensureBrowserDohBypassGuardRules · ensureDnsBootstrapResilience · ensureDnsFallbackIntegrity · ensureTunStrictRoute
// [POS] DNS 完整性与国内/海外解析器正交隔离：主解析与直连解析仅用国内 DNS 并清洗海外公共 DNS 防止国内 CDN 漂移；DNS 开启时强制 `direct-nameserver-follow-policy: true` 使 DIRECT 出站遵循 `nameserver-policy`（公司内网域名走内网 DNS）；抗污染 fallback 仅用海外加密 DNS，前置拦截浏览器自动 DoH 旁路端点，TUN 开启时强制 strict-route。

const OVERSEAS_FALLBACK = [
  'tls://1.1.1.1',
  'https://1.1.1.1/dns-query',
  'https://8.8.8.8/dns-query',
  'https://dns.google/dns-query'
] as const

const OVERSEAS_PUBLIC_DNS_HOSTS = new Set([
  '1.1.1.1',
  '1.0.0.1',
  '8.8.8.8',
  '8.8.4.4',
  '9.9.9.9',
  '2606:4700:4700::1111',
  '2606:4700:4700::1001',
  '2001:4860:4860::8888',
  '2001:4860:4860::8844',
  'dns.google',
  'one.one.one.one',
  'dns.quad9.net'
])

const OVERSEAS_PUBLIC_DNS_SUFFIXES = ['cloudflare-dns.com'] as const

const DOMESTIC_PUBLIC_DNS_HOSTS = new Set([
  '223.5.5.5',
  '223.6.6.6',
  '119.29.29.29',
  '1.12.12.12',
  '120.53.53.53',
  '114.114.114.114',
  '180.76.76.76',
  '2400:3200::1',
  '2400:3200:baba::1',
  '2402:4e00::'
])

const DOMESTIC_PUBLIC_DNS_SUFFIXES = ['alidns.com', 'doh.pub', 'dot.pub'] as const

export const BROWSER_DOH_BYPASS_GUARD_RULES = [
  'DOMAIN,chrome.cloudflare-dns.com,REJECT',
  'DOMAIN,use-application-dns.net,REJECT'
] as const

function matchesDomainSuffix(host: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
}

/** 提取 mihomo DNS 服务器条目中的主机名/IP，剥离协议、端口与 `#代理组` 后缀。 */
function extractDnsServerHost(entry: string): string {
  const withoutFragment = entry.trim().split('#', 1)[0].trim()
  if (!withoutFragment) {
    return ''
  }
  if (withoutFragment.includes('://')) {
    try {
      return new URL(withoutFragment).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    } catch {
      return ''
    }
  }
  if (withoutFragment.startsWith('[')) {
    const end = withoutFragment.indexOf(']')
    return end > 1 ? withoutFragment.slice(1, end).toLowerCase() : ''
  }
  // 裸 IPv6 地址包含多个冒号，不能按单冒号切端口。
  if (withoutFragment.indexOf(':') !== withoutFragment.lastIndexOf(':')) {
    return withoutFragment.toLowerCase()
  }
  return withoutFragment.split(':', 1)[0].toLowerCase()
}

function isOverseasPublicDns(entry: string): boolean {
  const host = extractDnsServerHost(entry)
  return (
    OVERSEAS_PUBLIC_DNS_HOSTS.has(host) || matchesDomainSuffix(host, OVERSEAS_PUBLIC_DNS_SUFFIXES)
  )
}

function isDomesticPublicDns(entry: string): boolean {
  const host = extractDnsServerHost(entry)
  return (
    DOMESTIC_PUBLIC_DNS_HOSTS.has(host) || matchesDomainSuffix(host, DOMESTIC_PUBLIC_DNS_SUFFIXES)
  )
}

function stripOverseasPublicDns(entries: string[] | undefined): string[] {
  return (entries ?? []).filter((entry) => !isOverseasPublicDns(entry))
}

function stripDomesticPublicDns(entries: string[] | undefined): string[] {
  return (entries ?? []).filter((entry) => !isDomesticPublicDns(entry))
}

const FALLBACK_FILTER_IPCIDR = [
  '240.0.0.0/4',
  '0.0.0.0/32',
  /** GFW DNS pollution sink (Twitter/Facebook-style fake IPs reused for OpenAI/Google). */
  '128.242.0.0/16',
  '185.45.0.0/16',
  '31.13.0.0/16',
  '208.31.0.0/16',
  '108.160.0.0/16',
  '104.244.0.0/16',
  '157.240.0.0/16'
] as const

/** Domains where geoip/ipcidr fallback is insufficient — keep list minimal. */
const FALLBACK_FILTER_DOMAINS = [
  '+.google.com',
  '+.facebook.com',
  '+.youtube.com',
  '+.twitter.com',
  '+.github.com'
] as const

/** mihomo's fallback-filter values are a loose bag — only arrays/strings are string lists. */
function asStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.map(String)
  }
  return typeof value === 'string' && value.trim() ? [value] : undefined
}

function mergeStringList(existing: string[] | undefined, defaults: readonly string[]): string[] {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const item of [...(existing ?? []), ...defaults]) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    merged.push(trimmed)
  }
  return merged
}

function prependStringList(preferred: readonly string[], existing: string[] | undefined): string[] {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const item of [...preferred, ...(existing ?? [])]) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    merged.push(trimmed)
  }
  return merged
}

const DOMESTIC_UDP_BOOTSTRAP_NAMESERVERS = ['223.5.5.5', '119.29.29.29'] as const
const DOMESTIC_TLS_BOOTSTRAP_NAMESERVERS = ['tls://223.5.5.5', 'tls://1.12.12.12'] as const
const DOMESTIC_PROXY_SERVER_NAMESERVERS = ['223.5.5.5', '119.29.29.29', 'tls://223.5.5.5'] as const

/** nameserver-policy bypasses fallback; strip overseas domains from subscription overlays. */
const STRIP_NAMESERVER_POLICY_DOMAINS = [
  '+.google.com',
  '+.googleapis.com',
  '+.gstatic.com',
  '+.googlevideo.com',
  '+.openai.com',
  '+.chatgpt.com',
  '+.oaistatic.com',
  '+.oaiusercontent.com',
  '+.auth0.openai.com'
] as const

function stripPollutionSensitiveNameserverPolicy(profile: MihomoConfig): void {
  const policy = profile.dns?.['nameserver-policy'] as Record<string, string[]> | undefined
  if (!policy) {
    return
  }
  for (const domain of STRIP_NAMESERVER_POLICY_DOMAINS) {
    delete policy[domain]
  }
  if (Object.keys(policy).length === 0) {
    delete (profile.dns as MihomoDNSConfig)['nameserver-policy']
  }
}

function isDoHOnly(nameservers: string[] | undefined): boolean {
  if (!nameservers?.length) {
    return true
  }
  return nameservers.every((entry) => {
    const normalized = entry.trim().toLowerCase()
    return (
      normalized.startsWith('https://') ||
      normalized.startsWith('http://') ||
      normalized.startsWith('h3://')
    )
  })
}

/** DoH bootstrap can fail under TUN; enforce domestic-only primary/direct resolvers. */
export function ensureDnsBootstrapResilience(profile: MihomoConfig): void {
  if (!profile.dns?.enable) {
    return
  }

  const dns = profile.dns as MihomoDNSConfig

  const cleanedDefault = stripOverseasPublicDns(dns['default-nameserver'])
  dns['default-nameserver'] = isDoHOnly(cleanedDefault)
    ? prependStringList(DOMESTIC_UDP_BOOTSTRAP_NAMESERVERS, cleanedDefault)
    : cleanedDefault

  const cleanedNameservers = stripOverseasPublicDns(dns.nameserver)
  dns.nameserver = isDoHOnly(cleanedNameservers)
    ? prependStringList(DOMESTIC_TLS_BOOTSTRAP_NAMESERVERS, cleanedNameservers)
    : cleanedNameservers

  const cleanedDirect = stripOverseasPublicDns(dns['direct-nameserver'])
  dns['direct-nameserver'] =
    cleanedDirect.length > 0 ? cleanedDirect : [...DOMESTIC_TLS_BOOTSTRAP_NAMESERVERS]

  // DIRECT 出站默认只查 direct-nameserver 而忽略 nameserver-policy；开启后公司内网域名才会走内网 DNS，
  // 否则公共 DoT 对内部域名返回空答案，TUN 嗅探回域名后二次解析失败。
  dns['direct-nameserver-follow-policy'] = true

  // 仅在订阅未配置 proxy-server-nameserver 时补全纯国内解析器；
  // 若订阅已自带私有 DoH（如 IP-literal DoH），绝不混入公共 DNS 并发抢答毒化节点解析。
  if (!dns['proxy-server-nameserver']?.length) {
    dns['proxy-server-nameserver'] = [...DOMESTIC_PROXY_SERVER_NAMESERVERS]
  }
}

/** Preserve overseas subscription fallback DNS; inject pure-overseas fallback when missing. */
export function ensureDnsFallbackIntegrity(profile: MihomoConfig): void {
  if (!profile.dns?.enable) {
    return
  }

  ensureDnsBootstrapResilience(profile)
  stripPollutionSensitiveNameserverPolicy(profile)

  const dns = profile.dns as MihomoDNSConfig
  const cleanedFallback = stripDomesticPublicDns(dns.fallback)
  dns.fallback = cleanedFallback.length > 0 ? cleanedFallback : [...OVERSEAS_FALLBACK]

  const existingFilter = (dns['fallback-filter'] ?? {}) as NonNullable<
    MihomoDNSConfig['fallback-filter']
  >
  dns['fallback-filter'] = {
    ...existingFilter,
    /** Overseas CDN IPs are valid for OpenAI/Google; ipcidr catches fake pollution only. */
    geoip: existingFilter.geoip ?? false,
    ipcidr: mergeStringList(asStringList(existingFilter.ipcidr), FALLBACK_FILTER_IPCIDR),
    domain: mergeStringList(asStringList(existingFilter.domain), FALLBACK_FILTER_DOMAINS)
  }
}

/**
 * Block browser automatic DoH bypass endpoints ahead of subscription rules when mihomo DNS is on.
 * Must run immediately before injectQuicTrafficRules so QUIC/STUN stay at indices 0..1 while
 * these rules stay ahead of any subscription `DOMAIN-KEYWORD,chrome,...` proxy rule.
 */
export function ensureBrowserDohBypassGuardRules(profile: MihomoConfig): void {
  if (!profile.dns?.enable) {
    return
  }

  const guard = new Set<string>(BROWSER_DOH_BYPASS_GUARD_RULES)
  const rest = ((profile.rules as string[] | undefined) ?? []).filter(
    (rule) => !guard.has(rule.trim())
  )
  profile.rules = [...BROWSER_DOH_BYPASS_GUARD_RULES, ...rest] as MihomoConfig['rules']
}

/** Prevent DNS/connection leak when TUN is enabled (subscription default). */
export function ensureTunStrictRoute(profile: MihomoConfig): void {
  if (!profile.tun?.enable) {
    return
  }
  const tun = profile.tun as MihomoTunConfig
  tun['strict-route'] = true
}
