// [INPUT] autoSwitchPolicy::resolveGroupRole (POS: Sparkle 各类分组「谁来切节点」的单一策略表) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_STABLE_POOL_GROUP_NAME/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名的唯一出处) ·
//         cursorStablePoolState::PoolState/poolMemberNames (POS: Cursor 稳定池的持久状态与纯转移) ·
//         profileGroupNormalize::ProxyGroupConfig (POS: 订阅分组规范化) ·
//         sparkleNodeQualityCore::MAX_WALK_CANDIDATES (POS: `自动选择` 节点质量闸门的纯决策层) ·
//         vpsProviderSplitCore::isVpsLeafProxy (POS: VPS 节点与商用节点的拆分)
// [OUTPUT] CURSOR_STABLE_POOL_SIZE · POOL_HEALTH_CHECK · PoolTransport · PoolCandidate · PoolCatalogEntry · PoolLiveness · failureDomainOf · toPoolCandidate · selectPoolCatalog · planPoolAdmissions · resolveStablePoolMembers · injectCursorStablePool · omitStablePoolNodes · poolNodeNameOf · originalNodeNameOf · resolvePoolLiveness
// [POS] Cursor 稳定池的纯逻辑：候选建模与故障域、补位候选规划、把成员以内联节点 + fallback 组注入运行时配置并收窄 Cursor 专用组、从控制器快照读出成员存活。
// 为什么是内联节点：provider 节点在整配置重载时被替换，其上的长连接随之被切断；
// 顶层 `proxies` 里的节点副本不属于任何 provider，整配置重载甚至移除副本都不切断已有的流，成员只在池维护流程明确换人时才变化。
// 为什么是 fallback：它总是取首个存活成员，节点被判死后新连接立即改走后备；
// 不用 url-test：它按延迟波动换节点，每次换节点都是一次新连接的出口变化。
// fallback 本身无迟滞（原节点恢复后立即回切），所以出口另由 cursorStablePoolPin 钉住，只在钉住的节点真挂掉时才换。
// 不碰 IO 与时钟，落盘在 cursorStablePoolStore，探测与编排在 cursorStablePoolMaintainer。

import { resolveGroupRole } from './autoSwitchPolicy'
import {
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_DELAY_TEST_URL,
  CURSOR_STABLE_POOL_GROUP_NAME
} from './cursorProxyGroup'
import { poolMemberNames, type PoolState } from './cursorStablePoolState'
import type { ProxyGroupConfig } from './profileGroupNormalize'
import { MAX_WALK_CANDIDATES } from './sparkleNodeQualityCore'
import { isVpsLeafProxy } from './vpsProviderSplitCore'

type ProxyRecord = Record<string, unknown>

interface FallbackGroupConfig extends ProxyGroupConfig {
  url: string
  interval: number
  timeout: number
  lazy: boolean
}

/** 池容量：一个在位、一个后备、一个给换班或复核期间的替补；再多只会增加探测量与整配置重载的机会。 */
export const CURSOR_STABLE_POOL_SIZE = 3

/** 内联副本的名字前缀：与 provider 节点、分组都不会重名，也让池节点在代理页一眼可辨。 */
const POOL_NODE_PREFIX = '稳定池·'

/**
 * lazy:false 持续探测：默认的 lazy 在没有流量时停止探测，冷启动或长时间空闲后的第一次拨号仍会落在已死的节点上。
 * 周期 10 秒 + 超时 5 秒，假死节点最迟 15 秒被判死、新连接随即避开；拒绝连接的节点内核会立刻重新探测，通常 3 秒内换走。
 */
export const POOL_HEALTH_CHECK = { interval: 10, timeout: 5000, lazy: false } as const

/** 基于 UDP/QUIC 的出站协议：与 TCP 类协议被封锁、限速的条件不同，混用才有交叉冗余。 */
const UDP_PROXY_TYPES: ReadonlySet<string> = new Set(['hysteria', 'hysteria2', 'tuic', 'wireguard'])

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/

export type PoolTransport = 'tcp' | 'udp'

export interface PoolCandidate {
  /** 订阅里的原始节点名。 */
  readonly name: string
  /** 故障域：同域节点倾向于同时出问题（同机房、同服务商），池成员应尽量分属不同故障域。 */
  readonly domain: string
  readonly transport: PoolTransport
}

export interface PoolCatalogEntry {
  readonly candidate: PoolCandidate
  readonly record: ProxyRecord
}

export function poolNodeNameOf(originalName: string): string {
  return `${POOL_NODE_PREFIX}${originalName}`
}

export function originalNodeNameOf(poolNodeName: string): string | undefined {
  return poolNodeName.startsWith(POOL_NODE_PREFIX)
    ? poolNodeName.slice(POOL_NODE_PREFIX.length)
    : undefined
}

/**
 * 服务器地址的故障域：IPv4 取 /24，IPv6 取前三组（/48），域名取最后两段。
 * 域名按最后两段粗分会把 `*.co.uk` 之类归为同域，只会让多样性判定偏保守，不会漏判同域。
 */
export function failureDomainOf(server: string): string {
  const host = server
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  const v4 = IPV4.exec(host)
  if (v4) {
    return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`
  }
  if (host.includes(':')) {
    return `v6:${host.split(':').slice(0, 3).join(':')}`
  }
  return host.split('.').filter(Boolean).slice(-2).join('.')
}

/**
 * 能整条复制进顶层 `proxies` 的节点才可入池：必须有名字、类型与服务器；
 * 经 `dialer-proxy` 链到别的节点的不行（副本里引用的节点未必存在于顶层）。
 */
export function toPoolCandidate(proxy: ProxyRecord): PoolCandidate | undefined {
  const { name, type, server } = proxy
  const dialer = proxy['dialer-proxy']
  if (typeof name !== 'string' || name.length === 0 || name !== name.trim()) {
    return undefined
  }
  if (typeof type !== 'string' || type.trim().length === 0) {
    return undefined
  }
  if (typeof server !== 'string' || server.trim().length === 0) {
    return undefined
  }
  if (typeof dialer === 'string' && dialer.trim().length > 0) {
    return undefined
  }
  return {
    name,
    domain: failureDomainOf(server),
    transport: UDP_PROXY_TYPES.has(type.trim().toLowerCase()) ? 'udp' : 'tcp'
  }
}

/** 订阅叶子里可入池的商用节点（自建 VPS 另有专属通道，不占池位），同名只取第一条。 */
export function selectPoolCatalog(proxies: readonly unknown[]): PoolCatalogEntry[] {
  const seen = new Set<string>()
  const entries: PoolCatalogEntry[] = []
  for (const proxy of proxies) {
    if (typeof proxy !== 'object' || proxy === null || isVpsLeafProxy(proxy)) {
      continue
    }
    const record = proxy as ProxyRecord
    const candidate = toPoolCandidate(record)
    if (!candidate || seen.has(candidate.name)) {
      continue
    }
    seen.add(candidate.name)
    entries.push({ candidate, record })
  }
  return entries
}

export interface AdmissionPlanInput {
  /** 已按地区优先级与延迟排好、剔除了不可用节点的候选。 */
  readonly ranked: readonly PoolCandidate[]
  readonly members: readonly PoolCandidate[]
  /** 冷却中、已沉底或本轮已被否决的节点名。 */
  readonly excluded: ReadonlySet<string>
  /** 默认只收新故障域的节点；放宽后同域节点也可入选，宁可同域凑满也不留空位。 */
  readonly relaxDomain: boolean
}

/**
 * 本轮补位要依次验证的候选（至多 {@link MAX_WALK_CANDIDATES} 个）。
 * 地区优先级与延迟的先后由 `ranked` 决定；传输层只做软偏好：池里还没有的传输层排前，各自保持原序。
 */
export function planPoolAdmissions(input: AdmissionPlanInput): string[] {
  const { ranked, members, excluded, relaxDomain } = input
  const memberNames = new Set(members.map((member) => member.name))
  const usedDomains = new Set(members.map((member) => member.domain))
  const usedTransports = new Set(members.map((member) => member.transport))
  const eligible = ranked.filter(
    (candidate) =>
      !memberNames.has(candidate.name) &&
      !excluded.has(candidate.name) &&
      (relaxDomain || !usedDomains.has(candidate.domain))
  )
  const isNewTransport = (candidate: PoolCandidate): boolean =>
    usedTransports.size > 0 && !usedTransports.has(candidate.transport)
  return [
    ...eligible.filter(isNewTransport),
    ...eligible.filter((candidate) => !isNewTransport(candidate))
  ]
    .slice(0, MAX_WALK_CANDIDATES)
    .map((candidate) => candidate.name)
}

/** 状态里的成员名按序对应到当前订阅的节点记录；订阅里已不存在的成员（改名、下架）自然落空，由维护流程补位。 */
export function resolveStablePoolMembers(
  state: PoolState | undefined,
  profileId: string | undefined,
  proxies: readonly unknown[]
): ProxyRecord[] {
  if (!state || !profileId || state.profileId !== profileId) {
    return []
  }
  const recordByName = new Map(
    selectPoolCatalog(proxies).map((entry) => [entry.candidate.name, entry.record])
  )
  return poolMemberNames(state).flatMap((name) => {
    const record = recordByName.get(name)
    return record ? [record] : []
  })
}

/** 地区自动组与 `自动选择` 会随延迟换节点，留在 Cursor 专用组里等于把换节点的入口重新开给 Cursor。 */
function isVolatileCursorMember(name: string): boolean {
  const role = resolveGroupRole({ name })
  return role === 'regional-auto' || role === 'auto-select'
}

/**
 * 把成员以带前缀的内联副本加进顶层 `proxies`，建 fallback 池组，并把池放到 Cursor 专用组首位、移走其中的易变成员。
 * 没有成员、没有 Cursor 专用组或同名组已存在时不动配置。返回新增的内联节点名（供未知成员清理放行）。
 */
export function injectCursorStablePool(
  profile: MihomoConfig,
  members: readonly ProxyRecord[]
): string[] {
  const groups = profile['proxy-groups'] as ProxyGroupConfig[] | undefined
  const cursorGroup = groups?.find((group) => group.name === CURSOR_DEDICATED_GROUP_NAME)
  if (
    !groups ||
    !cursorGroup ||
    members.length === 0 ||
    groups.some((group) => group.name === CURSOR_STABLE_POOL_GROUP_NAME)
  ) {
    return []
  }

  const nodes = members.map((member) => ({
    ...structuredClone(member),
    name: poolNodeNameOf(String(member.name))
  }))
  const nodeNames = nodes.map((node) => node.name)
  profile.proxies = [
    ...((profile.proxies as ProxyRecord[] | undefined) ?? []),
    ...nodes
  ] as MihomoConfig['proxies']
  const poolGroup: FallbackGroupConfig = {
    name: CURSOR_STABLE_POOL_GROUP_NAME,
    type: 'fallback',
    proxies: nodeNames,
    url: CURSOR_DELAY_TEST_URL,
    ...POOL_HEALTH_CHECK
  }
  groups.push(poolGroup)
  cursorGroup.proxies = [
    CURSOR_STABLE_POOL_GROUP_NAME,
    ...(cursorGroup.proxies ?? []).filter((name) => !isVolatileCursorMember(name))
  ]
  return nodeNames
}

/**
 * 池节点副本带着订阅节点的凭据；运行时配置要离开本机（Gist 同步）时用它去掉副本，池组里引用的名字保留。
 * 不改传入对象；没有副本时原样返回。
 */
export function omitStablePoolNodes(config: MihomoConfig): MihomoConfig {
  const nodes = config.proxies as ProxyRecord[] | undefined
  if (!Array.isArray(nodes)) {
    return config
  }
  const kept = nodes.filter((node) => originalNodeNameOf(String(node.name)) === undefined)
  if (kept.length === nodes.length) {
    return config
  }
  const { proxies: _copies, ...rest } = config
  return kept.length > 0 ? { ...rest, proxies: kept as MihomoConfig['proxies'] } : rest
}

/** 控制器 `/proxies` 里与池有关的字段子集。 */
interface ControllerProxyView {
  alive?: boolean
  now?: string
  all?: string[]
}

export interface PoolLiveness {
  /** 当前承载新连接的成员（订阅里的原始名）；池里没有存活成员时为 undefined。 */
  readonly active: string | undefined
  /** 内核已知的成员（原始名）→ 是否判活；配置尚未载入的成员不在其中。 */
  readonly observed: ReadonlyMap<string, boolean>
}

/** 从控制器的代理快照读出池的运行状态；池组不在快照里（配置尚未载入）返回 undefined。 */
export function resolvePoolLiveness(
  proxies: Readonly<Record<string, ControllerProxyView | undefined>>
): PoolLiveness | undefined {
  const group = proxies[CURSOR_STABLE_POOL_GROUP_NAME]
  if (!group?.all) {
    return undefined
  }
  const observed = new Map<string, boolean>()
  for (const poolName of group.all) {
    const original = originalNodeNameOf(poolName)
    const alive = proxies[poolName]?.alive
    if (original !== undefined && typeof alive === 'boolean') {
      observed.set(original, alive)
    }
  }
  return { active: group.now ? originalNodeNameOf(group.now) : undefined, observed }
}
