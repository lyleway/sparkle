// [INPUT] cursorProxyGroup::GEMINI_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         dedicatedLivenessCore::LIVENESS_*/createLogGate/createQuarantine/createSwitchLimiter/isExitDegraded (POS: 专用组存活层共用规则) ·
//         livenessWalkCore::findFirstAlive (POS: 按给定顺序找第一个活着的节点的纯编排) ·
//         ownedPins::createOwnedPins (POS: 自己固定的节点的归属与到期释放) ·
//         tcpDialFailureCore::TcpDialFailureWatch (POS: 内核「TCP 拨号失败」告警的纯解析与按组观察) ·
//         utils/bestEffortLog::bestEffortLog · utils/errorMessage::describeError
// [OUTPUT] createGeminiExitRotation · GeminiExitRotation · GeminiExitRotationDeps · RotationGroup · RotationOutcome
// [POS] `gemini专用` 的降级轮换：出口单点拨测连得通、真实流量却大面积失败（对真实目标的选择性故障）时，
// fallback 会一直选着它——内核只看存活标记，而存活标记是通用地址的拨测给的。这里把组固定到顺位里下一个连得通的成员，
// 保留一个隔离期后交还给内核，由内核按成员顺序重新选；被换下的出口在隔离期内不再当候选，换出口的次数有限频。
// 只做固定、不断连接：在途连接自然结束，新连接走新出口。读写内核的动作经 deps 注入，可脱离内核单测。
// 用户自己固定的节点不动：只有自己固定的节点（ownedPins 记着）才允许再次改选。
// 失败条数只算当前出口上岗以来的：出口换了（含内核因节点失联而顺延）之前的失败属于旧出口，不能算到新出口头上。

import { bestEffortLog } from '../utils/bestEffortLog'
import { describeError } from '../utils/errorMessage'
import { GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import {
  LIVENESS_CONCURRENCY,
  LIVENESS_LOG_INTERVAL_MS,
  LIVENESS_QUARANTINE_MS,
  LIVENESS_SWITCH_LIMIT,
  LIVENESS_SWITCH_WINDOW_MS,
  createLogGate,
  createQuarantine,
  createSwitchLimiter,
  isExitDegraded
} from './dedicatedLivenessCore'
import { findFirstAlive } from './livenessWalkCore'
import { createOwnedPins } from './ownedPins'
import type { TcpDialFailureWatch } from './tcpDialFailureCore'

const LOG_TAG = '[SparkleGeminiLiveness]'

export interface RotationGroup {
  /** 内核当前实际使用的节点（固定有效时即固定节点）。 */
  now: string
  fixed?: string
  /** 成员顺序即 fallback 的优先级。 */
  all: readonly string[]
}

export interface GeminiExitRotationDeps {
  /** 组不存在（开关关闭或尚未生成）时返回 undefined。 */
  loadGroup: () => Promise<RotationGroup | undefined>
  /** 把组固定到指定节点；失败抛出。 */
  pinNode: (node: string) => Promise<void>
  unpinNode: () => Promise<void>
  /** 其它 Sparkle 自动机制（如带宽守护）设的托管固定；识别后允许降级轮换接管。 */
  externalOwnPin?: () => string | undefined
  /** 降级轮换接管后清除外部托管固定归属。 */
  clearExternalOwnPin?: () => void
  /** 本组上拨号失败的旁证：真实流量是否正在当前出口上大面积失败。 */
  failures: Pick<TcpDialFailureWatch, 'recentFailures'>
  now: () => number
  /** 延时执行并返回取消函数。 */
  schedule: (task: () => void, delayMs: number) => () => void
  log: (line: string) => Promise<void>
}

/**
 * - `no-group`：组不存在，没有可轮换的对象；
 * - `not-degraded`：当前出口上岗以来的失败不够多，不是出口的问题，什么都不动；
 * - `user-pinned`：用户固定了节点，不动；
 * - `current-unreachable`：当前出口已经连不通，存活标记纠正后内核自己会顺延，不归轮换管；
 * - `rate-limited`：窗口内轮换的次数已用完；
 * - `no-candidate`：没有连得通的候选（常见于整网故障），留在原出口；
 * - `switch-failed`：找到了连得通的候选，但控制器没能固定过去；
 * - `switched`：已固定到连得通的下一个成员。
 */
export type RotationOutcome =
  | 'no-group'
  | 'not-degraded'
  | 'user-pinned'
  | 'current-unreachable'
  | 'rate-limited'
  | 'no-candidate'
  | 'switch-failed'
  | 'switched'

export interface GeminiExitRotation {
  /**
   * 核实当前出口是否「连得通却在大面积失败」，是就轮换到另一个连得通的成员；
   * `isAlive` 是单点拨测，自己吞掉探测错误并给出布尔结论。
   */
  rotate: (isAlive: (node: string) => Promise<boolean>) => Promise<RotationOutcome>
}

export function createGeminiExitRotation(deps: GeminiExitRotationDeps): GeminiExitRotation {
  const writeLog = bestEffortLog(deps.log)
  const limiter = createSwitchLimiter(LIVENESS_SWITCH_LIMIT, LIVENESS_SWITCH_WINDOW_MS)
  const quarantine = createQuarantine(LIVENESS_QUARANTINE_MS)
  // 持续的故障每个冷却期都会得出同一个结论：同一结论的日志只在间隔内写一次。
  const logGate = createLogGate(LIVENESS_LOG_INTERVAL_MS)
  let queue: Promise<unknown> = Promise.resolve()
  let exit: { node: string; sinceMs: number } | undefined

  /** 轮换与到期释放共用一条串行队列：同一时刻只有一个任务在读写分组。 */
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task)
    queue = run.catch(() => undefined)
    return run
  }

  const pins = createOwnedPins({
    loadFixed: async () => (await deps.loadGroup())?.fixed,
    unpin: deps.unpinNode,
    schedule: deps.schedule,
    enqueue: (task) => serialize(task).catch(() => undefined),
    log: writeLog,
    logTag: LOG_TAG,
    holdMs: LIVENESS_QUARANTINE_MS
  })

  async function warnOnce(outcome: RotationOutcome, detail: string): Promise<void> {
    if (logGate.allow(outcome, deps.now())) {
      await writeLog(`${LOG_TAG}: WARN ${detail}\n`)
    }
  }

  /** 当前出口上岗的时间：第一次看到某个节点在用时起算，节点变了就重新计时。 */
  function sinceOf(node: string, nowMs: number): number {
    if (exit === undefined || exit.node !== node) {
      exit = { node, sinceMs: nowMs }
    }
    return exit.sinceMs
  }

  async function rotateNow(isAlive: (node: string) => Promise<boolean>): Promise<RotationOutcome> {
    const group = await deps.loadGroup()
    if (!group) {
      return 'no-group'
    }
    const current = group.now
    const nowMs = deps.now()
    if (!isExitDegraded(deps.failures, nowMs, sinceOf(current, nowMs))) {
      return 'not-degraded'
    }
    const ownedPin = pins.ownerOf(GEMINI_DEDICATED_GROUP_NAME) ?? deps.externalOwnPin?.()
    if (group.fixed && group.fixed !== ownedPin) {
      await warnOnce(
        'user-pinned',
        `exit ${current} failing real traffic, but the group is pinned to ${group.fixed}; keep it`
      )
      return 'user-pinned'
    }
    if (!(await isAlive(current))) {
      return 'current-unreachable'
    }
    if (!limiter.canSwitch(nowMs)) {
      await warnOnce(
        'rate-limited',
        `exit ${current} failing real traffic, but ${LIVENESS_SWITCH_LIMIT} rotations already happened within ${LIVENESS_SWITCH_WINDOW_MS / 60_000}min; keep it`
      )
      return 'rate-limited'
    }

    const candidates = group.all.filter((node) => node !== current && !quarantine.has(node, nowMs))
    const walk = await findFirstAlive(candidates, isAlive, LIVENESS_CONCURRENCY)
    if (walk.alive === undefined) {
      await warnOnce(
        'no-candidate',
        `exit ${current} failing real traffic, none of ${walk.tested} candidate(s) reachable; keep it`
      )
      return 'no-candidate'
    }
    try {
      await deps.pinNode(walk.alive)
    } catch (error) {
      await warnOnce(
        'switch-failed',
        `rotating from ${current} to ${walk.alive} failed err=${describeError(error)}; keep it`
      )
      return 'switch-failed'
    }

    const switchedAtMs = deps.now()
    deps.clearExternalOwnPin?.()
    limiter.record(switchedAtMs)
    quarantine.add(current, switchedAtMs)
    pins.hold(GEMINI_DEDICATED_GROUP_NAME, walk.alive)
    exit = { node: walk.alive, sinceMs: switchedAtMs }
    await writeLog(
      `${LOG_TAG}: exit ${current} failing real traffic, rotated to ${walk.alive} (tested ${walk.tested}); the group goes back to the kernel after ${LIVENESS_QUARANTINE_MS / 60_000}min\n`
    )
    return 'switched'
  }

  return { rotate: (isAlive) => serialize(() => rotateNow(isAlive)) }
}
