// [INPUT] autoSwitchPolicy::isUrlTestGroupType/resolveGroupPolicy (POS: 分组策略表) ·
//         cursorProxyGroup::isMailProbeHiddenGroupName (POS: Sparkle 分组名常量与判定谓词) ·
//         proxyDelayVerdictCore::judgeProxyForUrl (POS: 延迟判定唯一规则) ·
//         proxyProbeHistoryCore::ProbeSource (POS: 探测历史类型) ·
//         sparkleNodeQualityCore (POS: 节点质量闸门纯决策层)
// [OUTPUT] GROUP_ACTIVITY_WINDOW_MS · GROUP_ACTIVITY_DEBOUNCE_MS · GROUP_HEARTBEAT_INTERVAL_MS · MAX_ACTIVE_GROUP_WALK_CANDIDATES ·
//          ACTIVE_GROUP_MIN_FALLBACK_KBPS · ActiveGroupMemberSnapshot · ActiveGroupSnapshot · ActiveGroupReviewState · ActiveGroupWalkContext ·
//          ActiveGroupWalkOutcome · isQualityGuardedGroup · extractActiveGuardedGroupsFromLog · extractActiveGuardedGroupsFromConnections ·
//          isUserManualPin · planActiveGroupCandidates · walkActiveGroupReplacement · createInitialActiveGroupReview · advanceActiveGroupIncumbent
// [POS] 所有地区组与专用组的按需带宽质量守护纯决策层（零 I/O，可脱离 mihomo 单测）：
//       仅检查有真实流量活动（连接或路由日志）的分组，未使用的分组零探测；
//       未验证过的在位低速节点（<100 KB/s）当场寻找高速替代（首选 ≥300 KB/s，次选 ≥150 KB/s），
//       已验证健康的在位节点按 2 小时周期复查且须连续两次劣化才换；无达标替代时绝不误切换、绝不沉底（比较证据 + 失败开放）。

import { isUrlTestGroupType, resolveGroupPolicy } from './autoSwitchPolicy'
import { isMailProbeHiddenGroupName } from './cursorProxyGroup'
import { judgeProxyForUrl } from './proxyDelayVerdictCore'
import type { ProbeSource } from './proxyProbeHistoryCore'
import {
  advanceReview,
  classifyIncumbent,
  controlVetoes,
  judgePrimaryForAdmission,
  MAX_UNMEASURED_FAILURES,
  REVIEW_INTERVAL_MS,
  startReview,
  type IncumbentHealth,
  type ReviewState,
  type ThroughputReading
} from './sparkleNodeQualityCore'

/** 分组最近一次有真实流量后的活跃窗口：超过则视为闲置，零探测。 */
export const GROUP_ACTIVITY_WINDOW_MS = 15 * 60 * 1000

/** 首次捕获流量活动后的防抖等待：合并页面加载瞬间的突发连接日志。 */
export const GROUP_ACTIVITY_DEBOUNCE_MS = 10 * 1000

/** 兜底扫描活动连接的周期（低频单次本地调用，覆盖日志级别调高或长连接场景）。 */
export const GROUP_HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000

/** 单轮寻找替代节点最多实测的候选数量，防止小池/整网故障时拖慢探测通道。 */
export const MAX_ACTIVE_GROUP_WALK_CANDIDATES = 5

/** 首选 ≥300 KB/s 找不到时的次选底线（与 Cursor 稳定池一致），避免小池子（邮件/香港/agy）被 26 KB/s 节点锁死。 */
export const ACTIVE_GROUP_MIN_FALLBACK_KBPS = 150

const BUILTIN_PROXIES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'])

export interface ActiveGroupMemberSnapshot extends ProbeSource {
  name: string
  isGroup: boolean
}

export interface ActiveGroupSnapshot {
  name: string
  type: string
  now: string
  fixed?: string
  testUrl?: string
  members: readonly ActiveGroupMemberSnapshot[]
}

export interface ActiveGroupReviewState {
  review: ReviewState
  /** 本节点是否已至少通过一次健康校验：首次见到即劣化时立刻换，已验证健康的走二次确认防抖。 */
  verifiedOnce: boolean
}

export interface ActiveGroupWalkRejection {
  node: string
  detail: string
  degraded: boolean
}

export interface ActiveGroupWalkContext {
  measure: (node: string, role: 'primary' | 'control') => Promise<ThroughputReading>
  isRecentlyHealthy: (node: string) => boolean
  isCancelled: () => boolean
}

export type ActiveGroupWalkOutcome =
  | {
      kind: 'passed'
      node: string
      detail: string
      kbps: number | undefined
      rejected: ActiveGroupWalkRejection[]
    }
  | { kind: 'exhausted'; rejected: ActiveGroupWalkRejection[] }
  | { kind: 'unverified'; reason: string; rejected: ActiveGroupWalkRejection[] }
  | { kind: 'cancelled' }

/** 是否属于通用按需带宽守护管辖的分组（隐藏探测组是探测设施本身，永不守护）。 */
export function isQualityGuardedGroup(group: { name: string; type?: string }): boolean {
  if (!group.name || isMailProbeHiddenGroupName(group.name)) {
    return false
  }
  return resolveGroupPolicy(group).qualityGuard
}

/** 从 mihomo info/warning 路由日志中提取命中的受守护分组名；忽略隐藏探测通道自身的流量。 */
export function extractActiveGuardedGroupsFromLog(payload: string): string[] {
  if (!payload || isMailProbeHiddenGroupName(payload)) {
    return []
  }
  const usingIndex = payload.indexOf(' using ')
  if (usingIndex === -1) {
    return []
  }
  const chainText = payload.slice(usingIndex + ' using '.length)
  if (chainText.includes('__sparkle_mail_probe__')) {
    return []
  }
  const segments = chainText.split('[')
  if (segments.length < 2) {
    return []
  }
  const matched: string[] = []
  const seen = new Set<string>()
  // 最后一段是叶子节点名，前面各段为策略组链（兼容扁平与嵌套选择组）。
  for (let i = 0; i < segments.length - 1; i++) {
    const candidate = segments[i].trim()
    if (!seen.has(candidate) && isQualityGuardedGroup({ name: candidate })) {
      seen.add(candidate)
      matched.push(candidate)
    }
  }
  return matched
}

/** 从当前活动连接链路中提取受守护分组名。 */
export function extractActiveGuardedGroupsFromConnections(
  connections: ControllerConnections | undefined
): Set<string> {
  const active = new Set<string>()
  for (const connection of connections?.connections ?? []) {
    const chains = connection.chains ?? []
    if (chains.some((name) => isMailProbeHiddenGroupName(name))) {
      continue
    }
    for (const chain of chains) {
      if (isQualityGuardedGroup({ name: chain })) {
        active.add(chain)
      }
    }
  }
  return active
}

function isSelectType(type: string): boolean {
  const normalized = type.trim().toLowerCase()
  return normalized === 'select' || normalized === 'selector'
}

/**
 * 判断当前出口是否属于用户手动固定：
 * - `url-test` / `fallback`：`fixed === now` 且不在 Sparkle 托管固定表中即视为用户手选，绝不覆盖；
 * - `select`（如 `🎯 agy 专用` / `grok 专用`）：mihomo 无独立 fixed 语义，由专属探针与守护协同管理。
 */
export function isUserManualPin(
  group: Pick<ActiveGroupSnapshot, 'name' | 'type' | 'now' | 'fixed'>,
  isManagedPin: (groupName: string, nodeName: string) => boolean
): boolean {
  if (isSelectType(group.type)) {
    return false
  }
  return Boolean(group.fixed && group.fixed === group.now && !isManagedPin(group.name, group.fixed))
}

/**
 * 规划替代候选顺序：排除当前节点、子组、内置出口与已沉底节点；
 * - `url-test` 地区组：按最近存活延迟升序排列（无有效样本的存活候选垫后）；
 * - `fallback` / `select` 专用组：严格保持组内既有优先顺序（不打乱稳定度 / 地区 / 业务验证序）。
 */
export function planActiveGroupCandidates(
  group: ActiveGroupSnapshot,
  sunk: ReadonlySet<string>,
  nowMs: number,
  allowedNames?: ReadonlySet<string>
): string[] {
  const eligible = group.members.filter(
    (member) =>
      !member.isGroup &&
      member.name !== group.now &&
      !BUILTIN_PROXIES.has(member.name) &&
      !sunk.has(member.name) &&
      (allowedNames === undefined || allowedNames.has(member.name))
  )

  if (!isUrlTestGroupType(group.type)) {
    return eligible
      .filter((member) => member.alive !== false)
      .slice(0, MAX_ACTIVE_GROUP_WALK_CANDIDATES)
      .map((member) => member.name)
  }

  const sampled: Array<{ name: string; delay: number }> = []
  const unsampledAlive: string[] = []
  for (const member of eligible) {
    const verdict = judgeProxyForUrl(member, group.testUrl, nowMs)
    if (verdict.kind === 'ok') {
      sampled.push({ name: member.name, delay: verdict.delay })
    } else if (verdict.kind === 'untested' && member.alive !== false) {
      unsampledAlive.push(member.name)
    }
  }
  sampled.sort((a, b) => a.delay - b.delay)
  return [...sampled.map((item) => item.name), ...unsampledAlive].slice(
    0,
    MAX_ACTIVE_GROUP_WALK_CANDIDATES
  )
}

function describeThroughput(reading: ThroughputReading): string {
  if (reading.kind === 'measured') {
    return `${Math.round(reading.kbps)} KB/s`
  }
  return reading.kind === 'failed' ? 'no data' : 'unavailable'
}

/**
 * 顺候选序实测吞吐：
 * - 命中近期跨组健康缓存直接通过（0 网络请求）；
 * - 首个达准入线（≥300 KB/s）且对照未否决者立刻采用；
 * - 全轮未达 300 KB/s 时，若有 ≥150 KB/s 且对照未否决者取最快者兜底；
 * - 连续 3 个候选无数据或探测设施不可用时立刻中止（失败开放）。
 */
export async function walkActiveGroupReplacement(
  candidates: readonly string[],
  context: ActiveGroupWalkContext
): Promise<ActiveGroupWalkOutcome> {
  const rejected: ActiveGroupWalkRejection[] = []
  let readableCount = 0
  let unreadableCount = 0
  let bestFallback: { node: string; detail: string; kbps: number } | undefined

  for (const node of candidates) {
    if (context.isCancelled()) {
      return { kind: 'cancelled' }
    }
    if (context.isRecentlyHealthy(node)) {
      return { kind: 'passed', node, detail: 'cached healthy', kbps: undefined, rejected }
    }

    const primary = await context.measure(node, 'primary')
    const verdict = judgePrimaryForAdmission(primary)
    if (verdict === 'unknown') {
      return { kind: 'unverified', reason: 'probe channel unavailable', rejected }
    }
    if (primary.kind === 'measured') {
      readableCount += 1
    } else {
      unreadableCount += 1
    }
    const google = `google ${describeThroughput(primary)}`

    if (verdict === 'pass') {
      const control = await context.measure(node, 'control')
      const detail = `${google}, control ${describeThroughput(control)}`
      if (controlVetoes(control)) {
        rejected.push({ node, detail, degraded: true })
        continue
      }
      return {
        kind: 'passed',
        node,
        detail,
        kbps: primary.kind === 'measured' ? primary.kbps : undefined,
        rejected
      }
    }

    if (primary.kind === 'measured' && primary.kbps >= ACTIVE_GROUP_MIN_FALLBACK_KBPS) {
      const control = await context.measure(node, 'control')
      const detail = `${google}, control ${describeThroughput(control)}`
      if (controlVetoes(control)) {
        rejected.push({ node, detail, degraded: true })
        continue
      }
      if (!bestFallback || primary.kbps > bestFallback.kbps) {
        bestFallback = { node, detail, kbps: primary.kbps }
      }
      continue
    }

    rejected.push({ node, detail: google, degraded: classifyIncumbent(primary) === 'degraded' })
    if (readableCount === 0 && unreadableCount >= MAX_UNMEASURED_FAILURES) {
      return {
        kind: 'unverified',
        reason: 'no readable data from the first candidates',
        rejected
      }
    }
  }

  if (bestFallback) {
    return {
      kind: 'passed',
      node: bestFallback.node,
      detail: `${bestFallback.detail} (fallback)`,
      kbps: bestFallback.kbps,
      rejected
    }
  }
  return { kind: 'exhausted', rejected }
}

export function createInitialActiveGroupReview(
  node: string,
  nowMs: number,
  verifiedOnce: boolean = false
): ActiveGroupReviewState {
  return {
    review: startReview(node, nowMs, verifiedOnce ? REVIEW_INTERVAL_MS : 0),
    verifiedOnce
  }
}

/**
 * 推进在位节点健康状态：
 * - 尚未验证过的节点（刚切到该组 / 新上任节点）首次读数劣化即刻确认替换，避免卡在 26 KB/s 节点上干等；
 * - 曾验证健康的节点走两次读数确认（间隔 ≥45 s），过滤瞬时抖动。
 */
export function advanceActiveGroupIncumbent(
  state: ActiveGroupReviewState,
  health: IncumbentHealth,
  nowMs: number
): { state: ActiveGroupReviewState; replace: boolean } {
  if (!state.verifiedOnce && health === 'degraded') {
    return { state, replace: true }
  }
  const outcome = advanceReview(state.review, health, nowMs)
  return {
    state: {
      review: outcome.state,
      verifiedOnce: health === 'healthy' ? true : state.verifiedOnce
    },
    replace: outcome.degraded
  }
}
