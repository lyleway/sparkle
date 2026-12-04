// [INPUT] 当前订阅节点 · 探测缓存 · agy 组当前选择 · 巡检状态 ·
//         config::getAppConfig/getProfile/getProfileConfig (POS: 应用 / 内核 / 订阅 / 覆写配置读写) ·
//         cursorProxyGroup::AGY_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         mihomoApi::mihomoGroupDetail (POS: mihomo 控制器访问层) ·
//         sparkleAgyGroupControl::convergeAgyProvider/selectAgyNode/SelectAgyNodeOptions (POS: agy 组操作) ·
//         provider::extractProxies (POS: 订阅节点 → provider 文件) ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) ·
//         regionPriority::resolveAiDedicatedRegionPriority (POS: 地区优先级与地区匹配) ·
//         sparkleAgyProbeCache::loadSparkleAgyProbeCache (POS: agy 探测缓存读写) ·
//         sparkleAgyProbeSnapshot::syncAgyProbeSnapshot (POS: agy 展示快照) ·
//         sparkleAgyProviderCore::agyProxyName/AgyNodeProbeRecord/AgyProxyRecord (POS: agy provider 与分组配置) ·
//         sparkleAgyReputation::activeStalls/mergeRejections/recordAgyStall/recordAgyVerdict (POS: agy 节点声誉) ·
//         sparkleAgyState::AgyState/retainedExitNames (POS: agy 巡检状态持久化) ·
//         sparkleGeminiProbeCore::resolveGeminiBlockedSince (POS: Gemini 地区判定纯函数) ·
//         sparkleGeminiRegionCache::loadSparkleGeminiRegionCache (POS: Gemini 地区判定缓存)
// [OUTPUT] AgyRound · openRound · isRoundCurrent · countUsable · recordPinRejection · recordPinStall · roundRejections · convergeRoundProvider · selectPin
// [POS] 一轮巡检的共用上下文：订阅里的候选节点、探测缓存、巡检状态与当前 pin；
// 没有可巡检的对象（未选订阅 / 订阅无节点 / 组未生成）时没有上下文，整轮跳过。
// pin 的上任时间在这里维护：每轮开头对齐观察到的选择，自己切换时记下落点；节点一变就重新计时。
// provider 收敛也统一从这里走：未经真实请求验证的 pin 必须留在 provider 里，实战台账（`state.proofs`）必须一并交给它，
// 各处自己拼参数迟早漏掉这些。
// 排序与筛候选用的被拒证据也统一从这里取（`roundRejections`）：被拒记忆之外还有 Gemini 地区探测已确认锁区的节点
// ——两者问的是同一个 Google GeoIP，被判锁区的出口 agy 大概率也被拒，比「没测过」是更强的先验。
// 它只是先验、不是定论，也从不反过来当作放行的正证据：Gemini 判合格的出口 agy 照样会拒。
// 仍在有效期内的卡死记忆也并在这里：刚在真实请求上卡死过的出口，升级、修复与存活守卫的候选都要回避它，各处不必各自再查一遍。

import { getAppConfig, getProfile, getProfileConfig } from '../config'
import { AGY_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { mihomoGroupDetail } from './mihomoApi'
import { extractProxies } from './provider'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import { resolveAiDedicatedRegionPriority } from './regionPriority'
import {
  convergeAgyProvider,
  selectAgyNode,
  type SelectAgyNodeOptions
} from './sparkleAgyGroupControl'
import { loadSparkleAgyProbeCache } from './sparkleAgyProbeCache'
import { syncAgyProbeSnapshot } from './sparkleAgyProbeSnapshot'
import {
  agyProxyName,
  type AgyNodeProbeRecord,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import {
  activeStalls,
  mergeRejections,
  recordAgyStall,
  recordAgyVerdict
} from './sparkleAgyReputation'
import { retainedExitNames, type AgyState } from './sparkleAgyState'
import { resolveGeminiBlockedSince } from './sparkleGeminiProbeCore'
import { loadSparkleGeminiRegionCache } from './sparkleGeminiRegionCache'

export interface AgyRound {
  /** 本轮开始时的订阅：修复扫描跨了几分钟，写 provider 前要确认订阅没被切走。 */
  profileName: string
  proxies: AgyProxyRecord[]
  regionPriority: string[]
  cache: Map<string, AgyNodeProbeRecord>
  pinName: string | null
  pinProxy: AgyProxyRecord | undefined
  state: AgyState
  /** 本轮开始时 Gemini 地区探测已确认锁区的节点 → 判定时间（它有自己的有效期，不写进 agy 的状态）。 */
  regionRestricted: ReadonlyMap<string, number>
}

/** 把观察到（或刚切到）的 pin 对齐到状态：节点变了就是新的上任，重新计时；待办的重试属于旧 pin，一并作废。 */
function trackPin(state: AgyState, pinName: string | null, nowMs: number): void {
  if ((state.pin?.name ?? null) !== pinName) {
    state.pin = pinName === null ? null : { name: pinName, sinceMs: nowMs }
    state.tentativeRetryAtMs = 0
  }
}

/** 没有可巡检的对象时返回 undefined。 */
export async function openRound(state: AgyState): Promise<AgyRound | undefined> {
  const { current } = await getProfileConfig()
  if (!current || current === 'default') {
    return undefined
  }
  const profile = await getProfile(current)
  const proxies = extractProxies(profile) as AgyProxyRecord[]
  if (proxies.length === 0) {
    return undefined
  }

  const { proxySwitchPriority = [] } = await getAppConfig()
  const regionPriority = resolveAiDedicatedRegionPriority(proxySwitchPriority)
  const cache = await loadSparkleAgyProbeCache()
  syncAgyProbeSnapshot(cache, proxies)

  // 组未生成（无候选节点）时既没有可探测的出口，也不能热重载一个不存在的 provider。
  const group = await mihomoGroupDetail(AGY_DEDICATED_GROUP_NAME).catch(() => undefined)
  if (!group) {
    return undefined
  }

  const pinName = String(group.now ?? '').trim() || null
  trackPin(state, pinName, Date.now())
  const pinProxy = proxies.find((proxy) => agyProxyName(proxy) === pinName)
  const regionRestricted = resolveGeminiBlockedSince(proxies, await loadSparkleGeminiRegionCache())
  return {
    profileName: current,
    proxies,
    regionPriority,
    cache,
    pinName,
    pinProxy,
    state,
    regionRestricted
  }
}

/** 扫描跨了几分钟，期间可能已经切订阅：用旧订阅的节点写 provider 会污染新配置，落地前必须确认。 */
export async function isRoundCurrent(round: AgyRound): Promise<boolean> {
  const { current } = await getProfileConfig()
  return current === round.profileName
}

export function countUsable(round: AgyRound): number {
  return round.proxies.filter(
    (proxy) => round.cache.get(computeProxyNodeFingerprint(proxy))?.usable === true
  ).length
}

/** 生产流量证明当前 pin 被拒：记入被拒记忆并撤销它的放行；pin 不在订阅里时没有可记的对象。 */
export function recordPinRejection(round: AgyRound, nowMs: number): void {
  if (round.pinProxy) {
    recordAgyVerdict(round.state, round.pinProxy, 'unusable', nowMs)
  }
}

/** 把当前 pin 记入卡死记忆；pin 不在订阅里时没有可记的对象。 */
export function recordPinStall(round: AgyRound, nowMs: number): void {
  if (round.pinProxy) {
    recordAgyStall(round.state.stalls, round.pinProxy, nowMs)
  }
}

/**
 * 排序与筛候选用的被拒证据（节点名 → 判定时间）：被拒记忆并上 Gemini 锁区结论与仍有效的卡死记忆。
 * 每次现合：扫描途中新记进记忆的节点，后面的步骤立刻就能看到；到期的卡死记忆自然退出。
 */
export function roundRejections(round: AgyRound): ReadonlyMap<string, number> {
  return mergeRejections(
    mergeRejections(round.state.rejections, round.regionRestricted),
    activeStalls(round.state.stalls, Date.now())
  )
}

/**
 * 按本轮上下文把 provider 收敛到目标集合，返回候选池（顺序即落点优先级）。
 * 留住未经验证的 pin；`adopting` 是即将采纳的节点，它此刻还不是 pin，但必须先进池才选得上。
 */
export function convergeRoundProvider(round: AgyRound, adopting?: string): Promise<string[]> {
  const { proxies, regionPriority, cache, state } = round
  return convergeAgyProvider({
    proxies,
    regionPriority,
    probeCache: cache,
    rejections: roundRejections(round),
    proofs: state.proofs,
    retain: [...retainedExitNames(state), ...(adopting ? [adopting] : [])]
  })
}

/** 切换（或保持）组选择，并把落点记为 pin；候选池为空、没有落点时不动记录。 */
export async function selectPin(
  round: AgyRound,
  ordered: readonly string[],
  preferred: string | null,
  options?: SelectAgyNodeOptions
): Promise<string | null> {
  const selected = await selectAgyNode(ordered, preferred, options)
  if (selected !== null) {
    trackPin(round.state, selected, Date.now())
  }
  return selected
}
