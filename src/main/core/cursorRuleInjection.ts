// [INPUT] cursorAppBundlePathsCore::CURSOR_DEDICATED_PROCESS_PATH_PATTERNS/CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES/CURSOR_NODE_SELECT_APP_PATH_PREFIXES (POS: Cursor 进程路径常量) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/LEGACY_CURSOR_DEDICATED_GROUP_NAMES/resolveCursorStableSelectorGroup/resolveGeneralProxySelectGroup (POS: Sparkle 分组名常量与判定谓词) ·
//         ruleSyntax::parseRule (POS: 规则文本解析与策略改写)
// [OUTPUT] CURSOR_PROXY_DOMAINS · CURSOR_RULE_HOST_MARKERS · stripUnscopedCursorDedicatedRules · injectCursorDomainRules
// [POS] Cursor 路由规则注入：Cursor 域名规则与进程路径限定 AND 规则 → `🎯 Cursor 专用`（命中进程的全部连接走专用组，与域名无关）；清理未限定路径的旧 Cursor 规则。规则文本一律经 `ruleSyntax` 读取。

import {
  CURSOR_DEDICATED_PROCESS_PATH_PATTERNS,
  CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES,
  CURSOR_NODE_SELECT_APP_PATH_PREFIXES
} from './cursorAppBundlePathsCore'
import {
  CURSOR_DEDICATED_GROUP_NAME,
  LEGACY_CURSOR_DEDICATED_GROUP_NAMES,
  resolveCursorStableSelectorGroup,
  resolveGeneralProxySelectGroup
} from './cursorProxyGroup'
import { parseRule } from './ruleSyntax'

/** Cursor Agent / Chat API hosts (HTTP/2 bidi + SSE). */
export const CURSOR_PROXY_DOMAINS = [
  'agent.api5.cursor.sh',
  'agentn.global.api5.cursor.sh',
  'agentn.global.api5lat.cursor.sh',
  'api2.cursor.sh',
  'api2geo.cursor.sh',
  'api2direct.cursor.sh',
  'api3.cursor.sh',
  'api4.cursor.sh',
  'api5.cursor.sh',
  'us-asia.gcpp.cursor.sh',
  'us-eu.gcpp.cursor.sh',
  'us-only.gcpp.cursor.sh',
  'prod.authentication.cursor.sh',
  'authenticator.cursor.sh',
  'repo42.cursor.sh',
  'downloads.cursor.com',
  'cursor-cdn.com',
  'metrics.cursor.sh',
  'cursorapi.com'
] as const

function buildAndRule(innerRules: readonly string[], mainGroup: string): string {
  const wrapped = innerRules.map((rule) => `(${rule})`).join(',')
  return `AND,(${wrapped}),${mainGroup}`
}

function pushRuleIfMissing(prefix: string[], existing: Set<string>, rule: string): void {
  if (!existing.has(rule)) {
    prefix.push(rule)
    existing.add(rule)
  }
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** mihomo PROCESS-PATH is exact-match only; bundle installs need REGEX prefix matching. */
function buildProcessPathMatcher(pattern: string): string {
  return `PROCESS-PATH-REGEX,${pattern}`
}

/** 显式给出的安装包前缀 → 锚定在路径开头的正则。 */
function prefixToPattern(appPrefix: string): string {
  return `^${escapeRegexLiteral(appPrefix)}/`
}

/** 去空白、去空串；显式前缀转成正则，并排除已被更高优先级的名单占用的条目。 */
function resolveExplicitPatterns(
  prefixes: readonly string[],
  reserved: ReadonlySet<string>
): string[] {
  return prefixes
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map(prefixToPattern)
    .filter((pattern) => !reserved.has(pattern))
}

const CURSOR_DEDICATED_GROUP_NAMES = new Set<string>([
  CURSOR_DEDICATED_GROUP_NAME,
  ...LEGACY_CURSOR_DEDICATED_GROUP_NAMES
])

/** 判定「这是 Cursor 的域名」的标记：规则注入识别 Cursor 规则、稳定度台账识别 Cursor 流量共用。 */
export const CURSOR_RULE_HOST_MARKERS = [
  'cursor.sh',
  'cursor.com',
  'cursorapi.com',
  'cursor-cdn.com',
  'gcpp.cursor'
] as const

function isCursorDedicatedTrafficRuleParts(parts: readonly string[]): boolean {
  const ruleType = parts[0]
  const payload = parts[1]?.toLowerCase() ?? ''

  if (ruleType === 'DOMAIN') {
    return CURSOR_RULE_HOST_MARKERS.some(
      (marker) => payload === marker || payload.endsWith(`.${marker}`) || payload.includes(marker)
    )
  }

  if (ruleType === 'DOMAIN-SUFFIX') {
    return CURSOR_RULE_HOST_MARKERS.some(
      (marker) => payload === marker || payload.endsWith(marker) || marker.endsWith(payload)
    )
  }

  if (ruleType === 'DOMAIN-KEYWORD') {
    return payload.includes('cursor')
  }

  return false
}

function isUnscopedCursorDedicatedRuleParts(parts: readonly string[]): boolean {
  if (parts[0] === 'PROCESS-NAME') {
    return true
  }

  return isCursorDedicatedTrafficRuleParts(parts)
}

function isPathScopedCursorDedicatedRule(rule: string): boolean {
  const trimmed = rule.trim()
  if (trimmed.startsWith('AND,')) {
    return trimmed.includes('PROCESS-PATH')
  }
  return trimmed.startsWith('PROCESS-PATH')
}

/** Drop override/subscription naked Cursor rules so only path-scoped AND rules hit the dedicated group. */
export function stripUnscopedCursorDedicatedRules(profile: MihomoConfig): void {
  const rules = profile.rules as string[] | undefined
  if (!rules?.length) {
    return
  }

  profile.rules = rules.filter((rule) => {
    const parsed = parseRule(rule)
    if (!parsed || !CURSOR_DEDICATED_GROUP_NAMES.has(parsed.policy)) {
      return true
    }

    return isPathScopedCursorDedicatedRule(rule) || !isUnscopedCursorDedicatedRuleParts(parsed.head)
  }) as MihomoConfig['rules']
}

function injectPathScopedRules(
  prefix: string[],
  existing: Set<string>,
  mainGroup: string,
  processPathPatterns: readonly string[]
): void {
  for (const pattern of processPathPatterns) {
    const pathMatcher = buildProcessPathMatcher(pattern)

    for (const domain of CURSOR_PROXY_DOMAINS) {
      pushRuleIfMissing(
        prefix,
        existing,
        buildAndRule([`DOMAIN,${domain}`, pathMatcher], mainGroup)
      )
    }

    pushRuleIfMissing(
      prefix,
      existing,
      buildAndRule([`DOMAIN-SUFFIX,cursor.sh`, pathMatcher], mainGroup)
    )
    pushRuleIfMissing(
      prefix,
      existing,
      buildAndRule([`DOMAIN-SUFFIX,cursor.com`, pathMatcher], mainGroup)
    )

    pushRuleIfMissing(prefix, existing, `${pathMatcher},${mainGroup}`)
  }
}

/**
 * Prepend process-path-scoped Cursor rules:
 * - dedicated processes (default: any `Cursor*.app` bundle + cursor-agent runtime) → 🎯 Cursor 专用
 * - node-select bundles (default: none) → 🚀 节点选择 / 自动选择
 * - optional DIRECT fallback prefixes when configured
 *
 * 显式传入的 `appPathPrefixes` 非空时取代默认的进程路径模式。
 */
export function injectCursorDomainRules(
  profile: MihomoConfig,
  appPathPrefixes: readonly string[] = [],
  directFallbackPathPrefixes: readonly string[] = CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES,
  nodeSelectPathPrefixes: readonly string[] = CURSOR_NODE_SELECT_APP_PATH_PREFIXES
): void {
  const groups = profile['proxy-groups'] as ControllerMixedGroup[] | undefined
  const dedicatedGroup = resolveCursorStableSelectorGroup(groups ?? [])?.name
  const nodeSelectGroup = resolveGeneralProxySelectGroup(groups ?? [])?.name

  const rules = (profile.rules as string[] | undefined) ?? []
  const existing = new Set(rules.map((rule) => rule.trim()))
  const prefix: string[] = []

  const explicitDedicated = resolveExplicitPatterns(appPathPrefixes, new Set())
  const dedicatedPatterns =
    explicitDedicated.length > 0 ? explicitDedicated : [...CURSOR_DEDICATED_PROCESS_PATH_PATTERNS]
  const nodeSelectPatterns = resolveExplicitPatterns(
    nodeSelectPathPrefixes,
    new Set(dedicatedPatterns)
  )
  const fallbackPatterns = resolveExplicitPatterns(
    directFallbackPathPrefixes,
    new Set([...dedicatedPatterns, ...nodeSelectPatterns])
  )
  const hasDedicatedWork = Boolean(dedicatedGroup && dedicatedPatterns.length > 0)
  const hasNodeSelectWork = Boolean(nodeSelectGroup && nodeSelectPatterns.length > 0)
  const hasDirectFallbackWork = fallbackPatterns.length > 0
  if (!hasDedicatedWork && !hasNodeSelectWork && !hasDirectFallbackWork) {
    return
  }

  stripUnscopedCursorDedicatedRules(profile)
  if (hasDedicatedWork && dedicatedGroup) {
    injectPathScopedRules(prefix, existing, dedicatedGroup, dedicatedPatterns)
  }
  if (hasNodeSelectWork && nodeSelectGroup) {
    injectPathScopedRules(prefix, existing, nodeSelectGroup, nodeSelectPatterns)
  }
  if (hasDirectFallbackWork) {
    injectPathScopedRules(prefix, existing, 'DIRECT', fallbackPatterns)
  }

  if (prefix.length > 0) {
    const remainingRules = (profile.rules as string[] | undefined) ?? []
    profile.rules = [...prefix, ...remainingRules] as MihomoConfig['rules']
  }
}
