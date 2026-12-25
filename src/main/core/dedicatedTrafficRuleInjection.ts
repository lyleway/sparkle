// [INPUT] cursorProxyGroup::GEMINI_DEDICATED_GROUP_NAME/GROK_DEDICATED_GROUP_NAME/STRIPE_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         customProxyGroups::HONG_KONG_FILTER_GROUP_NAME (POS: Sparkle 自有分组注入) ·
//         regionalAutoSelectGroupsCore::buildRegionalAutoSelectGroupName (POS: 地区 url-test 组构建)
// [OUTPUT] injectDedicatedTrafficRules: X / Twitter → Sparkle-香港，Stripe → stripe 专用，grok.com → grok 专用，Gemini 域名 → gemini专用 ·
//          injectRegionTrafficRules: muse.ai → Sparkle-美国（调用点必须在地区组生成之后） ·
//          GEMINI_TRAFFIC_RULE_BASES: Gemini 专用流量规则基准清单
// [POS] stripe、香港、grok、Gemini 与地区组专用流量的前置规则：对应分组存在才注入，已有同文规则不重复，排在订阅的节点选择 / OpenAI 规则之前；
//       地区组由自动选路步骤生成、晚于其余专用组，所以地区规则单独一个入口，由流水线在地区组生成之后调用。

import {
  GEMINI_DEDICATED_GROUP_NAME,
  GROK_DEDICATED_GROUP_NAME,
  STRIPE_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { HONG_KONG_FILTER_GROUP_NAME } from './customProxyGroups'
import { buildRegionalAutoSelectGroupName } from './regionalAutoSelectGroupsCore'

/** X / Twitter — routed to the HK url-test group. */
const HONG_KONG_TRAFFIC_RULE_BASES = [
  'DOMAIN-SUFFIX,x.com',
  'DOMAIN-KEYWORD,twitter',
  'DOMAIN-SUFFIX,twitter.com',
  'DOMAIN-SUFFIX,t.co',
  'DOMAIN-SUFFIX,twimg.co',
  'DOMAIN-SUFFIX,twimg.com',
  'DOMAIN-SUFFIX,twimg.org'
] as const

/** Grok web app — routed to the group that only accepts nodes returning HTTP 200. */
const GROK_TRAFFIC_RULE_BASES = ['DOMAIN-SUFFIX,grok.com'] as const

/** Stripe — routed to the selectable Stripe group (自动选择 + Sparkle region groups). */
const STRIPE_TRAFFIC_RULE_BASES = ['DOMAIN-SUFFIX,stripe.com'] as const

/**
 * Gemini 网页端、AI Studio 及其全套会话/生成后端与静态资源 — routed to the region-verified Gemini group.
 * `generativelanguage.googleapis.com`（Gemini API）不在此列：它已由 antigravityRuleInjection
 * 指向经真实 Google AI 请求验证的 `🎯 agy 专用`，两处同时抢同一域名只会留下一条被遮蔽的死规则。
 */
export const GEMINI_TRAFFIC_RULE_BASES = [
  'DOMAIN-SUFFIX,gemini.google.com',
  'DOMAIN-SUFFIX,gemini.google',
  'DOMAIN-SUFFIX,bard.google.com',
  'DOMAIN-SUFFIX,aistudio.google.com',
  'DOMAIN-SUFFIX,ai.studio',
  'DOMAIN-SUFFIX,makersuite.google.com',
  'DOMAIN,ai.google.dev',
  'DOMAIN-SUFFIX,generativeai.google',
  'DOMAIN-KEYWORD,geminiweb-pa',
  'DOMAIN-KEYWORD,appsgenaiserver-pa',
  'DOMAIN-KEYWORD,alkalimakersuite-pa',
  'DOMAIN-KEYWORD,alkalicore-pa',
  'DOMAIN-SUFFIX,geller-pa.googleapis.com',
  'DOMAIN-SUFFIX,proactivebackend-pa.googleapis.com',
  'DOMAIN-SUFFIX,robinfrontend-pa.googleapis.com',
  'DOMAIN-SUFFIX,aisandbox-pa.googleapis.com',
  'DOMAIN-SUFFIX,gemini.gstatic.com',
  'DOMAIN-SUFFIX,notebooklm.google.com',
  'DOMAIN-SUFFIX,notebooklm.google',
  'DOMAIN-SUFFIX,deepmind.google',
  'DOMAIN-SUFFIX,deepmind.com',
  'DOMAIN-SUFFIX,jules.google'
] as const

/** muse.ai (and its auth / api subdomains) — routed to the US region url-test group. */
const US_TRAFFIC_RULE_BASES = ['DOMAIN-SUFFIX,muse.ai'] as const

function hasProxyGroup(profile: MihomoConfig, name: string): boolean {
  const groups = profile['proxy-groups'] as { name: string }[] | undefined
  return groups?.some((group) => group.name === name) ?? false
}

/** Prepend rules so they beat subscription 🚀 节点选择 / 🤖 OpenAI targets. Idempotent. */
function prependTrafficRules(
  profile: MihomoConfig,
  ruleBases: readonly string[],
  groupName: string
): void {
  if (!hasProxyGroup(profile, groupName)) {
    return
  }

  const existing = (profile.rules as string[] | undefined) ?? []
  const existingSet = new Set(existing.map((rule) => rule.trim()))
  const prefix: string[] = []

  for (const ruleBase of ruleBases) {
    const rule = `${ruleBase},${groupName}`
    if (!existingSet.has(rule)) {
      prefix.push(rule)
      existingSet.add(rule)
    }
  }

  if (prefix.length === 0) {
    return
  }

  profile.rules = [...prefix, ...existing] as MihomoConfig['rules']
}

export function injectDedicatedTrafficRules(profile: MihomoConfig): void {
  prependTrafficRules(profile, STRIPE_TRAFFIC_RULE_BASES, STRIPE_DEDICATED_GROUP_NAME)
  prependTrafficRules(profile, HONG_KONG_TRAFFIC_RULE_BASES, HONG_KONG_FILTER_GROUP_NAME)
  prependTrafficRules(profile, GROK_TRAFFIC_RULE_BASES, GROK_DEDICATED_GROUP_NAME)
  prependTrafficRules(profile, GEMINI_TRAFFIC_RULE_BASES, GEMINI_DEDICATED_GROUP_NAME)
}

/**
 * `Sparkle-<地区>` 由自动选路步骤生成，晚于 `injectDedicatedTrafficRules` 的调用点：
 * 在它生成之前调用，目标组还不存在，规则会被存在性检查整体跳过。
 */
export function injectRegionTrafficRules(profile: MihomoConfig): void {
  prependTrafficRules(profile, US_TRAFFIC_RULE_BASES, buildRegionalAutoSelectGroupName('美国'))
}
