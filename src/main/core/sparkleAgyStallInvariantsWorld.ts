// [INPUT] dedicatedLivenessCore::LIVENESS_QUARANTINE_MS/LIVENESS_SWITCH_LIMIT/LIVENESS_SWITCH_WINDOW_MS (POS: 专用组存活层共用规则) ·
//         sparkleAgyFaultTimelineWorld::FaultTimeline (POS: 随机故障序列的时间线夹具) ·
//         sparkleAgyLogLines::parsePinChangeLog/AgyAdmissionBasis (POS: agy 出口换节点与守卫告警的日志行) ·
//         sparkleAgyProbeRig::world/readState/persistedPin (POS: sparkleAgyProbe 行为测试的装配与读写助手) ·
//         sparkleAgyReputation::AGY_REJECTION_MEMORY_MS/AGY_STALL_MEMORY_MS (POS: agy 节点声誉) ·
//         seededProperty::Random (POS: 固定 seed 的随机源)
// [OUTPUT] coverage · GuardSwitch · Run · Step · avoidedOnDisk · guardSwitchesSince · checkGuardSwitch · checkStateAfterStep · checkExposure · checkSettled
// [POS] 出口守卫随机故障序列的性质检查（`sparkleAgyStallInvariants.test.ts` 的断言部分）：一次换出口、一拍之后的落盘与选择、
// 卡死的 pin 能待多久、故障恢复之后是否站稳，各自该满足什么，违反就往 `Run.violations` 记一条带拍号的信息；
// `coverage` 数各条路径被走到的次数，随机序列一旦不再覆盖它们，性质就成了空转。仅供测试使用。

import {
  LIVENESS_QUARANTINE_MS,
  LIVENESS_SWITCH_LIMIT,
  LIVENESS_SWITCH_WINDOW_MS
} from './dedicatedLivenessCore'
import type { FaultTimeline } from './sparkleAgyFaultTimelineWorld'
import { parsePinChangeLog, type AgyAdmissionBasis } from './sparkleAgyLogLines'
import { persistedPin, readState, world } from './sparkleAgyProbeRig'
import { AGY_REJECTION_MEMORY_MS, AGY_STALL_MEMORY_MS } from './sparkleAgyReputation'
import type { Random } from './seededProperty'

/** 卡死的 pin 在连续这么多个常驻拍之后必须已经被换掉（实测从起头到判出只要 2 拍左右，留了余量）。 */
const MAX_STALLED_RESIDENT_TICKS = 4
/** 最后这几拍里故障已全部恢复：pin 必须站稳，守卫不再动手。 */
const SETTLED_STEPS = 4
/** 判定卡死时，往前这么久之内 pin 必须真的在失败。 */
const STALL_LOOKBACK_MS = 180_000
const STALL_CAUSE = 'stalling real requests'

/** 各条路径在全部 seed 里被走到的次数：随机序列一旦不再覆盖它们，性质就成了空转，必须报出来。 */
export const coverage = {
  seeds: 0,
  stallSwitches: 0,
  unreachableSwitches: 0,
  switchesByBasis: { proven: 0, verified: 0, 'last-resort': 0 } satisfies Record<
    AgyAdmissionBasis,
    number
  >,
  headlessWhileFailing: 0,
  limiterBlocked: 0,
  restarts: 0
}

export interface GuardSwitch {
  at: number
  /** 做出这次换出口的进程实例（`Run.epoch`）。 */
  epoch: number
  from: string
  to: string
  cause: string
  basis: AgyAdmissionBasis
}

/** 一个 seed 从头到尾积累的事实。 */
export interface Run {
  random: Random
  timeline: FaultTimeline
  violations: string[]
  guardSwitches: GuardSwitch[]
  subscription: ReadonlySet<string>
  /**
   * 被测进程实例的序号，每次重启加一：限速与隔离只记在进程内，重启之后清零；只有落盘的记忆跨得过重启。
   * 按序号而不是时间判断「同一个进程」：带验证的换出口可以恰好在下一拍开头才完成，时间戳会与重启时刻相同。
   */
  epoch: number
  lastBlipMs: number
  pinAtLastStart: string | undefined
  stalledResidentTicks: number
  stalledEpisodeLimited: boolean
  pinsAtStepEnd: Array<string | undefined>
  guardActionsAtStepEnd: number[]
}

/** 一拍开始时的快照。 */
export interface Step {
  label: string
  resident: boolean
  pinAtStart: string | undefined
  /** 磁盘上此刻仍有效的负面记忆：被拒与卡死过的节点。 */
  avoidedAtStart: ReadonlySet<string>
}

export function avoidedOnDisk(nowMs: number): Set<string> {
  const state = readState() ?? {}
  const live = (memory: unknown, retentionMs: number): string[] =>
    Object.entries((memory ?? {}) as Record<string, number>)
      .filter(([, at]) => nowMs - at < retentionMs)
      .map(([name]) => name)
  return new Set([
    ...live(state.stalls, AGY_STALL_MEMORY_MS),
    ...live(state.rejections, AGY_REJECTION_MEMORY_MS)
  ])
}

export function guardSwitchesSince(logIndex: number, epoch: number): GuardSwitch[] {
  const found: GuardSwitch[] = []
  for (let index = logIndex; index < world.logs.length; index++) {
    const change = parsePinChangeLog(world.logs[index])
    if (change?.source === 'guard') {
      found.push({
        at: world.logTimes[index],
        epoch,
        from: change.from,
        cause: change.cause,
        to: change.to,
        basis: change.basis
      })
    }
  }
  return found
}

/**
 * 守卫的每一次换出口：不超限速、不落在连不通或刚出过问题的节点上、判卡死时 pin 真的在失败、只有常驻进程判卡死，
 * 以及采纳依据说得通：现测通过才采纳的落点，在换出口的那一刻必然是健康的。
 */
export function checkGuardSwitch(run: Run, step: Step, action: GuardSwitch): void {
  const { violations, guardSwitches, timeline } = run
  const sameProcess = guardSwitches.filter((item) => item.epoch === run.epoch)
  const recent = [...sameProcess, action].filter(
    (item) => action.at - item.at < LIVENESS_SWITCH_WINDOW_MS
  )
  if (recent.length > LIVENESS_SWITCH_LIMIT) {
    violations.push(`${step.label}: ${recent.length} guard switches within 30 min`)
  }
  const landingFault = timeline.faultAt(action.to, action.at)
  if (landingFault === 'dead') {
    violations.push(`${step.label}: switched onto the unreachable node ${action.to}`)
  }
  if (action.basis === 'verified' && landingFault !== 'healthy') {
    violations.push(`${step.label}: ${action.to} was verified while it is ${landingFault}`)
  }
  const quarantined = sameProcess
    .filter((item) => action.at - item.at < LIVENESS_QUARANTINE_MS)
    .map((item) => item.from)
  // 守卫自己刚判过卡死的出口，两小时内不能再回去：不论中间进程重启过没有。
  const stalledByGuard = guardSwitches
    .filter((item) => item.cause === STALL_CAUSE && action.at - item.at < AGY_STALL_MEMORY_MS)
    .map((item) => item.from)
  if (
    step.avoidedAtStart.has(action.to) ||
    quarantined.includes(action.to) ||
    stalledByGuard.includes(action.to)
  ) {
    violations.push(`${step.label}: switched onto the avoided node ${action.to}`)
  }

  if (action.cause === STALL_CAUSE) {
    const wasFailing = Array.from({ length: STALL_LOOKBACK_MS / 30_000 + 1 }, (_, index) => {
      const at = action.at - index * 30_000
      return timeline.pinAt(at) === action.from && timeline.isFailing(action.from, at)
    }).some(Boolean)
    if (!wasFailing) {
      violations.push(`${step.label}: judged ${action.from} stalling without it failing`)
    }
    if (!step.resident) {
      violations.push(`${step.label}: the headless process judged a stall`)
    }
  } else if (action.cause === 'unreachable') {
    if (timeline.faultAt(action.from, action.at) !== 'dead') {
      violations.push(`${step.label}: judged ${action.from} unreachable while it is reachable`)
    }
  } else {
    violations.push(`${step.label}: judged degraded without any dial failure`)
  }
  guardSwitches.push(action)
  coverage[action.cause === STALL_CAUSE ? 'stallSwitches' : 'unreachableSwitches']++
  coverage.switchesByBasis[action.basis]++
}

/** 一拍之后的落盘与选择：判过卡死的出口已落盘、pin 没落在负面记忆里、落盘的 pin 与组选择一致、记忆只含订阅里的节点。 */
export function checkStateAfterStep(run: Run, step: Step, fresh: readonly GuardSwitch[]): void {
  const { violations } = run
  const selection = world.selection
  const nowMs = Date.now()
  const persisted = persistedPin()?.name
  const state = readState()

  const stalls = (state?.stalls ?? {}) as Record<string, number>
  for (const action of fresh.filter((item) => item.cause === STALL_CAUSE)) {
    if (!(action.from in stalls)) {
      violations.push(`${step.label}: ${action.from} was judged stalling but is not on disk`)
    }
  }
  // 任何路径（守卫、修复、升级）都不能把 pin 落在这一拍开始时就在负面记忆里的节点上：有从不出问题的出口时，没有理由这么做。
  if (selection !== step.pinAtStart && selection && step.avoidedAtStart.has(selection)) {
    violations.push(`${step.label}: the pin moved onto the avoided node ${selection}`)
  }
  if (persisted !== selection) {
    violations.push(`${step.label}: persisted pin ${persisted} differs from ${selection}`)
  }
  if (!selection || !world.members.includes(selection)) {
    violations.push(`${step.label}: group selection ${selection} is not a member`)
  }
  for (const key of ['stalls', 'rejections', 'proofs'] as const) {
    for (const [name, at] of Object.entries((state?.[key] ?? {}) as Record<string, number>)) {
      if (!run.subscription.has(name) || at > nowMs) {
        violations.push(`${step.label}: state.${key} holds ${name}@${at}`)
      }
    }
  }
}

/** 卡死（或失联）的 pin 不能一直留着：有从不出问题的出口、守卫没被限速拦住时，几个常驻拍内必须换掉。 */
export function checkExposure(run: Run, step: Step, logIndex: number): void {
  const nowMs = Date.now()
  const pin = world.selection
  const failing = pin !== undefined && run.timeline.isFailing(pin, nowMs)
  if (failing && !step.resident) {
    coverage.headlessWhileFailing++
  }
  if (world.logs.slice(logIndex).some((line) => line.includes('switches already happened'))) {
    coverage.limiterBlocked++
  }
  if (!failing || pin !== step.pinAtStart) {
    run.stalledResidentTicks = 0
    run.stalledEpisodeLimited = false
    return
  }
  run.stalledResidentTicks += step.resident ? 1 : 0
  run.stalledEpisodeLimited ||=
    run.guardSwitches.filter((item) => nowMs - item.at < LIVENESS_SWITCH_WINDOW_MS).length >=
    LIVENESS_SWITCH_LIMIT
  if (run.stalledResidentTicks > MAX_STALLED_RESIDENT_TICKS && !run.stalledEpisodeLimited) {
    run.violations.push(
      `${step.label}: ${pin} has been failing for ${run.stalledResidentTicks} resident ticks`
    )
  }
}

/** 故障全部恢复之后：pin 站稳，守卫不再动手。 */
export function checkSettled(run: Run): void {
  const settled = run.pinsAtStepEnd.slice(-SETTLED_STEPS)
  if (new Set(settled).size !== 1) {
    run.violations.push(`the pin kept moving after every fault healed: ${settled.join(' → ')}`)
  }
  if (run.guardActionsAtStepEnd.slice(-SETTLED_STEPS).some((count) => count > 0)) {
    run.violations.push('the guard kept acting after every fault healed')
  }
}
