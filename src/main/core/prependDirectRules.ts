// [INPUT] MihomoConfig.rules
// [OUTPUT] prependDirectRules
// [POS] 把一组直连规则前置到订阅规则之前并去重：订阅里已有同一条规则（含策略后追加了 no-resolve 等参数的写法）就不再添加，重复调用结果不变；公司内网与国内公共服务两处直连规则共用。

/** 策略后可以跟 no-resolve 等参数，带参数的写法与同文规则是同一条；比较前去掉首尾空白，避免格式差异造成重复前置。 */
function hasRule(rules: readonly string[], candidate: string): boolean {
  return rules.some((entry) => {
    const trimmed = entry.trim()
    return trimmed === candidate || trimmed.startsWith(`${candidate},`)
  })
}

/** Prepend the rules the profile does not have yet, so they win over every subscription rule. Idempotent. */
export function prependDirectRules(profile: MihomoConfig, rules: readonly string[]): void {
  const existing = profile.rules ?? []
  const additions = rules.filter((rule) => !hasRule(existing, rule))
  if (additions.length === 0) {
    return
  }
  profile.rules = [...additions, ...existing]
}
