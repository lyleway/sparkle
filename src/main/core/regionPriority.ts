// [INPUT] 无本地依赖
// [OUTPUT] DEFAULT_REGION_PRIORITY · AI_DEDICATED_PREFERRED_REGION · normalizeRegionPriority · resolveEffectiveRegionPriority · resolveAiDedicatedRegionPriority · nodeMatchesRegion · buildRegionProviderFilter · buildAutoSelectCountryFilter · isBlockedRegionNodeName
// [POS] 地区优先级与节点地区匹配的唯一出处：默认地区序、agy / gemini 专用组的首选地区、节点名按标题与旗帜归属地区、`自动选择` 的国家白名单与香港屏蔽、地区 provider 的内核过滤正则。

export const DEFAULT_REGION_PRIORITY = ['台湾', '日本', '韩国', '新加坡', '美国'] as const

/**
 * agy / gemini 专用组的首选出口地区，排在全局地区序之前。
 * 它只决定排序；成员资格仍由各组自己的真实探测把关，日本没有合格节点时自然落到后面的地区。
 */
export const AI_DEDICATED_PREFERRED_REGION = '日本'

/** `自动选择` 的额外国家白名单（五个优先地区之外）；香港不含任何关键词 → 天然排除。 */
const EXTRA_COUNTRY_PATTERNS: readonly string[] = [
  '印度',
  '印度尼西亚',
  '印尼',
  '英国',
  '德国',
  '法国',
  '意大利',
  '西班牙',
  '荷兰',
  '比利时',
  '瑞士',
  '瑞典',
  '挪威',
  '芬兰',
  '丹麦',
  '冰岛',
  '爱尔兰',
  '葡萄牙',
  '希腊',
  '奥地利',
  '捷克',
  '波兰',
  '匈牙利',
  '罗马尼亚',
  '保加利亚',
  '乌克兰',
  '俄罗斯',
  '土耳其',
  '加拿大',
  '墨西哥',
  '巴西',
  '阿根廷',
  '智利',
  '秘鲁',
  '哥伦比亚',
  '澳大利亚',
  '新西兰',
  '菲律宾',
  '泰国',
  '越南',
  '马来西亚',
  '柬埔寨',
  '缅甸',
  '老挝',
  '孟加拉',
  '斯里兰卡',
  '巴基斯坦',
  '尼泊尔',
  '蒙古',
  '哈萨克斯坦',
  '以色列',
  '阿联酋',
  '沙特',
  '卡塔尔',
  '埃及',
  '南非'
] as const

/** `自动选择` 的 provider filter：只命中国家/地区节点（香港与信息占位节点不命中）。 */
export function buildAutoSelectCountryFilter(): string {
  return [...Object.values(REGION_PROVIDER_FILTERS), ...EXTRA_COUNTRY_PATTERNS].join('|')
}

/** 节点名命中屏蔽地区（香港等）= 不得进入 自动选择。 */
export function isBlockedRegionNodeName(nodeName: string): boolean {
  const lowered = nodeName.toLowerCase()
  return BLOCKED_REGION_KEYWORDS.some((keyword) => lowered.includes(keyword))
}

export const BLOCKED_REGION_KEYWORDS = ['香港', 'hongkong', 'hong kong'] as const

const REGION_PROVIDER_FILTERS: Readonly<Record<string, string>> = {
  新加坡: '新加坡|(?i)\\bSG\\b|singapore',
  日本: '日本|(?i)\\bJP\\b|japan',
  台湾: '台湾|(?i)\\bTW\\b|taiwan',
  韩国: '韩国|(?i)\\bKR\\b|korea',
  美国: '美国|(?i)\\bUS\\b|(?i)\\bUSA\\b|united\\s*states'
}

const REGION_KEYWORD_ALIASES: Readonly<Record<string, readonly string[]>> = {
  新加坡: ['新加坡', 'sg', 'singapore', '🇸🇬'],
  日本: ['日本', 'jp', 'japan', '🇯🇵'],
  台湾: ['台湾', 'tw', 'taiwan', '🇹🇼'],
  韩国: ['韩国', 'kr', 'korea', '🇰🇷'],
  美国: ['美国', 'us', 'usa', 'united states', '🇺🇸']
}

const LATIN_REGION_CODES: Readonly<Record<string, keyof typeof REGION_KEYWORD_ALIASES>> = {
  sg: '新加坡',
  singapore: '新加坡',
  jp: '日本',
  japan: '日本',
  tw: '台湾',
  taiwan: '台湾',
  kr: '韩国',
  korea: '韩国',
  us: '美国',
  usa: '美国',
  'united states': '美国'
}

const SHORT_ASCII_REGION_CODES = new Set(['sg', 'jp', 'tw', 'kr', 'us', 'usa'])

/** Headline Chinese region markers; null = known non-default region (exclude from auto groups). */
const EXPLICIT_HEADLINE_REGIONS: Readonly<
  Record<string, keyof typeof REGION_KEYWORD_ALIASES | null>
> = {
  马来西亚: null,
  香港: null,
  新加坡: '新加坡',
  日本: '日本',
  台湾: '台湾',
  韩国: '韩国',
  美国: '美国'
}

function extractNodeHeadline(nodeName: string): string {
  const pipeIndex = nodeName.indexOf('|')
  return (pipeIndex >= 0 ? nodeName.slice(0, pipeIndex) : nodeName).trim()
}

function resolveExplicitHeadlineRegion(
  headline: string
): keyof typeof REGION_KEYWORD_ALIASES | null | undefined {
  let resolved: keyof typeof REGION_KEYWORD_ALIASES | null | undefined = undefined
  for (const [marker, canonical] of Object.entries(EXPLICIT_HEADLINE_REGIONS)) {
    if (!headline.includes(marker)) {
      continue
    }
    if (resolved !== undefined) {
      continue
    }
    resolved = canonical
  }
  return resolved
}

function resolveCanonicalRegionKey(region: string): string | undefined {
  const trimmed = region.trim()
  if (REGION_KEYWORD_ALIASES[trimmed]) {
    return trimmed
  }
  return LATIN_REGION_CODES[trimmed.toLowerCase()]
}

function keywordMatchesNode(nodeName: string, keyword: string): boolean {
  const lowerKeyword = keyword.toLowerCase()
  const lowerNode = nodeName.toLowerCase()

  if (SHORT_ASCII_REGION_CODES.has(lowerKeyword)) {
    const escaped = lowerKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, 'i').test(lowerNode)
  }

  return lowerNode.includes(lowerKeyword)
}

export function normalizeRegionPriority(priorityList: string[]): string[] {
  const filtered = priorityList.filter(
    (priority) =>
      !BLOCKED_REGION_KEYWORDS.some((blocked) =>
        priority.toLowerCase().includes(blocked.toLowerCase())
      )
  )
  return filtered.length > 0 ? filtered : [...DEFAULT_REGION_PRIORITY]
}

/** Preserve user order; append any default regions missing from persisted config. */
export function resolveEffectiveRegionPriority(priorityList: string[]): string[] {
  const normalized = normalizeRegionPriority(priorityList)
  const merged = [...normalized]
  for (const region of DEFAULT_REGION_PRIORITY) {
    if (!merged.includes(region)) {
      merged.push(region)
    }
  }
  return merged
}

/** 把 `preferred` 提到最前，其余保持原有相对顺序；以别名写出的同地区条目（JP / Japan）一并去重。 */
function preferRegion(regionPriority: readonly string[], preferred: string): string[] {
  const keyOf = (region: string): string => resolveCanonicalRegionKey(region) ?? region
  const preferredKey = keyOf(preferred)
  return [preferred, ...regionPriority.filter((region) => keyOf(region) !== preferredKey)]
}

/** agy / gemini 专用组的地区优先级：全局优先级（含用户自定义）之上，把首选地区提到最前。 */
export function resolveAiDedicatedRegionPriority(priorityList: string[]): string[] {
  return preferRegion(resolveEffectiveRegionPriority(priorityList), AI_DEDICATED_PREFERRED_REGION)
}

export function extractRegionKeywords(region: string): string[] {
  const canonical = resolveCanonicalRegionKey(region)
  if (canonical) {
    return [...REGION_KEYWORD_ALIASES[canonical]]
  }

  const keywords = new Set<string>()
  for (const segment of region.match(/[\u4e00-\u9fff]+/g) ?? []) {
    keywords.add(segment.toLowerCase())
  }

  const lower = region.toLowerCase()
  for (const keyword of [
    'singapore',
    'taiwan',
    'japan',
    'korea',
    'united states',
    'usa',
    'sg',
    'tw',
    'jp',
    'kr',
    'us'
  ]) {
    if (lower.includes(keyword)) {
      keywords.add(keyword)
    }
  }

  return [...keywords]
}

export function nodeMatchesRegion(nodeName: string, region: string): boolean {
  const headline = extractNodeHeadline(nodeName)
  const explicitRegion = resolveExplicitHeadlineRegion(headline)

  if (explicitRegion !== undefined) {
    // null（香港、马来西亚等已知的非默认地区）不会等于任何目标地区
    return explicitRegion === (resolveCanonicalRegionKey(region) ?? region)
  }

  const keywords = extractRegionKeywords(region)

  if (keywords.length === 0) {
    const normalizedHeadline = headline.toLowerCase()
    const normalizedRegion = region.toLowerCase()
    return (
      normalizedHeadline.includes(normalizedRegion) || normalizedRegion.includes(normalizedHeadline)
    )
  }

  return keywords.some((keyword) => keywordMatchesNode(headline, keyword))
}

export function buildRegionProviderFilter(region: string): string | undefined {
  const canonical = resolveCanonicalRegionKey(region)
  if (canonical && REGION_PROVIDER_FILTERS[canonical]) {
    return REGION_PROVIDER_FILTERS[canonical]
  }

  const keywords = extractRegionKeywords(region)
  if (keywords.length === 0) {
    return undefined
  }

  return keywords
    .filter((keyword) => !/[\u{1F1E6}-\u{1F1FF}]/u.test(keyword))
    .map((keyword) => keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
}
