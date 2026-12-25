// [INPUT] cursorProxyGroup::AUTO_SELECT_GROUP_NAME/STRIPE_DEDICATED_GROUP_NAME/isHongKongFilterGroupName/isSparkleRegionalAutoSelectGroup (POS: Sparkle 分组名常量与判定谓词)
// [OUTPUT] buildStripeDedicatedGroupMembers · ensureStripeDedicatedGroup · refreshStripeDedicatedGroupMembers
// [POS] `stripe 专用` 出口组：select，成员为 `自动选择` 与所有 Sparkle 地区组（含 Sparkle-香港）。
//       先建组占位让同轮规则目标修复识别它，等自动选路与地区组生成后再补齐成员；`自动选择` 排首位作为默认出口，地区组沿用配置顺序。

import {
  AUTO_SELECT_GROUP_NAME,
  STRIPE_DEDICATED_GROUP_NAME,
  isHongKongFilterGroupName,
  isSparkleRegionalAutoSelectGroup
} from './cursorProxyGroup'

interface ProxyGroupConfig {
  name: string
  type?: string
  proxies?: string[]
}

const DIRECT_FALLBACK = 'DIRECT' as const

export function buildStripeDedicatedGroupMembers(groups: readonly { name: string }[]): string[] {
  const regionalMembers = groups
    .map(({ name }) => name)
    .filter((name) => isSparkleRegionalAutoSelectGroup(name) || isHongKongFilterGroupName(name))
  const members = groups.some(({ name }) => name === AUTO_SELECT_GROUP_NAME)
    ? [AUTO_SELECT_GROUP_NAME, ...regionalMembers]
    : regionalMembers
  return [...new Set(members)]
}

export function ensureStripeDedicatedGroup(profile: MihomoConfig): void {
  const groups = (profile['proxy-groups'] as ProxyGroupConfig[] | undefined) ?? []
  const members = buildStripeDedicatedGroupMembers(groups)
  const group: ProxyGroupConfig = {
    name: STRIPE_DEDICATED_GROUP_NAME,
    type: 'select',
    proxies: members.length > 0 ? members : [DIRECT_FALLBACK]
  }
  const rest = groups.filter((candidate) => candidate.name !== STRIPE_DEDICATED_GROUP_NAME)
  const nextGroups: ProxyGroupConfig[] = [group, ...rest]
  profile['proxy-groups'] = nextGroups as MihomoConfig['proxy-groups']
}

export function refreshStripeDedicatedGroupMembers(profile: MihomoConfig): void {
  const groups = (profile['proxy-groups'] as ProxyGroupConfig[] | undefined) ?? []
  const group = groups.find((candidate) => candidate.name === STRIPE_DEDICATED_GROUP_NAME)
  if (!group) {
    return
  }
  const members = buildStripeDedicatedGroupMembers(groups)
  group.type = 'select'
  group.proxies = members.length > 0 ? members : [DIRECT_FALLBACK]
}
