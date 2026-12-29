// [INPUT] cursorProxyGroup::CURSOR_DELAY_TEST_URL/CursorDedicatedGroupName (POS: Sparkle Cursor 探测目标地址与分组类型) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/originalNodeNameOf (POS: Cursor 稳定池探活超时常量与原名剥离) ·
//         cursorStablePoolHealthCore::CursorPoolHealthTracker (POS: 单组状态追踪器接口) ·
//         cursorStablePoolProbe::classifyCursorProbeError (POS: 探测失败与本地设施不可用分类) ·
//         mihomoApi::mihomoGroupDetail/mihomoProxyDelay (POS: mihomo 控制器分组详情与单点延迟探测) ·
//         systemPowerGuard::getSystemPowerEpoch/isPowerEpochStillValid/isSystemPowerReady (POS: 全局电源与网络就绪守卫)
// [OUTPUT] LOST_PIN_REPROBE_DELAY_MS · PoolNodeProbeStatus · LoneDisconnectDiagOutcome · LoneDisconnectDiagDeps · GroupLoneDisconnectDiagDeps · collectSiblingOccupiedNodes · sleepUnref · probePoolNodeOnce · probePoolNodeTwoRounds · runLoneDisconnectDiagProbe · probeLoneDisconnectForGroup
// [POS] Cursor 稳定池单点、两轮独立复测与孤立断流 1-shot 双探测诊断原语（无全局状态、零写盘）：
//       区分节点存活、节点实测失败与本地探测设施不可用（并发槽超时 / 控制器断连 / 鉴权或资源缺失 / 电源代数变化），
//       并对孤立单次业务断流提供 1-shot 在位节点 + 最佳健康替补双探测诊断（`node=failed, peer=alive` 才实锤单节点故障并触发止损），
//       供 `cursorStablePoolHealthRuntime` 复用并保持运行期主模块精简可读。

import { CURSOR_DELAY_TEST_URL, type CursorDedicatedGroupName } from './cursorProxyGroup'
import { originalNodeNameOf, POOL_HEALTH_CHECK } from './cursorStablePoolCore'
import type { CursorPoolHealthTracker } from './cursorStablePoolHealthCore'
import { classifyCursorProbeError } from './cursorStablePoolProbe'
import { mihomoGroupDetail, mihomoProxyDelay } from './mihomoApi'
import { getSystemPowerEpoch, isPowerEpochStillValid, isSystemPowerReady } from './systemPowerGuard'

/** 独立复测首次失败后间隔 3 秒补测 1 次：过滤 2–3 秒瞬抖误切，仅持续断流（≥ 8–13 秒）双挂才切换。 */
export const LOST_PIN_REPROBE_DELAY_MS = 3000

/** 单点探活三态：区分节点存活、节点实测失败与本地探测设施不可用，杜绝设施异常误判在位节点死亡。 */
export type PoolNodeProbeStatus = 'alive' | 'failed' | 'unavailable'

export interface TwoRoundProbeOptions {
  readonly shouldContinue?: () => boolean
  readonly onConfirmedFailure?: (poolNode: string, nowMs: number) => void
}

export async function sleepUnref(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const handle = setTimeout(resolve, ms)
    handle.unref()
  })
}

export async function probePoolNodeOnce(poolNode: string): Promise<PoolNodeProbeStatus> {
  const startEpoch = getSystemPowerEpoch()
  if (!isPowerEpochStillValid(startEpoch)) {
    return 'unavailable'
  }
  try {
    const { delay } = await mihomoProxyDelay(poolNode, CURSOR_DELAY_TEST_URL, {
      timeoutMs: POOL_HEALTH_CHECK.timeout
    })
    if (!isPowerEpochStillValid(startEpoch)) {
      return 'unavailable'
    }
    return typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? 'alive' : 'failed'
  } catch (error) {
    if (!isPowerEpochStillValid(startEpoch)) {
      return 'unavailable'
    }
    return classifyCursorProbeError(error) === 'unavailable' ? 'unavailable' : 'failed'
  }
}

export async function probePoolNodeTwoRounds(
  poolNode: string,
  options?: TwoRoundProbeOptions
): Promise<PoolNodeProbeStatus> {
  const startEpoch = getSystemPowerEpoch()
  const stillValid = (): boolean =>
    isPowerEpochStillValid(startEpoch) && (!options?.shouldContinue || options.shouldContinue())
  if (!stillValid()) {
    return 'unavailable'
  }
  const first = await probePoolNodeOnce(poolNode)
  if (first !== 'failed') {
    return first
  }
  if (!stillValid()) {
    return 'unavailable'
  }
  await sleepUnref(LOST_PIN_REPROBE_DELAY_MS)
  if (!stillValid()) {
    return 'unavailable'
  }
  const second = await probePoolNodeOnce(poolNode)
  if (!stillValid()) {
    return 'unavailable'
  }
  if (second === 'failed') {
    options?.onConfirmedFailure?.(poolNode, Date.now())
  }
  return second
}

export type LoneDisconnectDiagOutcome =
  | 'skipped'
  | 'node-alive'
  | 'no-peer'
  | 'node-failed-peer-alive'
  | 'both-failed'

export interface LoneDisconnectDiagDeps {
  readonly poolNode: string
  readonly displayName: string
  readonly shouldContinue: () => boolean
  readonly pickBestPeer: () => Promise<string | undefined>
  readonly log: (message: string) => Promise<void>
  readonly onConfirmedNodeFailure: () => Promise<void>
  /** 实测 `node=alive` 或 `peer=failed` 免责并落盘后回调，供运行时秒级补刷台账消除 30m 误判盲窗。 */
  readonly onExonerated?: () => void
  readonly probeOnce?: (poolNode: string) => Promise<PoolNodeProbeStatus>
}

/**
 * 孤立单次业务断流后 1-shot 双探测诊断（零探针风暴，零误杀）：
 * - 先测当前在位节点 1 次：`alive` 仅排除持久宕机（不切换、不隔离）；
 * - 若 `failed` 再测 1 个最佳健康替补：`peer=alive` 实锤单节点故障并立即触发切走，`peer=failed` 说明本地/共用出口故障不切走、不隔离；
 * - 任意阶段返回 `unavailable` 或状态变更时静默跳过，绝不写误导诊断日志。
 */
export async function runLoneDisconnectDiagProbe(
  deps: LoneDisconnectDiagDeps
): Promise<LoneDisconnectDiagOutcome> {
  const probe = deps.probeOnce ?? probePoolNodeOnce
  if (!deps.shouldContinue()) {
    return 'skipped'
  }
  const nodeStatus = await probe(deps.poolNode)
  if (nodeStatus === 'unavailable' || !deps.shouldContinue()) {
    return 'skipped'
  }
  if (nodeStatus === 'alive') {
    await deps.log(`disconnect diag on ${deps.displayName}: node=alive peer=none`)
    deps.onExonerated?.()
    return 'node-alive'
  }
  const peer = await deps.pickBestPeer().catch(() => undefined)
  if (!deps.shouldContinue()) {
    return 'skipped'
  }
  if (!peer) {
    await deps.log(`disconnect diag on ${deps.displayName}: node=failed peer=none`)
    return 'no-peer'
  }
  const peerStatus = await probe(peer)
  if (peerStatus === 'unavailable' || !deps.shouldContinue()) {
    return 'skipped'
  }
  if (peerStatus === 'alive') {
    await deps.log(`disconnect diag on ${deps.displayName}: node=failed peer=alive`)
    await deps.onConfirmedNodeFailure()
    return 'node-failed-peer-alive'
  }
  await deps.log(`disconnect diag on ${deps.displayName}: node=failed peer=failed`)
  deps.onExonerated?.()
  return 'both-failed'
}

export interface GroupLoneDisconnectDiagDeps {
  readonly group: CursorDedicatedGroupName
  readonly poolNode: string
  readonly trackers: ReadonlyMap<CursorDedicatedGroupName, CursorPoolHealthTracker>
  readonly isBusy: () => boolean
  readonly isInLocalNetworkGrace: (nowMs: number) => boolean
  readonly pickReplacements: (
    group: CursorDedicatedGroupName,
    tracker: CursorPoolHealthTracker,
    allMembers: readonly string[],
    failedNode: string,
    nowMs: number
  ) => string[]
  readonly log: (message: string) => Promise<void>
  readonly onConfirmedNodeFailure: () => Promise<void>
  readonly onExonerated?: () => void
}

export async function probeLoneDisconnectForGroup(
  deps: GroupLoneDisconnectDiagDeps
): Promise<void> {
  const tracker = deps.trackers.get(deps.group)
  const shouldContinue = (): boolean =>
    Boolean(tracker) &&
    isSystemPowerReady() &&
    !deps.isInLocalNetworkGrace(Date.now()) &&
    !deps.isBusy() &&
    tracker?.snapshot().activeNode === deps.poolNode
  if (!tracker || !shouldContinue()) {
    return
  }
  await runLoneDisconnectDiagProbe({
    poolNode: deps.poolNode,
    displayName: originalNodeNameOf(deps.poolNode) ?? deps.poolNode,
    shouldContinue,
    pickBestPeer: async () => {
      const detail = await mihomoGroupDetail(deps.group)
      return detail.now === deps.poolNode
        ? deps.pickReplacements(deps.group, tracker, detail.all, deps.poolNode, Date.now())[0]
        : undefined
    },
    log: deps.log,
    onConfirmedNodeFailure: deps.onConfirmedNodeFailure,
    ...(deps.onExonerated ? { onExonerated: deps.onExonerated } : {})
  })
}

/** 收集其余兄弟 Cursor 专用组当前正在使用的池节点，供替补选择与孤立诊断避开兄弟占用席位。 */
export function collectSiblingOccupiedNodes(
  trackers: ReadonlyMap<CursorDedicatedGroupName, CursorPoolHealthTracker>,
  selfGroup: CursorDedicatedGroupName
): ReadonlySet<string> {
  const occupied = new Set<string>()
  for (const [otherGroup, otherTracker] of trackers) {
    const active = otherGroup !== selfGroup ? otherTracker.snapshot().activeNode : ''
    if (active) {
      occupied.add(active)
    }
  }
  return occupied
}
