// [INPUT] MihomoConfig.rules
// [OUTPUT] ensureDomesticDirectRules
// [POS] 国内公共服务（钉钉等）的直连规则：这些域名可能不在订阅的 GEOSITE,CN 列表中，或订阅未带国内分流能力，显式前置 DIRECT 保证可达；仅路由，不改 DNS。

const DOMESTIC_DIRECT_RULES = [
  'DOMAIN-SUFFIX,dingtalk.com,DIRECT',
  'DOMAIN-SUFFIX,dingtalkapps.com,DIRECT'
] as const

function hasRule(rules: string[], candidate: string): boolean {
  const trimmed = candidate.trim()
  return rules.some((entry) => {
    const e = entry.trim()
    return e === trimmed || e.startsWith(`${trimmed},`)
  })
}

/** Prepend domestic-service direct rules so they bypass proxy groups. Idempotent. */
export function ensureDomesticDirectRules(profile: MihomoConfig): void {
  const existing = (profile.rules as string[] | undefined) ?? []
  const additions = DOMESTIC_DIRECT_RULES.filter((rule) => !hasRule(existing, rule))
  if (additions.length === 0) {
    return
  }
  ;(profile as MihomoConfig).rules = [...additions, ...existing]
}