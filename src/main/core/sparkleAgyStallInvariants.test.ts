// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置 / 生产证据，真实临时文件）· sparkleAgyFaultTimelineWorld（随机故障的时间线）· sparkleAgyStallInvariantsWorld（每一拍之后要成立的性质与路径覆盖计数）· seededProperty::createRandom
// [OUTPUT] agy 出口守卫的不变式断言：随机故障（卡死 / 失联 / 被拒 / 恢复 / 零星抖动）、随机的实战台账、随机的常驻与无头巡检、随机的拨号告警触发与进程重启，在每一拍之后都得成立的性质
// [POS] 回放只能钉死已知的事故；这里把「出口会怎样坏」交给固定 seed 的随机序列，守住不依赖具体故障形状的性质：
// 换出口从不超过限速、从不换到连不通或刚出过问题的节点、现测通过才采纳的落点当时一定健康、从不无证据地判卡死、无头进程从不动手、
// 判过的卡死跨重启还记得、状态落盘始终自洽，并且只要有一个从未出过问题的出口，卡死的 pin 总会在几拍之内被换掉。失败信息带 seed，可单独重放。

import assert from 'node:assert/strict'
import { after, describe, it, mock } from 'node:test'
import {
  ESCAPE,
  FAULTABLE,
  createFaultTimeline,
  watchSelection,
  type Fault
} from './sparkleAgyFaultTimelineWorld'
import { AGY_DUTY_TICK_MS } from './sparkleAgyProbeCore'
import {
  HOUR_MS,
  MINUTE_MS,
  NOW,
  restartProbe,
  runDialFailureRevive,
  runDueDuty,
  runResidentDuty,
  useAgyRig,
  world
} from './sparkleAgyProbeRig'
import { seedTenuredPin } from './sparkleAgyProbeScenes'
import {
  avoidedOnDisk,
  checkExposure,
  checkGuardSwitch,
  checkSettled,
  checkStateAfterStep,
  coverage,
  guardSwitchesSince,
  type Run,
  type Step
} from './sparkleAgyStallInvariantsWorld'
import { createRandom } from './seededProperty'

const agy = useAgyRig()

const RUNS = 12
const FAULT_STEPS = 40
const QUIET_STEPS = 12
const RESTART_CHANCE = 0.08
const DIAL_TRIGGER_CHANCE = 0.25
const RESIDENT_CHANCE = 0.85
const BLIP_CHANCE = 0.12
/** 开局时实战台账里记着某个会出问题的节点放行过的概率：守卫要有被放行过的节点可接手，才走得到「直接接手」那条路。 */
const PROVEN_AT_START_CHANCE = 0.5
/**
 * 刚换上的新出口紧接着也出问题的概率：守卫只落在现测通过的出口上，新出口只会因为之后新出的故障失效，
 * 要凑出「节点接连失效、触到限速」的情形，只能靠这个概率造（0.5 时 12 个 seed 一次限速都碰不到）。
 */
const CASCADE_CHANCE = 0.8
/** 零星抖动之间至少隔这么久：健康出口上的失败稀稀拉拉，凑不出持续的卡死。 */
const MIN_BLIP_GAP_MS = 5 * MINUTE_MS

/**
 * 一拍开头随机的故障变动：只动会出问题的节点，从不出问题的出口不动。
 * 刚换上的新出口有很大概率紧接着也出问题（`CASCADE_CHANCE`）：一场故障里节点接连失效，是限速与隔离要扛的情形。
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
  if (
    pin !== run.pinAtLastStart &&
    pin !== undefined &&
    pin !== ESCAPE &&
    random.chance(CASCADE_CHANCE)
  ) {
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

async function playStep(run: Run, index: number): Promise<void> {
  const { random, timeline } = run
  const startMs = Date.now()
  if (index > 0 && random.chance(RESTART_CHANCE)) {
    restartProbe()
    run.epoch++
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

  const fresh = guardSwitchesSince(logIndex, run.epoch)
  fresh.forEach((action) => checkGuardSwitch(run, step, action))
  checkStateAfterStep(run, step, fresh)
  checkExposure(run, step, logIndex)
  run.pinsAtStepEnd.push(world.selection)
  run.guardActionsAtStepEnd.push(fresh.length)
  if (Date.now() < startMs + AGY_DUTY_TICK_MS) {
    mock.timers.tick(startMs + AGY_DUTY_TICK_MS - Date.now())
  }
}

/** 开局的实战台账：随机几个会出问题的节点被真实 agy 请求放行过（距今 1~20 小时，都在 24 小时有效期内）。 */
function randomProofsAtStart(run: Run): Record<string, number> {
  const { random } = run
  return Object.fromEntries(
    FAULTABLE.filter(() => random.chance(PROVEN_AT_START_CHANCE)).map((node) => [
      node,
      NOW - random.int(1, 20) * HOUR_MS
    ])
  )
}

async function runSeed(seed: number): Promise<string[]> {
  const run: Run = {
    random: createRandom(seed),
    timeline: createFaultTimeline(),
    violations: [],
    guardSwitches: [],
    subscription: new Set(world.profileProxies.map((proxy) => String(proxy.name))),
    epoch: 0,
    lastBlipMs: Number.NEGATIVE_INFINITY,
    pinAtLastStart: world.selection,
    stalledResidentTicks: 0,
    stalledEpisodeLimited: false,
    pinsAtStepEnd: [],
    guardActionsAtStepEnd: []
  }
  const stopWatching = watchSelection((node, atMs) => run.timeline.recordPin(node, atMs))
  try {
    seedTenuredPin({ proofs: randomProofsAtStart(run) })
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
    const { switchesByBasis } = coverage
    assert.ok(coverage.stallSwitches >= 10, `stall switches: ${coverage.stallSwitches}`)
    assert.ok(coverage.unreachableSwitches >= 1, `unreachable: ${coverage.unreachableSwitches}`)
    assert.ok(switchesByBasis.proven >= 1, `proven takeovers: ${switchesByBasis.proven}`)
    assert.ok(switchesByBasis.verified >= 1, `verified takeovers: ${switchesByBasis.verified}`)
    assert.ok(
      switchesByBasis['last-resort'] >= 1,
      `last resorts: ${switchesByBasis['last-resort']}`
    )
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
