// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置 / 生产证据，真实临时文件）· sparkleAgyFaultTimelineWorld（随机故障的时间线）· sparkleAgyLogLines::parsePinChangeLog（读守卫的决定）· seededProperty::createRandom · dedicatedLivenessCore 的限速与隔离常量 · 各记忆保留时长
// [OUTPUT] agy 出口守卫的不变式断言：随机故障（卡死 / 失联 / 被拒 / 恢复 / 零星抖动）、随机的常驻与无头巡检、随机的拨号告警触发与进程重启，在每一拍之后都得成立的性质
// [POS] 回放只能钉死已知的事故；这里把「出口会怎样坏」交给固定 seed 的随机序列，守住不依赖具体故障形状的性质：
// 换出口从不超过限速、从不换到连不通或刚出过问题的节点、从不无证据地判卡死、无头进程从不动手、判过的卡死跨重启还记得、状态落盘始终自洽，
// 并且只要有一个从未出过问题的出口，卡死的 pin 总会在几拍之内被换掉。失败信息带 seed，可单独重放。

import assert from 'node:assert/strict'
import { after, describe, it, mock } from 'node:test'
import {
  LIVENESS_QUARANTINE_MS,
  LIVENESS_SWITCH_LIMIT,
  LIVENESS_SWITCH_WINDOW_MS
} from './dedicatedLivenessCore'
import {
  ESCAPE,
  FAULTABLE,
  createFaultTimeline,
  watchSelection,
  type Fault,
  type FaultTimeline
} from './sparkleAgyFaultTimelineWorld'
import { parsePinChangeLog } from './sparkleAgyLogLines'
import { AGY_DUTY_TICK_MS } from './sparkleAgyProbeCore'
import {
  MINUTE_MS,
  NOW,
  persistedPin,
  readState,
  restartProbe,
  runDialFailureRevive,
  runDueDuty,
  runResidentDuty,
  useAgyRig,
  world
} from './sparkleAgyProbeRig'
import { seedTenuredPin } from './sparkleAgyProbeScenes'
import { AGY_REJECTION_MEMORY_MS, AGY_STALL_MEMORY_MS } from './sparkleAgyReputation'
import { createRandom, type Random } from './seededProperty'

const agy = useAgyRig()

const RUNS = 12
const FAULT_STEPS = 40
const QUIET_STEPS = 12
const RESTART_CHANCE = 0.08
const DIAL_TRIGGER_CHANCE = 0.25
const RESIDENT_CHANCE = 0.85
const BLIP_CHANCE = 0.12
/** 零星抖动之间至少隔这么久：健康出口上的失败稀稀拉拉，凑不出持续的卡死。 */
const MIN_BLIP_GAP_MS = 5 * MINUTE_MS
/** 卡死的 pin 在连续这么多个常驻拍之后必须已经被换掉（实测从起头到判出只要 2 拍左右，留了余量）。 */
const MAX_STALLED_RESIDENT_TICKS = 4
/** 最后这几拍里故障已全部恢复：pin 必须站稳，守卫不再动手。 */
const SETTLED_STEPS = 4
/** 判定卡死时，往前这么久之内 pin 必须真的在失败。 */
const STALL_LOOKBACK_MS = 180_000
const STALL_CAUSE = 'stalling real requests'

/** 各条路径在全部 seed 里被走到的次数：随机序列一旦不再覆盖它们，性质就成了空转，必须报出来。 */
const coverage = {
  seeds: 0,
  stallSwitches: 0,
  unreachableSwitches: 0,
  headlessWhileFailing: 0,
  limiterBlocked: 0,
  restarts: 0
}

interface GuardSwitch {
  at: number
  from: string
  to: string
  cause: string
}

/** 一个 seed 从头到尾积累的事实。 */
interface Run {
  random: Random
  timeline: FaultTimeline
  violations: string[]
  guardSwitches: GuardSwitch[]
  subscription: ReadonlySet<string>
  /** 被测进程实例的起点：限速与隔离只记在进程内，重启之后清零；只有落盘的记忆跨得过重启。 */
  epochStartMs: number
  lastBlipMs: number
  pinAtLastStart: string | undefined
  stalledResidentTicks: number
  stalledEpisodeLimited: boolean
  pinsAtStepEnd: Array<string | undefined>
  guardActionsAtStepEnd: number[]
}

/** 一拍开始时的快照。 */
interface Step {
  label: string
  resident: boolean
  pinAtStart: string | undefined
  /** 磁盘上此刻仍有效的负面记忆：被拒与卡死过的节点。 */
  avoidedAtStart: ReadonlySet<string>
}

function avoidedOnDisk(nowMs: number): Set<string> {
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

/**
 * 一拍开头随机的故障变动：只动会出问题的节点，从不出问题的出口不动。
 * 刚换上的新出口有一定概率紧接着也出问题：一场故障里节点接连失效，是限速与隔离要扛的情形。
 */
function injectFaults(run: Run, index: number, startMs: number): void {
  const { random, timeline } = run
  const pin = world.selection
  if (index >= FAULT_STEPS) {
    if (index === FAULT_STEPS) {
      FAULTABLE.forEach((node) => timeline.setFault(node, 'healthy', startMs))
    }
    return
  }
  if (pin !== run.pinAtLastStart && pin !== undefined && pin !== ESCAPE && random.chance(0.5)) {
    timeline.setFault(pin, random.pick<Fault>(['stalling', 'dead']), startMs)
  }
  if (random.chance(0.3)) {
    const node = random.pick(FAULTABLE)
    timeline.setFault(
      node,
      random.pick<Fault>(['healthy', 'stalling', 'stalling', 'dead', 'rejected']),
      startMs
    )
  }
  if (random.chance(BLIP_CHANCE) && startMs - run.lastBlipMs >= MIN_BLIP_GAP_MS) {
    run.lastBlipMs = startMs + random.int(0, AGY_DUTY_TICK_MS - 1)
    timeline.addBlip(run.lastBlipMs)
  }
}

function guardSwitchesSince(logIndex: number): GuardSwitch[] {
  const found: GuardSwitch[] = []
  for (let index = logIndex; index < world.logs.length; index++) {
    const change = parsePinChangeLog(world.logs[index])
    if (change?.source === 'guard' && change.cause) {
      found.push({
        at: world.logTimes[index],
        from: change.from,
        cause: change.cause,
        to: change.to
      })
    }
  }
  return found
}

/** 守卫的每一次换出口：不超限速、不落在连不通或刚出过问题的节点上、判卡死时 pin 真的在失败、只有常驻进程判卡死。 */
function checkGuardSwitch(run: Run, step: Step, action: GuardSwitch): void {
  const { violations, guardSwitches, timeline } = run
  const sameProcess = guardSwitches.filter((item) => item.at >= run.epochStartMs)
  const recent = [...sameProcess, action].filter(
    (item) => action.at - item.at < LIVENESS_SWITCH_WINDOW_MS
  )
  if (recent.length > LIVENESS_SWITCH_LIMIT) {
    violations.push(`${step.label}: ${recent.length} guard switches within 30 min`)
  }
  if (timeline.faultAt(action.to, action.at) === 'dead') {
    violations.push(`${step.label}: switched onto the unreachable node ${action.to}`)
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
}

/** 一拍之后的落盘与选择：判过卡死的出口已落盘、pin 没落在负面记忆里、落盘的 pin 与组选择一致、记忆只含订阅里的节点。 */
function checkStateAfterStep(run: Run, step: Step, fresh: readonly GuardSwitch[]): void {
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
  for (const key of ['stalls', 'rejections'] as const) {
    for (const [name, at] of Object.entries((state?.[key] ?? {}) as Record<string, number>)) {
      if (!run.subscription.has(name) || at > nowMs) {
        violations.push(`${step.label}: state.${key} holds ${name}@${at}`)
      }
    }
  }
}

/** 卡死（或失联）的 pin 不能一直留着：有从不出问题的出口、守卫没被限速拦住时，几个常驻拍内必须换掉。 */
function checkExposure(run: Run, step: Step, logIndex: number): void {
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

async function playStep(run: Run, index: number): Promise<void> {
  const { random, timeline } = run
  const startMs = Date.now()
  if (index > 0 && random.chance(RESTART_CHANCE)) {
    restartProbe()
    run.epochStartMs = startMs
    coverage.restarts++
  }
  injectFaults(run, index, startMs)
  run.pinAtLastStart = world.selection
  timeline.applyToWorld(startMs)

  const resident = random.chance(RESIDENT_CHANCE)
  const step: Step = {
    label: `step ${index} (${resident ? 'resident' : 'headless'})`,
    resident,
    pinAtStart: world.selection,
    avoidedAtStart: avoidedOnDisk(startMs)
  }
  const logIndex = world.logs.length
  // 拨号告警触发的核实与巡检谁先谁后都有可能。
  const dialTrigger = random.chance(DIAL_TRIGGER_CHANCE)
  const dialFirst = random.chance(0.5)
  if (dialTrigger && dialFirst) {
    await runDialFailureRevive(agy())
  }
  await (resident ? runResidentDuty(agy()) : runDueDuty(agy()))
  if (dialTrigger && !dialFirst) {
    await runDialFailureRevive(agy())
  }

  const fresh = guardSwitchesSince(logIndex)
  fresh.forEach((action) => checkGuardSwitch(run, step, action))
  checkStateAfterStep(run, step, fresh)
  checkExposure(run, step, logIndex)
  run.pinsAtStepEnd.push(world.selection)
  run.guardActionsAtStepEnd.push(fresh.length)
  if (Date.now() < startMs + AGY_DUTY_TICK_MS) {
    mock.timers.tick(startMs + AGY_DUTY_TICK_MS - Date.now())
  }
}

/** 故障全部恢复之后：pin 站稳，守卫不再动手。 */
function checkSettled(run: Run): void {
  const settled = run.pinsAtStepEnd.slice(-SETTLED_STEPS)
  if (new Set(settled).size !== 1) {
    run.violations.push(`the pin kept moving after every fault healed: ${settled.join(' → ')}`)
  }
  if (run.guardActionsAtStepEnd.slice(-SETTLED_STEPS).some((count) => count > 0)) {
    run.violations.push('the guard kept acting after every fault healed')
  }
}

async function runSeed(seed: number): Promise<string[]> {
  const run: Run = {
    random: createRandom(seed),
    timeline: createFaultTimeline(),
    violations: [],
    guardSwitches: [],
    subscription: new Set(world.profileProxies.map((proxy) => String(proxy.name))),
    epochStartMs: Number.NEGATIVE_INFINITY,
    lastBlipMs: Number.NEGATIVE_INFINITY,
    pinAtLastStart: world.selection,
    stalledResidentTicks: 0,
    stalledEpisodeLimited: false,
    pinsAtStepEnd: [],
    guardActionsAtStepEnd: []
  }
  const stopWatching = watchSelection((node, atMs) => run.timeline.recordPin(node, atMs))
  try {
    seedTenuredPin()
    run.timeline.recordPin('台湾-1', NOW - 20 * MINUTE_MS)
    world.evidenceAt = run.timeline.evidenceAt
    for (let index = 0; index < FAULT_STEPS + QUIET_STEPS; index++) {
      await playStep(run, index)
    }
    checkSettled(run)
  } finally {
    stopWatching()
  }
  coverage.seeds++
  return run.violations
}

describe('出口守卫的不变式（随机故障序列，固定 seed）', () => {
  after(() => {
    // 只挑了其中几个 seed 跑（调试单个 seed）时，覆盖本来就不全。
    if (coverage.seeds < RUNS) {
      return
    }
    assert.ok(coverage.stallSwitches >= 10, `stall switches: ${coverage.stallSwitches}`)
    assert.ok(coverage.unreachableSwitches >= 1, `unreachable: ${coverage.unreachableSwitches}`)
    assert.ok(coverage.headlessWhileFailing >= 1, `headless: ${coverage.headlessWhileFailing}`)
    assert.ok(coverage.limiterBlocked >= 1, `limiter hits: ${coverage.limiterBlocked}`)
    assert.ok(coverage.restarts >= 5, `restarts: ${coverage.restarts}`)
  })

  for (let seed = 1; seed <= RUNS; seed++) {
    it(`seed ${seed}`, async () => {
      assert.deepEqual(await runSeed(seed), [])
    })
  }
})
