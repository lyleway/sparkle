// [INPUT] cursorAppBundlePathsCore::CURSOR_DEDICATED_PROCESS_PATH_PATTERNS/CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES/CURSOR_NODE_SELECT_APP_PATH_PREFIXES (POS: Cursor 进程路径常量) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/LEGACY_CURSOR_DEDICATED_GROUP_NAMES/resolveCursorStableSelectorGroup/resolveGeneralProxySelectGroup (POS: Sparkle 分组名常量与判定谓词) ·
//         ruleSyntax::parseRule (POS: 规则文本解析与策略改写)
// [OUTPUT] CURSOR_LAN_DIRECT_RULES · CURSOR_RULE_HOST_MARKERS · isCursorTrafficHost · stripUnscopedCursorDedicatedRules · injectCursorDomainRules
// [POS] Cursor 路由规则注入：私网直连保底 + 进程路径正则规则 → `🎯 Cursor 专用`（命中进程的非局域网连接统一走专用组）；清理未限定路径的 Cursor 规则。规则文本一律经 `ruleSyntax` 读取。

import {
  CURSOR_DEDICATED_GROUP_PROCESS_PATH_PATTERNS,
  CURSOR_DEDICATED_PROCESS_PATH_PATTERNS,
  CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES,
  CURSOR_NODE_SELECT_APP_PATH_PREFIXES
} from './cursorAppBundlePathsCore'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  LEGACY_CURSOR_DEDICATED_GROUP_NAMES,
  resolveCursorStableSelectorGroup,
  resolveGeneralProxySelectGroup
} from './cursorProxyGroup'
import { parseRule } from './ruleSyntax'

/**
 * 进程路径兜底排在订阅 `GEOIP,LAN` 之前，必须先保底私网 / 回环直连，
 * 避免 Cursor 扩展宿主或 MCP 访问本机与局域网服务被拉进代理；`no-resolve` 避免对域名连接触发额外 DNS。
 */
export const CURSOR_LAN_DIRECT_RULES = [
  'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
  'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
  'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
  'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
  'IP-CIDR,169.254.0.0/16,DIRECT,no-resolve'
] as const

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

const CURSOR_DEDICATED_GROUP_NAME_SET = new Set<string>([
  ...CURSOR_DEDICATED_GROUP_NAMES,
  ...LEGACY_CURSOR_DEDICATED_GROUP_NAMES
])

/** 判定「这是 Cursor 的域名」的标记：规则注入识别 Cursor 规则、稳定度台账与实时拨号守卫识别 Cursor 流量共用。 */
export const CURSOR_RULE_HOST_MARKERS = [
  'cursor.sh',
  'cursor.com',
  'cursorapi.com',
  'cursor-cdn.com',
  'gcpp.cursor'
] as const

/** 目标可能是 CNAME 展开后的 `api2.cursor.sh.cdn.cloudflare.net`，所以标记后允许再跟 `.`。 */
const CURSOR_TRAFFIC_HOST_PATTERN = new RegExp(
  `(?:^|\\.)(?:${CURSOR_RULE_HOST_MARKERS.map((marker) => marker.replaceAll('.', '\\.')).join('|')})(?:\\.|$)`
)

/** 实时拨号守卫与离线稳定度台账共用的唯一 Cursor 域名判定谓词。 */
export function isCursorTrafficHost(host: string): boolean {
  return host.length > 0 && CURSOR_TRAFFIC_HOST_PATTERN.test(host.toLowerCase())
}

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
    if (!parsed || !CURSOR_DEDICATED_GROUP_NAME_SET.has(parsed.policy)) {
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
    pushRuleIfMissing(prefix, existing, `${pathMatcher},${mainGroup}`)
  }
}

/**
 * Prepend process-path-scoped Cursor rules (with private LAN DIRECT guards ahead of them):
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
  const groups = (profile['proxy-groups'] as ControllerMixedGroup[] | undefined) ?? []
  const groupNames = new Set(groups.map((group) => group.name))
  const dedicatedGroup = resolveCursorStableSelectorGroup(groups)?.name
  const nodeSelectGroup = resolveGeneralProxySelectGroup(groups)?.name

  const rules = (profile.rules as string[] | undefined) ?? []
  const existing = new Set(rules.map((rule) => rule.trim()))
  const prefix: string[] = []

  const explicitDedicated = resolveExplicitPatterns(appPathPrefixes, new Set())
  const defaultDedicatedSpecs = CURSOR_DEDICATED_GROUP_PROCESS_PATH_PATTERNS.filter((spec) =>
    groupNames.has(spec.group)
  )
  const usePerClientSpecs = explicitDedicated.length === 0 && defaultDedicatedSpecs.length > 0
  const dedicatedPatterns = usePerClientSpecs
    ? defaultDedicatedSpecs.flatMap((spec) => spec.patterns)
    : explicitDedicated.length > 0
      ? explicitDedicated
      : [...CURSOR_DEDICATED_PROCESS_PATH_PATTERNS]
  const nodeSelectPatterns = resolveExplicitPatterns(
    nodeSelectPathPrefixes,
    new Set(dedicatedPatterns)
  )
  const fallbackPatterns = resolveExplicitPatterns(
    directFallbackPathPrefixes,
    new Set([...dedicatedPatterns, ...nodeSelectPatterns])
  )
  const hasDedicatedWork =
    usePerClientSpecs || Boolean(dedicatedGroup && dedicatedPatterns.length > 0)
  const hasNodeSelectWork = Boolean(nodeSelectGroup && nodeSelectPatterns.length > 0)
  const hasDirectFallbackWork = fallbackPatterns.length > 0
  if (!hasDedicatedWork && !hasNodeSelectWork && !hasDirectFallbackWork) {
    return
  }

  stripUnscopedCursorDedicatedRules(profile)
  for (const lanRule of CURSOR_LAN_DIRECT_RULES) {
    pushRuleIfMissing(prefix, existing, lanRule)
  }
  if (usePerClientSpecs) {
    for (const spec of defaultDedicatedSpecs) {
      injectPathScopedRules(prefix, existing, spec.group, spec.patterns)
    }
  } else if (hasDedicatedWork && dedicatedGroup) {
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
