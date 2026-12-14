// [INPUT] autoSwitchPolicy::resolveGroupRole (POS: Sparkle 各类分组「谁来切节点」的单一策略表) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组命名的唯一出处) ·
//         cursorStablePoolState::PoolState/poolMemberNames (POS: Cursor 稳定池的持久状态与纯转移) ·
//         profileGroupNormalize::ProxyGroupConfig (POS: 订阅分组规范化) ·
//         regionPriority::isBlockedRegionNodeName (POS: 地区优先级与地区匹配)
// [OUTPUT] CURSOR_STABLE_POOL_SIZE · CURSOR_POOL_MAX_CANDIDATES · CURSOR_POOL_ADMISSION_PROBES · CURSOR_POOL_MAX_ADMISSION_DELAY_MS · CURSOR_POOL_MIN_THROUGHPUT_KBPS · CURSOR_POOL_MAX_UNMEASURED_FAILURES · POOL_HEALTH_CHECK · PoolCandidate · PoolCatalogEntry · PoolLiveness · CursorProbeOutcome · CursorThroughputOutcome · DeferredSlowCandidate · PoolWalkOptions · PoolWalkOutcome · failureDomainOf · isCursorBlockedNodeName · toPoolCandidate · selectPoolCatalog · planPoolAdmissions · walkCursorPoolCandidates · resolveStablePoolMembers · injectCursorStablePool · omitStablePoolNodes · poolNodeNameOf · originalNodeNameOf · resolvePoolLiveness
// [POS] Cursor 稳定池的纯逻辑：候选建模与故障域（排除 Cursor 封禁地区，不按地区选优、不按协议一刀切，TCP 与 hysteria2/QUIC 全部凭实战稳定度与带宽公平竞争）、补位候选规划（严格按稳定度→延迟顺序与故障域去重）、独立双次直测 api2.cursor.sh + 独立带宽底线准入遍历（不读不写自动选择沉底与 Gemini 地区锁）、把成员以内联节点副本原地注入单一 `🎯 Cursor 专用` fallback 组（不建第二个池组、不放 DIRECT）、从控制器快照读出成员存活。
// 为什么是内联节点：provider 节点在整配置重载时被替换，其上的长连接随之被切断；
// 顶层 `proxies` 里的节点副本不属于任何 provider，整配置重载甚至移除副本都不切断已有的流，成员只在池维护流程明确换人时才变化。
// 为什么是 fallback：它总是取首个存活成员，节点被判死后新连接立即改走后备；
// 不用 url-test：它按延迟波动换节点，每次换节点都是一次新连接的出口变化。
// fallback 本身无迟滞（原节点恢复后立即回切），所以出口另由 cursorStablePoolPin 钉住，只在钉住的节点真挂掉时才换。
// 不碰 IO 与时钟，落盘在 cursorStablePoolStore，探测与编排在 cursorStablePoolMaintainer。

import { resolveGroupRole } from './autoSwitchPolicy'
import { CURSOR_DEDICATED_GROUP_NAME, CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import { poolMemberNames, type PoolState } from './cursorStablePoolState'
import type { ProxyGroupConfig } from './profileGroupNormalize'
import { isBlockedRegionNodeName } from './regionPriority'

type ProxyRecord = Record<string, unknown>

interface FallbackGroupConfig extends ProxyGroupConfig {
  url: string
  interval: number
  timeout: number
  lazy: boolean
}

/** 池容量：一个在位、一个后备、一个给换班或复核期间的替补；再多只会增加探测量与整配置重载的机会。 */
export const CURSOR_STABLE_POOL_SIZE = 3

/** 单次补位最多顺次验证的候选数：足够覆盖优先档位，又避免坏网时漫无止境地扫描全量订阅。 */
export const CURSOR_POOL_MAX_CANDIDATES = 8

/** 入池前对 api2.cursor.sh 连续直测成功的次数：过滤单次偶发连通或握手抖动的节点。 */
export const CURSOR_POOL_ADMISSION_PROBES = 2

/** 常规补位对 api2.cursor.sh 直测的稳态延迟红线（ms）：按较快一次判定，放过首次冷握手抖动，拦住持续高延迟节点；兜底轮放宽。 */
export const CURSOR_POOL_MAX_ADMISSION_DELAY_MS = 800

/**
 * 入池最低有效下载吞吐（KB/s）：拦住 18–91 KB/s 的晚高峰限速蜗牛节点，
 * 同时低于 `自动选择` 的 300 KB/s 重网页准入线，避免误杀带宽相对可用且极稳的纯 TCP 专线。
 */
export const CURSOR_POOL_MIN_THROUGHPUT_KBPS = 150

/** 连续这么多可达候选吞吐读数全无数据时，视为吞吐探测目标或链路异常而非节点问题，中止本轮避免误拒。 */
export const CURSOR_POOL_MAX_UNMEASURED_FAILURES = 3

/** 内联副本的名字前缀：与 provider 节点、分组都不会重名，也让池节点在代理页一眼可辨。 */
const POOL_NODE_PREFIX = '稳定池·'

/**
 * lazy:false 持续探测：默认的 lazy 在没有流量时停止探测，冷启动或长时间空闲后的第一次拨号仍会落在已死的节点上。
 * 按周期 15 秒 + 超时 5 秒推算，假死节点最坏约 20 秒被判死（低于 Cursor 30 秒静默超时；原 10 秒间隔沙箱实测 16 秒内换走）。
 */
export const POOL_HEALTH_CHECK = { interval: 15, timeout: 5000, lazy: false } as const

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/

export interface PoolCandidate {
  /** 订阅里的原始节点名。 */
  readonly name: string
  /** 故障域：同域节点倾向于同时出问题（同机房、同服务商），池成员应尽量分属不同故障域。 */
  readonly domain: string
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
 * 同一机场往往让跨洲节点共用同一二级域名但分属不同子域与机房入口，按完整主机名去重既能避免同一入口重复占席，
 * 又不会把整家机场的跨洲节点全压缩成单个故障域。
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
  return host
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
    domain: failureDomainOf(server)
  }
}

/**
 * 订阅叶子里可入池的节点，同名只取第一条。
 * 仅排除 Cursor/模型服务商封禁地区（香港、俄罗斯）；不做协议歧视，TCP 与 hysteria2 等全协议凭稳定度与带宽公平竞争。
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
}

/**
 * 本轮补位要依次验证的候选（至多 {@link CURSOR_POOL_MAX_CANDIDATES} 个）。
 * 严格保持传入的稳定度→延迟顺序，仅按故障域去重（放宽前），不做任何地区优先或跨地区重排。
 */
export function planPoolAdmissions(input: AdmissionPlanInput): string[] {
  const { ranked, members, excluded, relaxDomain } = input
  const memberNames = new Set(members.map((member) => member.name))
  const usedDomains = new Set(members.map((member) => member.domain))
  return ranked
    .filter(
      (candidate) =>
        !memberNames.has(candidate.name) &&
        !excluded.has(candidate.name) &&
        (relaxDomain || !usedDomains.has(candidate.domain))
    )
    .slice(0, CURSOR_POOL_MAX_CANDIDATES)
    .map((candidate) => candidate.name)
}

export type CursorProbeOutcome =
  | { readonly kind: 'ok'; readonly delayMs: number }
  | { readonly kind: 'failed' }
  /** 控制器不可达、provider 未加载或本地探测槽超时：不能归咎于候选节点。 */
  | { readonly kind: 'unavailable'; readonly reason: string }

export type CursorThroughputOutcome =
  | { readonly kind: 'measured'; readonly kbps: number }
  | { readonly kind: 'failed' }
  /** 本地探测监听器或通道不可用：不能归咎于候选节点。 */
  | { readonly kind: 'unavailable'; readonly reason: string }

export interface DeferredSlowCandidate {
  readonly node: string
  readonly minDelayMs: number
}

export interface PoolWalkOptions {
  readonly attempts?: number
  readonly minKbps?: number
  /** 未传则不限延迟（供兜底轮放宽用）；传入时按双次直测最小值校验，超标延后不测吞吐。 */
  readonly maxDelayMs?: number
  readonly onSlowDeferred?: (node: string, delays: readonly number[]) => Promise<void> | void
}

export type PoolWalkOutcome =
  | {
      readonly kind: 'passed'
      readonly node: string
      readonly detail: string
      readonly rejected: readonly string[]
      readonly deferred: readonly DeferredSlowCandidate[]
    }
  | {
      readonly kind: 'exhausted'
      readonly rejected: readonly string[]
      readonly deferred: readonly DeferredSlowCandidate[]
    }
  | {
      readonly kind: 'unverified'
      readonly reason: string
      readonly rejected: readonly string[]
      readonly deferred: readonly DeferredSlowCandidate[]
    }

/**
 * 按序验证候选对 `api2.cursor.sh` 的直连可达性、稳态延迟红线与有效带宽底线：
 * 连续直测成功且（常规轮）较快一次 ≤ `maxDelayMs` 后再测吞吐；超延迟红线归入 `deferred` 免吞吐探测，供兜底轮放宽补位。
 */
export async function walkCursorPoolCandidates(
  candidates: readonly string[],
  probeReachability: (node: string) => Promise<CursorProbeOutcome>,
  probeThroughput: (node: string) => Promise<CursorThroughputOutcome>,
  options: PoolWalkOptions = {}
): Promise<PoolWalkOutcome> {
  const required = Math.max(1, Math.floor(options.attempts ?? CURSOR_POOL_ADMISSION_PROBES))
  const minKbps = options.minKbps ?? CURSOR_POOL_MIN_THROUGHPUT_KBPS
  const maxDelayMs = options.maxDelayMs
  const rejected: string[] = []
  const deferred: DeferredSlowCandidate[] = []
  let unmeasuredFailures = 0
  for (const node of candidates) {
    const delays: number[] = []
    let failed = false
    for (let attempt = 0; attempt < required; attempt += 1) {
      const result = await probeReachability(node)
      if (result.kind === 'unavailable') {
        return { kind: 'unverified', reason: result.reason, rejected, deferred }
      }
      if (result.kind === 'failed') {
        failed = true
        break
      }
      delays.push(result.delayMs)
    }
    if (failed) {
      rejected.push(node)
      continue
    }
    const minDelayMs = Math.min(...delays)
    if (maxDelayMs !== undefined && minDelayMs > maxDelayMs) {
      deferred.push({ node, minDelayMs })
      await options.onSlowDeferred?.(node, delays)
      continue
    }
    const throughput = await probeThroughput(node)
    if (throughput.kind === 'unavailable') {
      return { kind: 'unverified', reason: throughput.reason, rejected, deferred }
    }
    if (throughput.kind === 'failed') {
      unmeasuredFailures += 1
      if (unmeasuredFailures >= CURSOR_POOL_MAX_UNMEASURED_FAILURES) {
        return {
          kind: 'unverified',
          reason: 'throughput probe failed consecutively',
          rejected,
          deferred
        }
      }
      rejected.push(node)
      continue
    }
    unmeasuredFailures = 0
    if (throughput.kbps < minKbps) {
      rejected.push(node)
      continue
    }
    const rttText = delays.map((ms) => `${Math.round(ms)}ms`).join(' / ')
    const detail = `api2.cursor.sh ${rttText}, ${Math.round(throughput.kbps)} KB/s`
    return { kind: 'passed', node, detail, rejected, deferred }
  }
  return { kind: 'exhausted', rejected, deferred }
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
