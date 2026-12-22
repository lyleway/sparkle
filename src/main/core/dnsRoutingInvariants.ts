// [INPUT] corporateDirectRules::CORPORATE_DIRECT_RULES/CORPORATE_NAMESERVER_SUFFIXES/ensureCorporateDirectRules (POS: 公司内网域名的直连规则与 DNS 策略) ·
//         corporateDnsCore::buildCorporateNameservers (POS: 公司 DNS 解析器的纯逻辑)
// [OUTPUT] ensureRuntimeDnsRoutingInvariants: 流水线落盘前的 DNS/内网路由不变量守卫与自愈
// [POS] 运行时路由不变量守卫。配置生成流水线最后一道防线：DNS 开启时强制 DIRECT 出站遵循 nameserver-policy，并确保公司内网直连规则与办公 DNS 策略都还在；任何后续步骤破坏这些不变量都会被立即修复并交给工厂记录，避免内网域名再次解析失败。

import { buildCorporateNameservers } from './corporateDnsCore'
import {
  CORPORATE_DIRECT_RULES,
  CORPORATE_NAMESERVER_SUFFIXES,
  ensureCorporateDirectRules
} from './corporateDirectRules'

export interface RuntimeDnsRoutingInvariantReport {
  repaired: string[]
  violations: string[]
}

function hasRule(rules: readonly string[], candidate: string): boolean {
  return rules.some((entry) => {
    const trimmed = entry.trim()
    return trimmed === candidate || trimmed.startsWith(`${candidate},`)
  })
}

function normalizeServers(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) {
    return value
  }
  return typeof value === 'string' && value.trim() ? [value] : []
}

/**
 * Verify and repair DNS routing invariants at the end of profile generation.
 * Idempotent: a profile that already satisfies every invariant is left untouched.
 */
export function ensureRuntimeDnsRoutingInvariants(
  profile: MihomoConfig
): RuntimeDnsRoutingInvariantReport {
  const repaired: string[] = []
  const currentRules = Array.isArray(profile.rules) ? (profile.rules as string[]) : []
  const missingCorporateRules = CORPORATE_DIRECT_RULES.filter(
    (rule) => !hasRule(currentRules, rule)
  )
  if (missingCorporateRules.length > 0) {
    ensureCorporateDirectRules(profile)
    repaired.push(`corporate-direct-rules:${missingCorporateRules.length}`)
  }

  const dns = profile.dns
  if (dns?.enable === true) {
    const dnsConfig = dns as MihomoDNSConfig
    if (dnsConfig['direct-nameserver-follow-policy'] !== true) {
      dnsConfig['direct-nameserver-follow-policy'] = true
      repaired.push('direct-nameserver-follow-policy')
    }
    const existingPolicy = dnsConfig['nameserver-policy']
    const policy: Record<string, string | string[]> = existingPolicy ? { ...existingPolicy } : {}
    const interfaceName =
      typeof profile['interface-name'] === 'string' ? profile['interface-name'] : undefined
    const servers = buildCorporateNameservers(interfaceName)
    const repairedPolicyKeys: string[] = []
    for (const suffix of CORPORATE_NAMESERVER_SUFFIXES) {
      if (normalizeServers(policy[suffix]).length === 0) {
        policy[suffix] = [...servers]
        repairedPolicyKeys.push(suffix)
      }
    }
    if (repairedPolicyKeys.length > 0) {
      dnsConfig['nameserver-policy'] = policy
      repaired.push(...repairedPolicyKeys.map((suffix) => `nameserver-policy:${suffix}`))
    }
  }

  const violations: string[] = []
  const finalRules = Array.isArray(profile.rules) ? (profile.rules as string[]) : []
  for (const rule of CORPORATE_DIRECT_RULES) {
    if (!hasRule(finalRules, rule)) {
      violations.push(`missing-rule:${rule}`)
    }
  }
  if (dns?.enable === true) {
    const dnsConfig = dns as MihomoDNSConfig
    if (dnsConfig['direct-nameserver-follow-policy'] !== true) {
      violations.push('direct-nameserver-follow-policy')
    }
    if (!dnsConfig['direct-nameserver']?.length) {
      violations.push('direct-nameserver')
    }
    const policy = dnsConfig['nameserver-policy']
    for (const suffix of CORPORATE_NAMESERVER_SUFFIXES) {
      if (normalizeServers(policy?.[suffix]).length === 0) {
        violations.push(`nameserver-policy:${suffix}`)
      }
    }
  }
  return { repaired, violations }
}
