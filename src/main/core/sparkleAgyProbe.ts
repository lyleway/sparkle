// [INPUT] 当前订阅节点 · 巡检状态（sparkleAgyState）· 生产证据（sparkleAgyEvidence）· pin 复测（sparkleAgyPinCheck）· 修复扫描（sparkleAgyRepair）· 首选地区升级（sparkleAgyUpgrade）·
//         cursorProxyGroup::AGY_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         dedicatedGroups::runWhenEnabled (POS: 可开关专用组注册表与开关解析) ·
//         dedicatedLivenessCore::DEGRADED_*/LIVENESS_COOLDOWN_MS (POS: 专用组存活层共用规则) ·
//         mihomoApi::subscribeMihomoAlerts (POS: mihomo 控制器访问层) ·
//         sparkleAgyEvidence::collectAgyProductionEvidence (POS: agy 出口生产证据采集) ·
//         sparkleAgyEvidenceCore::AGY_EVIDENCE_WINDOW_MS/canRepairOnEvidence/discountHealthyByDialFailures/judgeAgyPinByProduction/recentEvidenceRepairs (POS: agy 出口生产证据) ·
//         sparkleAgyLiveness::reviveAgyExit (POS: agy 出口存活守卫) ·
//         sparkleAgyPinCheck::checkPin/keepPin (POS: agy pin 就地复测) ·
//         sparkleAgyProbeCore::AGY_DUTY_TICK_MS/AGY_TENTATIVE_RETRY_MS/isPinCheckDue/isTentativeRetryDue/shouldRepairAgyPin/shouldRetryTentativePin (POS: agy 巡检状态机) ·
//         sparkleAgyRepair::repairPin (POS: agy 修复扫描) · sparkleAgyRound::openRound/recordPinRejection/recordPinStall/AgyRound (POS: agy 一轮巡检上下文) ·
//         sparkleAgyStallCore::discountHealthyByStalls/judgeAgyStall (POS: agy 出口卡死证据) ·
//         sparkleAgyUpgrade::upgradePinToPreferredRegion (POS: agy 首选地区升级) ·
//         systemPowerGuard::isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         tcpDialFailureCore::createTcpDialFailureWatch (POS: 内核「TCP 拨号失败」告警的纯解析与按组观察) ·
//         utils/errorMessage::describeError (POS: 失败路径上的异常文本化) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] bootstrapSparkleAgyProvider · runSparkleAgyDueDuty · reviveSparkleAgyExitOnDialFailures · startSparkleAgyProbeLoop
// [POS] agy 巡检编排，与 GUI 是否常驻无关：状态落盘，每次巡检从状态接着判断，常驻进程每分钟、无头调度进程每次被唤起各调一次 runSparkleAgyDueDuty。
// 节点靠官方 agy CLI 的真实请求定性：200 = 可用，地区被拒（生成请求的 400 `User location is not supported`，
// 或 aicode 的 `LOCATION_NOT_ELIGIBLE`）= 不可用；CLI 请求在 sparkleAgyCli，对 `🎯 agy 专用` 组的操作在 sparkleAgyGroupControl。
// 每次巡检先看生产证据（用户真实 agy 会话的日志对当前 pin 的判决，只读文件，零探测请求）：
// 生产流量自己证明 pin 被拒就直接修复；否则只在 pin 复测到期时发探测 → 必要时修复扫描（sparkleAgyRepair）→ 收敛 provider。
// 两条互补的路径：定时 / 证据路径回答「Google 认不认这个出口」，需要探测账号登录，节奏以分钟到小时计；
// 存活守卫回答「出口失联还是降级（连得通、真实流量却大面积失败）」，由内核的拨号失败告警驱动，几十秒内换掉坏掉的出口（sparkleAgyLiveness）：
// 优先换到被真实 agy 请求放行过的节点（实战台账，由本模块的各条定性路径写入），没被放行过的先用真实请求验证再采纳，探测账号没登录时才退回只凭连得通。
// 还有第三种失效是拨号告警看不见的：出口连得通、拨号不失败，真实请求却在握手 / 传输阶段持续失败（卡死）。它的证据只有请求自己在日志里留下的失败，
// 所以由每拍读到的生产证据判定（sparkleAgyStallCore），常驻进程判出卡死就交给存活守卫换出口；换出口的限速与被换下出口的隔离只记在进程内，
// 一次性的调度进程记不住，所以只有常驻进程开这条路，调度进程只把卡死当作「会话有活动」不再算出口健康的旁证。
// 守卫采纳的出口若采纳前没被真实请求验证过（凭放行记录或只凭连得通接手），出口就是未验证的：告警接线在守卫换了出口之后紧接着跑一次到期巡检，
// 新出口立刻被真实请求定性（被拒就由修复路径接手），不等下一个节拍；守卫没换出口时不接力，不因告警多发任何请求。
// 采纳前已验证过的出口，复测时间记为刚做过，接力的这一拍不会再发请求。这次复测若没出结论（超时、令牌刷新出错），出口仍没被定性，
// 一分钟后再测一次，而不是空等满一个复测周期；两次都没结论就走修复扫描的严格模式。已验证的 pin 照旧按周期复测。
// 所有入口都经开关门控：`🎯 agy 专用` 关闭则整轮跳过、不发任何请求。
// pin 复测可用且不在首选地区时，限频尝试把出口迁到首选地区（sparkleAgyUpgrade）：粘性的 pin 不会自己换过去。

import { appendAppLog } from '../utils/log'
import { isSystemPowerReady } from './systemPowerGuard'
import { describeError } from '../utils/errorMessage'
import { AGY_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { runWhenEnabled, type DedicatedGroupGate } from './dedicatedGroups'
import {
  DEGRADED_FAILURE_THRESHOLD,
  DEGRADED_WINDOW_MS,
  LIVENESS_COOLDOWN_MS
} from './dedicatedLivenessCore'
import { subscribeMihomoAlerts } from './mihomoApi'
import { collectAgyProductionEvidence } from './sparkleAgyEvidence'
import {
  AGY_EVIDENCE_REPAIR_LIMIT,
  AGY_EVIDENCE_REPAIR_WINDOW_MS,
  AGY_EVIDENCE_WINDOW_MS,
  canRepairOnEvidence,
  discountHealthyByDialFailures,
  judgeAgyPinByProduction,
  recentEvidenceRepairs,
  type AgyProductionJudgement,
  type AgyProductionVerdict
} from './sparkleAgyEvidenceCore'
import { reviveAgyExit } from './sparkleAgyLiveness'
import { checkPin, keepPin } from './sparkleAgyPinCheck'
import {
  AGY_DUTY_TICK_MS,
  AGY_TENTATIVE_RETRY_MS,
  isPinCheckDue,
  isTentativeRetryDue,
  shouldRepairAgyPin,
  shouldRetryTentativePin
} from './sparkleAgyProbeCore'
import { repairPin } from './sparkleAgyRepair'
import { openRound, recordPinRejection, recordPinStall, type AgyRound } from './sparkleAgyRound'
import { openAgyState, type AgyState } from './sparkleAgyState'
import { discountHealthyByStalls, judgeAgyStall } from './sparkleAgyStallCore'
import { upgradePinToPreferredRegion } from './sparkleAgyUpgrade'
import { createTcpDialFailureWatch } from './tcpDialFailureCore'

const NO_DEADLINE = Number.POSITIVE_INFINITY

/**
 * agy 出口上的拨号失败（内核告警）：触发存活守卫，同时是推翻「会话有活动就是健康」的旁证。
 * 订阅在 `startSparkleAgyProbeLoop`；无头调度进程不订阅，数到 0，判决照旧。
 */
const dialFailureWatch = createTcpDialFailureWatch(AGY_DEDICATED_GROUP_NAME, LIVENESS_COOLDOWN_MS)

let probeInFlight = false

/** 同一时刻只允许一轮在跑（探测会占用官方账号配额与隐藏探测通道）；异常只记日志，不外抛。 */
async function runExclusiveRound(run: (state: AgyState) => Promise<void>): Promise<void> {
  if (probeInFlight) {
    return
  }
  probeInFlight = true
  try {
    const handle = await openAgyState()
    try {
      await run(handle.state)
    } finally {
      await handle
        .commit()
        .catch((error) =>
          appendAppLog(`[SparkleAgyProbe]: state save failed, ${describeError(error)}\n`)
        )
    }
  } catch (error) {
    await appendAppLog(`[SparkleAgyProbe]: error=${describeError(error)}\n`)
  } finally {
    probeInFlight = false
  }
}

/** 记下「刚复测过」：复测时间前移，上一次无结论留下的重试作废（这一次仍没结论的话再排）。 */
function markPinChecked(state: AgyState): void {
  state.lastPinCheckMs = Date.now()
  state.tentativeRetryAtMs = 0
}

/**
 * 生产流量自己证明 pin 被拒：不等定时复测，直接修复。
 * 先占一个限速名额再动手 —— 修复中途抛错也不会逐拍重复整轮扫描；没真正扫描（没时间）就退还。
 */
async function repairOnEvidence(
  round: AgyRound,
  records: number,
  deadlineAtMs: number
): Promise<void> {
  const { state } = round
  const startedMs = Date.now()
  const before = recentEvidenceRepairs(state.evidenceRepairs, startedMs)
  state.evidenceRepairs = [...before, startedMs]
  recordPinRejection(round, startedMs)

  const outcome = await repairPin(round, {
    reason: `trigger=production-evidence records=${records}`,
    strict: false,
    deadlineAtMs
  })
  // 没动手（退避中 / 没时间）：名额退还。探测手段不可用也算动过手（起过 CLI），名额照扣：
  // 手段失效期间证据修复每小时最多再试到上限，而不是每拍起一次 CLI；复测时间也不记，因为什么都没测成。
  if (outcome === 'backed-off' || outcome === 'no-time') {
    state.evidenceRepairs = before
    return
  }
  if (outcome === 'probe-unavailable') {
    return
  }
  markPinChecked(state)
  if (!canRepairOnEvidence(state.evidenceRepairs, Date.now())) {
    await appendAppLog(
      `[SparkleAgyProbe]: WARN production rejections persist after ${AGY_EVIDENCE_REPAIR_LIMIT} repairs within ${AGY_EVIDENCE_REPAIR_WINDOW_MS / 60_000}min; evidence-triggered repair paused, scheduled checks continue\n`
    )
  }
}

/** 复测 pin，判定不可用（或连续超时）才进入修复扫描；pin 实测可用则顺带看看能不能迁到首选地区。 */
async function checkAndRepair(
  round: AgyRound,
  production: AgyProductionVerdict,
  deadlineAtMs: number
): Promise<void> {
  const { state } = round
  const dueBefore = { checkedMs: state.lastPinCheckMs, retryAtMs: state.tentativeRetryAtMs }
  const pin = await checkPin(round, production, deadlineAtMs)
  if (pin.kind === 'no-time') {
    return
  }
  // 复测一出结论就记下：后面的收敛 / 修复抛错也不会每一拍重测一次（每次探测都耗官方账号配额）。
  markPinChecked(state)
  if (pin.kind === 'fatal') {
    return
  }

  if (!shouldRepairAgyPin({ pinVerdict: pin.verdict, unknownStreak: state.pinUnknownStreak })) {
    if (
      shouldRetryTentativePin({
        pinVerdict: pin.verdict,
        tentative: state.pin?.tentative === true,
        unknownStreak: state.pinUnknownStreak
      })
    ) {
      state.tentativeRetryAtMs = Date.now() + AGY_TENTATIVE_RETRY_MS
    }
    await keepPin(round, pin.verdict)
    if (pin.verdict === 'usable') {
      await upgradePinToPreferredRegion(round, deadlineAtMs)
    }
    return
  }
  const outcome = await repairPin(round, {
    reason: `verdict=${pin.verdict ?? 'none'} streak=${state.pinUnknownStreak}`,
    // 只是探测超时：pin 并没被证明不可用，不能为了换而换。
    strict: pin.verdict === 'unknown',
    deadlineAtMs
  })
  if (outcome === 'no-time') {
    // 修复没来得及动手，这次复测相当于没做完：到期状态（周期复测与待办的重试）原样退还，下一次接着做。
    state.lastPinCheckMs = dueBefore.checkedMs
    state.tentativeRetryAtMs = dueBefore.retryAtMs
  }
}

interface DutyMode {
  /** 不看复测是否到期，立刻复测：启动与开关重新打开时用。 */
  forced: boolean
  deadlineAtMs: number
  /** 判定出口卡死就直接换出口：只有常驻进程开（换出口的限速与隔离只记在进程内）。 */
  reviveOnStall: boolean
}

/** 一拍里对 pin 的判定：生产证据的判决，以及出口此刻是否正卡着。 */
interface PinJudgement {
  production: AgyProductionJudgement
  stalled: boolean
}

/**
 * 出口卡死：先记下它卡死过（升级、修复与候选据此回避），再交给存活守卫换出口，返回是否换了。
 * 守卫共用换出口的限速、被换下出口的隔离与日志限速，没有连得通的候选时什么都不动。
 */
async function replaceStalledExit(round: AgyRound): Promise<boolean> {
  recordPinStall(round, Date.now())
  return (await reviveAgyExit(round, dialFailureWatch, { stalled: true })) === 'switched'
}

/**
 * 一次巡检。绝大多数拍既不必按证据修复、复测也没到期：只读日志和状态就结束，不碰订阅和内核。
 * 需要动作时才打开一轮；打开时 pin 会对齐到组里的真实选择（用户可能手动换过），所以判决要按对齐后的上任时间重判。
 */
async function runDuty(state: AgyState, mode: DutyMode): Promise<void> {
  const nowMs = Date.now()
  const evidence = await collectAgyProductionEvidence(nowMs)
  const judge = (): PinJudgement => {
    if (!state.pin) {
      return { production: { verdict: 'unobserved', records: 0 }, stalled: false }
    }
    const pinSinceMs = state.pin.sinceMs
    const stall = judgeAgyStall({ stalls: evidence.stalls, nowMs, pinSinceMs })
    const rejection = judgeAgyPinByProduction({
      rejections: evidence.rejections,
      lastActivityMs: evidence.lastActivityMs,
      nowMs,
      pinSinceMs
    })
    // 会话有活动不等于出口没问题：拨号失败（内核告警）或传输失败（日志）够多就撤回「健康」。
    const production = discountHealthyByStalls(
      discountHealthyByDialFailures(
        rejection,
        dialFailureWatch.recentFailures(nowMs, AGY_EVIDENCE_WINDOW_MS)
      ),
      stall.events
    )
    return { production, stalled: stall.stalled }
  }
  // 判决被拒、限速名额没用完、也不在全灭退避里：值得立刻修复。后两者不满足时修复会原地返回，不必为此打开一轮。
  const repairableOnEvidence = (production: AgyProductionJudgement): boolean =>
    production.verdict === 'rejected' &&
    canRepairOnEvidence(state.evidenceRepairs, nowMs) &&
    nowMs >= state.repairSkipUntilMs
  // 卡死且没被判被拒：被拒的 pin 由证据修复用真实 agy 请求去找可用的出口，比守卫只看连通性的换法可靠。
  const shouldReplaceStalledExit = ({ production, stalled }: PinJudgement): boolean =>
    mode.reviveOnStall && stalled && production.verdict !== 'rejected'
  // 换了出口后复测时间会被归零，所以到期要现算。
  const isDue = (): boolean =>
    mode.forced ||
    isPinCheckDue(state.lastPinCheckMs, nowMs) ||
    isTentativeRetryDue(state.tentativeRetryAtMs, nowMs)

  const initial = judge()
  if (!isDue() && !repairableOnEvidence(initial.production) && !shouldReplaceStalledExit(initial)) {
    return
  }
  let round = await openRound(state)
  if (!round) {
    return
  }

  let judgement = judge()
  if (shouldReplaceStalledExit(judgement) && (await replaceStalledExit(round))) {
    // 换了出口：这一轮上下文里的 pin 已经作废，重新对齐后用真实 agy 请求给新出口定性。
    round = await openRound(state)
    if (!round) {
      return
    }
    judgement = judge()
  }
  const { production } = judgement
  if (repairableOnEvidence(production)) {
    await repairOnEvidence(round, production.records, mode.deadlineAtMs)
  } else if (isDue()) {
    await checkAndRepair(round, production.verdict, mode.deadlineAtMs)
  }
}

/** 启动 / 开关打开时的入口：不论是否到期，pin 就地复测一次（生产证据照常先看）。 */
export async function bootstrapSparkleAgyProvider(): Promise<void> {
  await runExclusiveRound((state) =>
    runDuty(state, { forced: true, deadlineAtMs: NO_DEADLINE, reviveOnStall: false })
  )
}

/**
 * 到期巡检的入口：常驻进程每分钟调一次（开卡死守卫），无头调度进程每次被唤起调一次（不开）。
 * 有截止时间时，来不及的步骤留给下一次（状态已落盘）。
 */
export async function runSparkleAgyDueDuty(
  options: { deadlineAtMs?: number; reviveOnStall?: boolean } = {}
): Promise<void> {
  await runExclusiveRound((state) =>
    runDuty(state, {
      forced: false,
      deadlineAtMs: options.deadlineAtMs ?? NO_DEADLINE,
      reviveOnStall: options.reviveOnStall === true
    })
  )
}

/**
 * 存活入口：生产流量在 agy 出口上拨号失败，核实 pin 是失联还是降级（连得通、真实流量却大面积失败），
 * 是就换到连得通且被真实 agy 请求放行过（或采纳前刚验证通过）的节点，返回是否换了出口。核实本身只做连通性判断；
 * 只有候选里没有被放行过的节点时才发 agy 验证请求（守卫的采纳规则见 sparkleAgyLiveness）。
 * 与巡检共用互斥，巡检进行中时这次触发作罢——失败还在继续的话，下一个冷却期的失败会再触发，不会漏。
 */
export async function reviveSparkleAgyExitOnDialFailures(): Promise<boolean> {
  let switched = false
  await runExclusiveRound(async (state) => {
    const round = await openRound(state)
    if (round) {
      switched = (await reviveAgyExit(round, dialFailureWatch)) === 'switched'
    }
  })
  return switched
}

/**
 * 守卫换了出口就接着跑一次到期巡检：落点若还没被刚发生的真实请求定性（放行记录里的、最后手段的），守卫已把复测时间归零，
 * 这一次会用真实 agy 请求给它定性，被拒就进修复扫描——用户在换出口后的第一个失败请求之后，不必再等最长一个节拍才开始纠正；
 * 采纳前刚验证通过的落点复测不到期，接力只有在生产证据另有要求时才会动手。
 * 接力会发 agy 请求，开关要重新确认：守卫那几十秒里用户可能刚把 `🎯 agy 专用` 关掉。
 */
async function reviveAndVerify(isEnabled: DedicatedGroupGate): Promise<void> {
  if (await reviveSparkleAgyExitOnDialFailures()) {
    await runWhenEnabled(isEnabled, () => runSparkleAgyDueDuty())
  }
}

let agyProbeTimer: NodeJS.Timeout | undefined

/**
 * 启动常驻巡检，并订阅内核告警以便出口失联或降级时不等下一拍；重复调用无副作用。
 * 巡检与告警触发的存活核实都先问开关：agy 组被关闭时整轮跳过，不发任何请求。
 */
export function startSparkleAgyProbeLoop(isEnabled: DedicatedGroupGate): void {
  if (agyProbeTimer) {
    return
  }
  agyProbeTimer = setInterval(() => {
    if (!isSystemPowerReady()) {
      return
    }
    runWhenEnabled(isEnabled, () => runSparkleAgyDueDuty({ reviveOnStall: true })).catch(
      () => undefined
    )
  }, AGY_DUTY_TICK_MS)
  agyProbeTimer.unref()

  void appendAppLog(
    `[SparkleAgyLiveness]: watching dial failures group=${AGY_DEDICATED_GROUP_NAME} cooldown=${LIVENESS_COOLDOWN_MS / 1000}s degraded=${DEGRADED_FAILURE_THRESHOLD}/${DEGRADED_WINDOW_MS / 1000}s\n`
  ).catch(() => undefined)
  subscribeMihomoAlerts((log) => {
    if (!isSystemPowerReady()) {
      return
    }
    if (dialFailureWatch.observe(log, Date.now())) {
      runWhenEnabled(isEnabled, () => reviveAndVerify(isEnabled)).catch(() => undefined)
    }
  })
}
