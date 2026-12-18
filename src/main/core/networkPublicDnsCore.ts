// 纯国内双厂商公共 DNS：避免向 macOS Wi-Fi 写入 1.1.1.1 触发 Chromium automatic Secure DNS 自动升级到 chrome.cloudflare-dns.com 绕过 mihomo DNS。
export const PUBLIC_DNS_SERVERS = '223.5.5.5 119.29.29.29' as const

/** originDNS is captured once; public DNS must be applied on every TUN start. */
export function shouldPersistOriginDns(originDNS: string | undefined): boolean {
  return originDNS === undefined
}

export function publicDnsServerList(): string[] {
  return PUBLIC_DNS_SERVERS.split(' ')
}
