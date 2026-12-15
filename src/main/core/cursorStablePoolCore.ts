// [INPUT] autoSwitchPolicy::resolveGroupRole (POS: Sparkle 各类分组「谁来切节点」的单一策略表) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名的唯一出处) ·
//         cursorStablePoolDnsCore::normalizeServerHost (POS: 服务器主机名规范化) ·
//         cursorStablePoolState::PoolState/poolMemberNames (POS: Cursor 稳定池的持久状态与纯转移) ·
//         cursorStablePoolWalkCore (POS: 稳定池准入遍历纯逻辑) ·
//         profileGroupNormalize::ProxyGroupConfig (POS: 订阅分组规范化) ·
//         regionPriority::isBlockedRegionNodeName (POS: 地区优先级与地区匹配)
// [OUTPUT] CURSOR_STABLE_POOL_SIZE · CURSOR_POOL_TARGET_TCP_SEATS · CURSOR_POOL_MAX_CANDIDATES · CURSOR_POOL_ADMISSION_PROBES · CURSOR_POOL_MAX_ADMISSION_DELAY_MS · CURSOR_POOL_MIN_THROUGHPUT_KBPS · CURSOR_POOL_MAX_UNMEASURED_FAILURES · POOL_HEALTH_CHECK · PoolTransport · PoolCandidate · PoolCatalogEntry · PoolLiveness · AdmissionPlanInput · CursorProbeOutcome · CursorThroughputOutcome · DeferredSlowCandidate · PoolWalkOptions · PoolWalkOutcome · failureDomainOf · isUdpTransportProxy · candidateDomainsOf · applyResolvedDomains · isCursorBlockedNodeName · toPoolCandidate · selectPoolCatalog · planPoolAdmissions · walkCursorPoolCandidates · resolveStablePoolMembers · injectCursorStablePool · omitStablePoolNodes · poolNodeNameOf · originalNodeNameOf · resolvePoolLiveness
// [POS] Cursor 稳定池的纯逻辑：候选建模（含真实 IP 故障域去重与 TCP/UDP 传输分类，排除 Cursor 封禁地区、不做地区偏置）、
//       补位候选规划（稳定度→延迟序 + 真实 IP 故障域去重 + 准入门槛内优先保留前 2 席纯 TCP、不足时无缝放宽到全协议）、
//       把成员以内联节点副本原地注入单一 `🎯 Cursor 专用` fallback 组（不建第二个池组、不放 DIRECT）、从控制器快照读出成员存活。
// 为什么是内联节点：provider 节点在整配置重载时被替换，其上的长连接随之被切断；
// 顶层 `proxies` 里的节点副本不属于任何 provider，整配置重载甚至移除副本都不切断已有的流，成员只在池维护流程明确换人时才变化。
// 为什么是 fallback：它总是取首个存活成员，节点被判死后新连接立即改走后备；
// fallback 本身无迟滞（原节点恢复后立即回切），所以出口另由 cursorStablePoolPin 钉住，只在钉住的节点真挂掉时才换。
// 不碰 IO 与时钟，落盘在 cursorStablePoolStore，探测与编排在 cursorStablePoolMaintainer。

import { resolveGroupRole } from './autoSwitchPolicy'
import { CURSOR_DEDICATED_GROUP_NAME, CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { normalizeServerHost } from './cursorStablePoolDnsCore'
import { poolMemberNames, type PoolState } from './cursorStablePoolState'
import type { ProxyGroupConfig } from './profileGroupNormalize'
import { isBlockedRegionNodeName } from './regionPriority'

export {
  CURSOR_POOL_ADMISSION_PROBES,
  CURSOR_POOL_MAX_ADMISSION_DELAY_MS,
  CURSOR_POOL_MAX_UNMEASURED_FAILURES,
  CURSOR_POOL_MIN_THROUGHPUT_KBPS,
  walkCursorPoolCandidates,
  type CursorProbeOutcome,
  type CursorThroughputOutcome,
  type DeferredSlowCandidate,
  type PoolWalkOptions,
  type PoolWalkOutcome
} from './cursorStablePoolWalkCore'

type ProxyRecord = Record<string, unknown>

interface FallbackGroupConfig extends ProxyGroupConfig {
  url: string
  interval: number
  timeout: number
  lazy: boolean
}

/** 池容量：一个在位、一个后备、一个给换班或复核期间的替补；再多只会增加探测量与整配置重载的机会。 */
export const CURSOR_STABLE_POOL_SIZE = 3

/**
 * 在不放宽延迟/吞吐准入门槛的前提下，池内优先保留的纯 TCP 席位数（共 3 席中的前 2 席）：
 * 避免全池被 UDP/QUIC（hysteria2/tuic）占满暴露在运营商 UDP 限速与静默断流下，同时与 `自动选择` 自然分流；
 * 当合格纯 TCP 节点不足时无缝放宽至全协议，绝不硬封禁任何协议或留空位。
 */
export const CURSOR_POOL_TARGET_TCP_SEATS = 2

/** 单次补位最多顺次验证的候选数：足够覆盖优先档位，又避免坏网时漫无止境地扫描全量订阅。 */
export const CURSOR_POOL_MAX_CANDIDATES = 8

/** 内联副本的名字前缀：与 provider 节点、分组都不会重名，也让池节点在代理页一眼可辨。 */
const POOL_NODE_PREFIX = '稳定池·'

/**
 * lazy:false 持续探测：默认的 lazy 在没有流量时停止探测，冷启动或长时间空闲后的第一次拨号仍会落在已死的节点上。
 * 按周期 15 秒 + 超时 5 秒推算，假死节点最坏约 20 秒被判死（低于 Cursor 30 秒静默超时；原 10 秒间隔沙箱实测 16 秒内换走）。
 */
export const POOL_HEALTH_CHECK = { interval: 15, timeout: 5000, lazy: false } as const

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/
const UDP_PROXY_TYPES = new Set(['hysteria', 'hysteria2', 'tuic', 'wireguard'])

export type PoolTransport = 'tcp' | 'udp'

export interface PoolCandidate {
  /** 订阅里的原始节点名。 */
  readonly name: string
  /** 故障域（静态基准）：IPv4 `/24`、IPv6 `/48` 或规范化域名。 */
  readonly domain: string
  /** 传输层分类：纯 TCP 优先保留前 2 席，UDP/QUIC 不封禁但让位于合格纯 TCP。 */
  readonly transport?: PoolTransport
  /** 经真实 DNS（绕过 TUN fake-ip）解析后的公网 IP 故障域列表；缺失时回退 {@link domain}。 */
  readonly resolvedDomains?: readonly string[]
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
 * 服务器地址的故障域：IPv4 取 /24，IPv6 取前三组（/48），域名保留完整规范化主机名。
 * 当域名经真实 DNS 解析出公网 IP 后，由 {@link applyResolvedDomains} 叠加真实 IP `/24` 或 `/48` 故障域去重，
 * 避免不同子域名指向同一台入口服务器重复占席。
 */
export function failureDomainOf(server: string): string {
  const host = normalizeServerHost(server)
  const v4 = IPV4.exec(host)
  if (v4) {
    return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`
  }
  if (host.includes(':')) {
    return `v6:${host.split(':').slice(0, 3).join(':')}`
  }
  return host
}

/** 判定节点底层传输是否为 UDP/QUIC（hysteria/hysteria2/tuic/wireguard 或 network=quic）。 */
export function isUdpTransportProxy(proxy: ProxyRecord): boolean {
  const type = typeof proxy.type === 'string' ? proxy.type.trim().toLowerCase() : ''
  if (UDP_PROXY_TYPES.has(type)) {
    return true
  }
  const network = typeof proxy.network === 'string' ? proxy.network.trim().toLowerCase() : ''
  return network === 'quic'
}

/** 候选生效的故障域集合：优先使用真实公网 IP 解析域，无解析结果时回退静态 {@link PoolCandidate.domain}。 */
export function candidateDomainsOf(candidate: PoolCandidate): readonly string[] {
  return candidate.resolvedDomains && candidate.resolvedDomains.length > 0
    ? candidate.resolvedDomains
    : [candidate.domain]
}

/** 将按规范化主机名索引的真实 IP 故障域映射回候选，未解析到的节点原样保留静态域。 */
export function applyResolvedDomains(
  candidate: PoolCandidate,
  server: string | undefined,
  resolvedByHost: ReadonlyMap<string, readonly string[]>
): PoolCandidate {
  if (!server || resolvedByHost.size === 0) {
    return candidate
  }
  const domains = resolvedByHost.get(normalizeServerHost(server))
  if (!domains || domains.length === 0) {
    return candidate
  }
  return { ...candidate, resolvedDomains: domains }
}

/** AI 模型服务商明令封禁的合规黑名单（香港、俄罗斯）：不是按地区选优，其余所有地区一律平等按稳定度与带宽竞争。 */
export function isCursorBlockedNodeName(name: string): boolean {
  return isBlockedRegionNodeName(name) || /俄罗斯|\brussia\b/i.test(name)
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
    transport: isUdpTransportProxy(proxy) ? 'udp' : 'tcp'
  }
}

/**
 * 订阅叶子里可入池的节点，同名只取第一条。
 * 仅排除 Cursor/模型服务商封禁地区（香港、俄罗斯）；全协议纳入目录，由准入规划在不降门槛的前提下优先纯 TCP 席位。
 */
export function selectPoolCatalog(proxies: readonly unknown[]): PoolCatalogEntry[] {
  const seen = new Set<string>()
  const catalog: PoolCatalogEntry[] = []
  for (const proxy of proxies) {
    if (typeof proxy !== 'object' || proxy === null) {
      continue
    }
    const record = proxy as ProxyRecord
    const candidate = toPoolCandidate(record)
    if (!candidate || seen.has(candidate.name) || isCursorBlockedNodeName(candidate.name)) {
      continue
    }
    seen.add(candidate.name)
    catalog.push({ candidate, record })
  }
  return catalog
}

export interface AdmissionPlanInput {
  /** 已严格按稳定度证据与延迟排好、剔除了不可用节点的候选（不含任何地区偏置）。 */
  readonly ranked: readonly PoolCandidate[]
  readonly members: readonly PoolCandidate[]
  /** 冷却中或本轮已被否决的节点名。 */
  readonly excluded: ReadonlySet<string>
  /** 默认只收新故障域的节点；放宽后同域节点也可入选，宁可同域凑满也不留空位。 */
  readonly relaxDomain: boolean
  /** 为 true 时仅筛选纯 TCP 候选（在截断前过滤，避免低延迟 UDP 节点挤出前 8 位）。 */
  readonly preferTcpOnly?: boolean
}

/**
 * 本轮补位要依次验证的候选（至多 {@link CURSOR_POOL_MAX_CANDIDATES} 个）。
 * 严格保持传入的稳定度→延迟顺序，按真实 IP/静态故障域集合去重，并支持在截断前优先筛选纯 TCP。
 */
export function planPoolAdmissions(input: AdmissionPlanInput): string[] {
  const { ranked, members, excluded, relaxDomain, preferTcpOnly = false } = input
  const memberNames = new Set(members.map((member) => member.name))
  const usedDomains = new Set<string>()
  for (const member of members) {
    for (const domain of candidateDomainsOf(member)) {
      usedDomains.add(domain)
    }
  }
  return ranked
    .filter(
      (candidate) =>
        !memberNames.has(candidate.name) &&
        !excluded.has(candidate.name) &&
        (!preferTcpOnly || candidate.transport !== 'udp') &&
        (relaxDomain || !candidateDomainsOf(candidate).some((domain) => usedDomains.has(domain)))
    )
    .slice(0, CURSOR_POOL_MAX_CANDIDATES)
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
  const recordByName = new Map<string, ProxyRecord>()
  for (const proxy of proxies) {
    if (typeof proxy !== 'object' || proxy === null) {
      continue
    }
    const record = proxy as ProxyRecord
    const candidate = toPoolCandidate(record)
    if (candidate && !recordByName.has(candidate.name)) {
      recordByName.set(candidate.name, record)
    }
  }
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
 * 把成员以带前缀的内联副本加进顶层 `proxies`，并将 `🎯 Cursor 专用` 原地升级为 `fallback` 池组
 * （移走易变自动组与 `DIRECT`——绝不让 `fallback` 在代理短暂全挂时跌落直连泄露国内 IP）。
 * 没有成员、没有 Cursor 专用组或该组已注入池副本时不动配置。返回新增的内联节点名（供未知成员清理放行）。
 */
export function injectCursorStablePool(
  profile: MihomoConfig,
  members: readonly ProxyRecord[]
): string[] {
  const groups = profile['proxy-groups'] as ProxyGroupConfig[] | undefined
  const cursorIndex = groups?.findIndex((group) => group.name === CURSOR_DEDICATED_GROUP_NAME) ?? -1
  if (!groups || cursorIndex === -1 || members.length === 0) {
    return []
  }
  const cursorGroup = groups[cursorIndex]
  if ((cursorGroup.proxies ?? []).some((name) => originalNodeNameOf(name) !== undefined)) {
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
  const retainedLeaves = (cursorGroup.proxies ?? []).filter(
    (name) => name !== 'DIRECT' && !isVolatileCursorMember(name)
  )
  const mergedGroup: FallbackGroupConfig = {
    name: CURSOR_DEDICATED_GROUP_NAME,
    type: 'fallback',
    proxies: [...nodeNames, ...retainedLeaves],
    url: CURSOR_DELAY_TEST_URL,
    ...POOL_HEALTH_CHECK
  }
  groups[cursorIndex] = mergedGroup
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
  all?: string[]
}

export interface PoolLiveness {
  /** 内核已知的成员（原始名）→ 是否判活；配置尚未载入的成员不在其中。 */
  readonly observed: ReadonlyMap<string, boolean>
}

/** 从控制器的代理快照读出池成员的存活状态；`🎯 Cursor 专用` 尚未载入任何池副本时返回 undefined。 */
export function resolvePoolLiveness(
  proxies: Readonly<Record<string, ControllerProxyView | undefined>>
): PoolLiveness | undefined {
  const group = proxies[CURSOR_DEDICATED_GROUP_NAME]
  if (!group?.all || !group.all.some((name) => originalNodeNameOf(name) !== undefined)) {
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
  return { observed }
}
