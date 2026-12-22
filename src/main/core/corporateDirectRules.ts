// [INPUT] corporateDefaultInterface::readDefaultInterface (POS: 默认网卡读取层) ·
//         corporateDnsCore::buildCorporateNameservers (POS: 公司 DNS 解析器的纯逻辑) ·
//         prependDirectRules::prependDirectRules (POS: 直连规则前置去重)
// [OUTPUT] CORPORATE_DIRECT_RULES · CORPORATE_NAMESERVER_SUFFIXES · ensureCorporateDirectRules · ensureCorporateDnsPolicy
// [POS] 公司内网域名的直连规则与 DNS 策略：内网域名规则前置为 DIRECT；DNS 启用时，这些域名改用默认网卡的 DHCP 解析器加办公室静态解析器。

import { readDefaultInterface } from './corporateDefaultInterface'
import { buildCorporateNameservers } from './corporateDnsCore'
import { prependDirectRules } from './prependDirectRules'

export const CORPORATE_DIRECT_RULES = [
  'DOMAIN,gitlab.staff.xdf.cn,DIRECT',
  'DOMAIN-SUFFIX,staff.xdf.cn,DIRECT',
  'DOMAIN-SUFFIX,staff.neworiental.org,DIRECT',
  'DOMAIN-SUFFIX,koolearn.com,DIRECT',
  'DOMAIN-SUFFIX,neibu.koolearn.com,DIRECT',
  // macOS search-domain appends staff.neworiental.org; SUFFIX alone misses those FQDNs.
  'DOMAIN-KEYWORD,neibu.koolearn.com,DIRECT'
] as const

export const CORPORATE_NAMESERVER_SUFFIXES = [
  '+.koolearn.com',
  '+.neibu.koolearn.com',
  '+.staff.neworiental.org',
  '+.staff.xdf.cn'
] as const

/** Prepend corporate intranet hosts so they bypass proxy groups like 全球直连 → 自动选择. */
export function ensureCorporateDirectRules(profile: MihomoConfig): void {
  prependDirectRules(profile, CORPORATE_DIRECT_RULES)
}

function applyCorporateNameserverPolicy(profile: MihomoConfig, servers: readonly string[]): void {
  const dns = profile.dns as MihomoDNSConfig
  const existing = {
    ...((dns['nameserver-policy'] as Record<string, string[]> | undefined) ?? {})
  }

  for (const suffix of CORPORATE_NAMESERVER_SUFFIXES) {
    existing[suffix] = [...servers]
  }

  dns['nameserver-policy'] = existing
}

/** Route corporate domains through the live DHCP resolver of the default interface, plus static office resolvers. */
export async function ensureCorporateDnsPolicy(
  profile: MihomoConfig,
  options?: { servers?: readonly string[] }
): Promise<void> {
  if (profile.dns?.enable !== true) {
    return
  }

  const servers = options?.servers ?? buildCorporateNameservers(await readDefaultInterface())
  applyCorporateNameserverPolicy(profile, servers)
}
