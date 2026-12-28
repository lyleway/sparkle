// [INPUT] autoSwitchPolicy::resolveGroupRole (POS: Sparkle 各类分组「谁来切节点」的单一策略表) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名的唯一出处) ·
//         cursorStablePoolDnsCore::normalizeServerHost (POS: 服务器主机名规范化) ·
//         cursorStablePoolState::PoolState/poolMemberNames (POS: Cursor 稳定池的持久状态与纯转移) ·
//         cursorStablePoolWalkCore (POS: 稳定池准入遍历纯逻辑) ·
//         profileGroupNormalize::ProxyGroupConfig (POS: 订阅分组规范化) ·
//         proxyProbeHistoryCore::resolveProbeRecord/ProbeSource (POS: 节点探测样本唯一取数口径) ·
//         proxyTransportCore::ProxyTransport/resolveProxyTransport (POS: 节点底层传输协议 TCP/UDP 单一真源判定) ·
//         regionPriority::isBlockedRegionNodeName (POS: 地区优先级与地区匹配)
// [OUTPUT] CURSOR_STABLE_POOL_SIZE · MAX_UDP_POOL_SEATS · CURSOR_POOL_MAX_CANDIDATES · CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT · CURSOR_POOL_ADMISSION_PROBES · CURSOR_POOL_MAX_ADMISSION_DELAY_MS · CURSOR_POOL_MIN_THROUGHPUT_KBPS · CURSOR_POOL_MAX_UNMEASURED_FAILURES · POOL_HEALTH_CHECK · PoolCandidate · PoolCatalogEntry · PoolLiveness · AdmissionPlanInput · CursorProbeOutcome · CursorThroughputOutcome · DeferredSlowCandidate · PoolWalkOptions · PoolWalkOutcome · failureDomainOf · candidateDomainsOf · applyResolvedDomains · isCursorBlockedNodeName · isDynamicIpNodeName · toPoolCandidate · selectPoolCatalog · countUdpPoolMembers · hasRemainingNonUdpCandidates · planPoolAdmissions · walkCursorPoolCandidates · resolveStablePoolMembers · buildGroupFallbackOrder · injectCursorStablePool · omitStablePoolNodes · poolNodeNameOf · originalNodeNameOf · resolvePoolLiveness
// [POS] Cursor 稳定池的纯逻辑：候选建模（真实 IP 故障域去重 + 传输协议族 UDP/QUIC 软上限，排除封禁地区与动态 IP 节点，其余凭实战稳定度与延迟公平竞争）、
//       补位候选规划（6 席 = 3 主用 + 3 专属热备，正交拆开真实 IP 去重 `relaxDomain` 与 UDP/QUIC 上限 `relaxUdp` 两个开关，默认严守 `MAX_UDP_POOL_SEATS` = 1 保底 ≥ 5 席独立 TCP，防同一家裸 HY2 占满主位）、
//       把成员以内联节点副本原地注入 `🎯 Cursor 主 / Latest / 3 专用` `select` 组（不建第二个池组、不放 DIRECT）、从控制器快照读出成员载入与存活状态。
//       不碰 IO 与时钟，落盘在 cursorStablePoolStore，探测与编排在 cursorStablePoolMaintainer。

import { resolveGroupRole } from './autoSwitchPolicy'
import { CURSOR_DEDICATED_GROUP_NAMES, CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { normalizeServerHost } from './cursorStablePoolDnsCore'
import { poolMemberNames, type PoolState } from './cursorStablePoolState'
import type { ProxyGroupConfig } from './profileGroupNormalize'
import { resolveProbeRecord, type ProbeSource } from './proxyProbeHistoryCore'
import { resolveProxyTransport, type ProxyTransport } from './proxyTransportCore'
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

/** 池容量：3 个 Cursor 专用组各占 1 个主用席位 + 3 个 1:1 专属热备席位（Top 6），三组热备顺位完全错位不抢席。 */
export const CURSOR_STABLE_POOL_SIZE = 6

/**
 * UDP/QUIC 传输协议族（hysteria/hysteria2/tuic/wireguard 等）在池内的软上限：
 * 运营商出国 UDP 限流/黑洞或单家 HY2 静默断流会令 UDP 节点引发成批 PING timed out，限制 UDP 至多占 1 席可保底 ≥ 5 席独立 TCP，
 * 确保 3 个 Cursor 实例中至少 2 个常驻健康 TCP，且避免同一组 HY2 双双占满 Top 2 主位；订阅缺健康 TCP 时软回退不留空席。
 */
export const MAX_UDP_POOL_SEATS = 1

/** 单次 walk 最多顺次验证的候选数：足够覆盖优先档位，又避免坏网时漫无止境地扫描全量订阅。 */
export const CURSOR_POOL_MAX_CANDIDATES = 8

/** 单席补位阶段非 UDP 候选的总探测预算（最多两批共 16 个）：防前 8 个 TCP 失效/低速就提前放弃后续健康 TCP，同时在断网时封顶探测耗时。 */
export const CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT = CURSOR_POOL_MAX_CANDIDATES * 2

/** 内联副本的名字前缀：与 provider 节点、分组都不会重名，也让池节点在代理页一眼可辨。 */
const POOL_NODE_PREFIX = '稳定池·'

/**
 * 单控制面在位探活与单点直测参数：每 60 秒仅对当前 3 个在位节点做单点保活（失败隔 3 秒补测 1 次，连续 2 次均挂才切换），
 * 配合 15 秒实时拨号突发守卫实现秒级故障止损，同时彻底消除内核侧并发探针轰炸与单次超时误切。
 */
export const POOL_HEALTH_CHECK = { interval: 60, timeout: 5000, lazy: false } as const

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/

export interface PoolCandidate {
  /** 订阅里的原始节点名。 */
  readonly name: string
  /** 故障域（静态基准）：IPv4 `/24`、IPv6 `/48` 或规范化域名。 */
  readonly domain: string
  /** 经真实 DNS（绕过 TUN fake-ip）解析后的公网 IP 故障域列表；缺失时回退 {@link domain}。 */
  readonly resolvedDomains?: readonly string[]
  /** 底层传输协议族（用于限制 UDP/QUIC 共享故障域席位上限）。 */
  readonly transport?: ProxyTransport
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

/** AI 模型服务商明令封禁的合规黑名单（香港、俄罗斯）：不是按地区选优，其余所有地区一律平等按稳定度与延迟竞争。 */
export function isCursorBlockedNodeName(name: string): boolean {
  return isBlockedRegionNodeName(name) || /俄罗斯|\brussia\b/i.test(name)
}

/** 显式标注「动态 IP」的节点会周期性重拨换 IP 或重启端口，必然切断在途 Cursor HTTP/2 长流，不纳入稳定池。 */
export function isDynamicIpNodeName(name: string): boolean {
  return /动态\s*ip|\bdynamic\s*ip\b/i.test(name)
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
  const transport = resolveProxyTransport(type, proxy)
  return {
    name,
    domain: failureDomainOf(server),
    ...(transport ? { transport } : {})
  }
}

/**
 * 订阅叶子里可入池的节点，同名只取第一条。
 * 排除 AI 服务商封禁地区（香港、俄罗斯）与显式动态 IP 节点；全协议（TCP / hysteria2 等）完全平等按实战稳定度与延迟竞争。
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
    if (
      !candidate ||
      seen.has(candidate.name) ||
      isCursorBlockedNodeName(candidate.name) ||
      isDynamicIpNodeName(candidate.name)
    ) {
      continue
    }
    seen.add(candidate.name)
    catalog.push({ candidate, record })
  }
  return catalog
}

export interface AdmissionPlanInput {
  /** 已严格按稳定度证据与延迟排好、剔除了不可用节点的候选。 */
  readonly ranked: readonly PoolCandidate[]
  readonly members: readonly PoolCandidate[]
  /** 冷却中或本轮已被否决的节点名。 */
  readonly excluded: ReadonlySet<string>
  /** 是否放宽真实 IP 故障域去重（不影响 UDP/QUIC 席位上限）。 */
  readonly relaxDomain: boolean
  /** 是否放宽 UDP/QUIC 席位软上限 {@link MAX_UDP_POOL_SEATS}（默认 false，仅在全订阅无可用非 UDP 候选时放宽）。 */
  readonly relaxUdp?: boolean
  /** 本批次最大候选数（默认 {@link CURSOR_POOL_MAX_CANDIDATES}）。 */
  readonly limit?: number
}

/** 统计池成员中底层传输为 UDP/QUIC 的席位数（单一真源）。 */
export function countUdpPoolMembers(members: readonly PoolCandidate[]): number {
  let count = 0
  for (const member of members) {
    if (member.transport === 'udp') {
      count += 1
    }
  }
  return count
}

/** 判断候选目录中是否仍有未入池、未排除的非 UDP 节点（用于严控 UDP 软回退，严禁在仍有未测 TCP 时突破上限）。 */
export function hasRemainingNonUdpCandidates(
  ranked: readonly PoolCandidate[],
  members: readonly PoolCandidate[],
  excluded: ReadonlySet<string>
): boolean {
  const memberNames = new Set(members.map((member) => member.name))
  return ranked.some(
    (candidate) =>
      candidate.transport !== 'udp' &&
      !memberNames.has(candidate.name) &&
      !excluded.has(candidate.name)
  )
}

/**
 * 本轮补位要依次验证的候选（至多 `limit` 个，默认 {@link CURSOR_POOL_MAX_CANDIDATES}）。
 * 严格保持传入的稳定度→延迟顺序；`relaxDomain` 与 `relaxUdp` 正交独立，默认同时执行真实 IP 故障域去重与 UDP/QUIC 上限（{@link MAX_UDP_POOL_SEATS}）。
 */
export function planPoolAdmissions(input: AdmissionPlanInput): string[] {
  const {
    ranked,
    members,
    excluded,
    relaxDomain,
    relaxUdp = false,
    limit = CURSOR_POOL_MAX_CANDIDATES
  } = input
  if (limit <= 0) {
    return []
  }
  const memberNames = new Set(members.map((member) => member.name))
  const usedDomains = new Set<string>()
  for (const member of members) {
    for (const domain of candidateDomainsOf(member)) {
      usedDomains.add(domain)
    }
  }
  const udpCapped = !relaxUdp && countUdpPoolMembers(members) >= MAX_UDP_POOL_SEATS
  return ranked
    .filter(
      (candidate) =>
        !memberNames.has(candidate.name) &&
        !excluded.has(candidate.name) &&
        !(udpCapped && candidate.transport === 'udp') &&
        (relaxDomain || !candidateDomainsOf(candidate).some((domain) => usedDomains.has(domain)))
    )
    .slice(0, limit)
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

function rotateMembers(names: readonly string[], offset: number): string[] {
  if (names.length <= 1) {
    return [...names]
  }
  const shift = ((offset % names.length) + names.length) % names.length
  return [...names.slice(shift), ...names.slice(0, shift)]
}

/**
 * 为第 `slotIndex` 个 Cursor 专用组构造热备优先的 fallback 成员顺序：
 * - 当池成员数 > 分组数（如 Top 4 = 3 主用 + 1 热备）：`[本组主用, ...热备席, ...其余组主用]`，
 *   例如 `[A, B, C, D]` → 主 `[A, D, B, C]`、Latest `[B, D, C, A]`、Cursor 3 `[C, D, A, B]`，
 *   单节点挂掉时在 T=0 秒直接落入空闲热备 `D`，避免撞上兄弟组正在使用的节点；
 * - 当池成员数 ≤ 分组数（冷启动或降级期间）：退回循环错位。
 */
export function buildGroupFallbackOrder(
  names: readonly string[],
  slotIndex: number,
  groupCount: number = CURSOR_DEDICATED_GROUP_NAMES.length
): string[] {
  if (names.length <= 1) {
    return [...names]
  }
  if (groupCount <= 1 || names.length <= groupCount) {
    return rotateMembers(names, slotIndex)
  }
  const primaries = names.slice(0, groupCount)
  const standbys = rotateMembers(names.slice(groupCount), slotIndex)
  const rotatedPrimaries = rotateMembers(primaries, slotIndex)
  return [rotatedPrimaries[0], ...standbys, ...rotatedPrimaries.slice(1)]
}

/**
 * 在稳定分区的基础上按槽位生成单组顺序：
 * - 常规（`tcpNames.length >= groupCount`）：仅对 TCP 成员做主用/热备错位轮转，所有 UDP 成员恒定追加至末尾，
 *   杜绝热备轮转把 UDP 推到某组 `[1]` 抢占健康 TCP 前排热备位；
 * - 极少数不足 `groupCount` 个 TCP 节点的订阅：前 `T` 组各占独立 TCP，余组占独立 UDP 防冷启动撞席，其余备选仍严格 TCP 在前、UDP 在后。
 */
function buildTcpFirstGroupOrder(
  tcpNames: readonly string[],
  udpNames: readonly string[],
  slotIndex: number,
  groupCount: number = CURSOR_DEDICATED_GROUP_NAMES.length
): string[] {
  if (udpNames.length === 0) {
    return buildGroupFallbackOrder(tcpNames, slotIndex, groupCount)
  }
  if (tcpNames.length === 0) {
    return buildGroupFallbackOrder(udpNames, slotIndex, groupCount)
  }
  if (tcpNames.length >= groupCount) {
    return [
      ...buildGroupFallbackOrder(tcpNames, slotIndex, groupCount),
      ...rotateMembers(udpNames, slotIndex)
    ]
  }
  const combined = [...tcpNames, ...udpNames]
  const primary = combined[slotIndex % combined.length]
  const remainingTcp = rotateMembers(
    tcpNames.filter((name) => name !== primary),
    slotIndex
  )
  const remainingUdp = rotateMembers(
    udpNames.filter((name) => name !== primary),
    slotIndex
  )
  return [primary, ...remainingTcp, ...remainingUdp]
}

/**
 * 把成员以带前缀的内联副本加进顶层 `proxies`（三组共用同一份内联节点，零重复定义），
 * 并将所有已注入的 Cursor 专用组原地收口为 1:1 专属热备错位优先的 `select` 池组（主 A→D→E→F / Latest B→E→F→D / Cursor3 C→F→D→E，
 * 移走易变自动组与 `DIRECT`——冷启动默认各自落首席天然无碰撞，切换全权由 Sparkle 单一守卫经证据排序执行）。
 * 没有成员、没有 Cursor 专用组或任一组已注入池副本时不动配置。返回新增的内联节点名（供未知成员清理放行）。
 */
export function injectCursorStablePool(
  profile: MihomoConfig,
  members: readonly ProxyRecord[]
): string[] {
  const groups = profile['proxy-groups'] as ProxyGroupConfig[] | undefined
  if (!groups || members.length === 0) {
    return []
  }
  const targets = CURSOR_DEDICATED_GROUP_NAMES.map((name, slotIndex) => ({
    name,
    slotIndex,
    groupIndex: groups.findIndex((group) => group.name === name)
  })).filter((entry) => entry.groupIndex !== -1)
  if (targets.length === 0) {
    return []
  }
  if (
    targets.some(({ groupIndex }) =>
      (groups[groupIndex].proxies ?? []).some((name) => originalNodeNameOf(name) !== undefined)
    )
  ) {
    return []
  }

  // 席位注入阶段稳定分区：非 UDP（TCP）节点恒排在主用与全部热备席，UDP/QUIC 节点恒定后置兜底，避免冷启动或热重载退席把活跃 Cursor 组落到易黑洞的 HY2/UDP 席位
  const tcpMembers: ProxyRecord[] = []
  const udpMembers: ProxyRecord[] = []
  for (const member of members) {
    if (resolveProxyTransport(member.type, member) === 'udp') {
      udpMembers.push(member)
    } else {
      tcpMembers.push(member)
    }
  }
  const orderedMembers = [...tcpMembers, ...udpMembers]
  const nodes = orderedMembers.map((member) => ({
    ...structuredClone(member),
    name: poolNodeNameOf(String(member.name))
  }))
  const nodeNames = nodes.map((node) => node.name)
  const tcpNames = nodeNames.slice(0, tcpMembers.length)
  const udpNames = nodeNames.slice(tcpMembers.length)
  profile.proxies = [
    ...((profile.proxies as ProxyRecord[] | undefined) ?? []),
    ...nodes
  ] as MihomoConfig['proxies']
  for (const { name, slotIndex, groupIndex } of targets) {
    const cursorGroup = groups[groupIndex]
    const retainedLeaves = (cursorGroup.proxies ?? []).filter(
      (leaf) => leaf !== 'DIRECT' && !isVolatileCursorMember(leaf)
    )
    const mergedGroup: ProxyGroupConfig = {
      name,
      type: 'select',
      proxies: [...buildTcpFirstGroupOrder(tcpNames, udpNames, slotIndex), ...retainedLeaves]
    }
    groups[groupIndex] = mergedGroup
  }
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
interface ControllerProxyView extends ProbeSource {
  all?: string[]
}

export interface PoolLiveness {
  /** 内核 `🎯 Cursor 专用` 组内已载入的池成员（原始名，用于与状态对账，不依赖首次体检是否已返回）。 */
  readonly loaded?: ReadonlySet<string>
  /** 内核已完成至少一次实测的成员（原始名）→ 是否判活；冷启动尚无探测历史的成员不在其中，防止误清零死亡计数。 */
  readonly observed: ReadonlyMap<string, boolean>
}

/** 从控制器的代理快照读出池成员的载入与存活状态；所有 Cursor 专用组均尚未载入任何池副本时返回 undefined。 */
export function resolvePoolLiveness(
  proxies: Readonly<Record<string, ControllerProxyView | undefined>>
): PoolLiveness | undefined {
  const group = CURSOR_DEDICATED_GROUP_NAMES.map((name) => proxies[name]).find(
    (candidate) =>
      candidate?.all && candidate.all.some((name) => originalNodeNameOf(name) !== undefined)
  )
  if (!group?.all) {
    return undefined
  }
  const loaded = new Set<string>()
  const observed = new Map<string, boolean>()
  for (const poolName of group.all) {
    const original = originalNodeNameOf(poolName)
    const proxy = proxies[poolName]
    if (original === undefined || !proxy) {
      continue
    }
    loaded.add(original)
    const record = resolveProbeRecord(proxy, CURSOR_DELAY_TEST_URL)
    if (typeof record.alive === 'boolean' && record.history.length > 0) {
      observed.set(original, record.alive)
    }
  }
  return { loaded, observed }
}
