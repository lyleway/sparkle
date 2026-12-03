// [INPUT] prependDirectRules::prependDirectRules (POS: 直连规则前置去重)
// [OUTPUT] ensureDomesticDirectRules
// [POS] 国内公共服务（钉钉等）的直连规则：这些域名可能不在订阅的 GEOSITE,CN 列表中，或订阅未带国内分流能力，显式前置 DIRECT 保证可达；仅路由，不改 DNS。

import { prependDirectRules } from './prependDirectRules'

const DOMESTIC_DIRECT_RULES = [
  'DOMAIN-SUFFIX,dingtalk.com,DIRECT',
  'DOMAIN-SUFFIX,dingtalkapps.com,DIRECT'
] as const

/** Prepend domestic-service direct rules so they bypass proxy groups. Idempotent. */
export function ensureDomesticDirectRules(profile: MihomoConfig): void {
  prependDirectRules(profile, DOMESTIC_DIRECT_RULES)
}
