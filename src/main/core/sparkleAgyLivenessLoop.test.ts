// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· dedicatedLivenessCore::LIVENESS_COOLDOWN_MS · sparkleAgyEvidenceCore 的拨号失败阈值与窗口 · tcpDialFailureCore::TCP_DIAL_FAILURE_MEMORY
// [OUTPUT] 内核告警订阅接线（触发 / 冷却 / 门控 / 与巡检互斥 / 异常自愈）与「拨号失败撤回健康判决」的行为断言
// [POS] 存活守卫由内核的拨号失败告警驱动；这里钉死入口本身。守卫的决策见 sparkleAgyLiveness.test.ts，
// 告警行的解析契约见 tcpDialFailureCore.test.ts（`pnpm run verify:failover` 对真实内核校验同一行格式）。

import assert from 'node:assert/strict'
import { beforeEach, describe, it, mock } from 'node:test'
import { GATE_CLOSED, GATE_OPEN } from './dedicatedGroupsRig'
import {
  AGY_EVIDENCE_DIAL_FAILURE_THRESHOLD,
  AGY_EVIDENCE_WINDOW_MS
} from './sparkleAgyEvidenceCore'
import { DEGRADED_FAILURE_THRESHOLD, LIVENESS_COOLDOWN_MS } from './dedicatedLivenessCore'
import { TCP_DIAL_FAILURE_MEMORY } from './tcpDialFailureCore'
import {
  AGY_GROUP,
  HANG,
  LOCATION,
  MINUTE_MS,
  NOT_SIGNED_IN,
  NOW,
  assertLog,
  dialFailureLine,
  drive,
  emitAlerts,
  leafTested,
  outcomesByNode,
  persistedPin,
  productionEvidence,
  readState,
  runDueDuty,
  settle,
  useAgyRig,
  world,
  writeState
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

const agyFailure = dialFailureLine(AGY_GROUP)
const grokFailure = dialFailureLine('grok 专用', '127.0.0.1:63819(Sparkle)')

/** 订阅触发的核实是脱离调用方的后台任务：让它在假时钟下跑完。 */
async function drain(): Promise<void> {
  await settle()
  await settle()
}

/** 推进假时钟，并让途中到点的后台任务跑完。 */
async function advance(ms: number): Promise<void> {
  mock.timers.tick(ms)
  await drain()
}

/** 一次订阅触发的核实对 pin 做了几次单点拨测（pin 连得通时恰好一次）。 */
const verifications = (): number => world.leafTests.length

/** 启动时写一行「开始监听」，其余日志才是核实的结论。 */
const verdictLogs = (): string[] =>
  world.logs.filter((line) => !line.includes('watching dial failures'))

describe('agy 存活守卫：内核告警订阅', () => {
  beforeEach(() => {
    // 常驻巡检每分钟一拍：这组用例钉死的是告警触发，推进时钟时不能让 pin 复测顺带到期。
    writeState({ lastPinCheckMs: NOW })
  })

  it('只订阅一次，重复启动不重复订阅', () => {
    agy().startSparkleAgyProbeLoop(GATE_OPEN)
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    assert.equal(world.alertListeners.length, 1)
  })

  it('开始监听时留一行日志，证明守卫已就位；重复启动不重复写', async () => {
    agy().startSparkleAgyProbeLoop(GATE_OPEN)
    agy().startSparkleAgyProbeLoop(GATE_OPEN)
    await drain()

    const lines = world.logs.filter((line) => line.includes('watching dial failures'))
    assert.deepEqual(lines, [
      `[SparkleAgyLiveness]: watching dial failures group=${AGY_GROUP} cooldown=30s degraded=${DEGRADED_FAILURE_THRESHOLD}/120s\n`
    ])
  })

  it('agy 出口上的第一条拨号失败就核实 pin，不等失败攒到某个数量', async () => {
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.deepEqual(leafTested(), ['sparkle-agy:台湾-1'])
    assert.equal(world.selection, '台湾-1', 'pin 连得通：失败不是出口造成的，不动')
  })

  it('pin 连不通：几十秒内换到连得通的出口', async () => {
    world.unreachable.add('台湾-1')
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-2')
    assertLog('[SparkleAgyLiveness]: pin 台湾-1 unreachable, switched to 台湾-2')
  })

  it('同一时刻的一批失败只核实一次', async () => {
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure, DEGRADED_FAILURE_THRESHOLD - 1)
    await drain()

    assert.equal(verifications(), 1)
  })

  it('冷却期内的再次失败被忽略，冷却期满后失败仍在才再核实', async () => {
    agy().startSparkleAgyProbeLoop(GATE_OPEN)
    emitAlerts(agyFailure)
    await drain()
    assert.equal(verifications(), 1)

    await advance(LIVENESS_COOLDOWN_MS - 1)
    emitAlerts(agyFailure)
    await drain()
    assert.equal(verifications(), 1, '冷却中')

    await advance(1)
    emitAlerts(agyFailure)
    await drain()
    assert.equal(verifications(), 2)
  })

  it('agy 组关闭时不拨测，重新开启后照常核实', async () => {
    let open = false
    agy().startSparkleAgyProbeLoop(async () => open)

    emitAlerts(agyFailure)
    await drain()
    assert.deepEqual(world.leafTests, [])
    assert.deepEqual(verdictLogs(), [])

    open = true
    await advance(LIVENESS_COOLDOWN_MS)
    emitAlerts(agyFailure)
    await drain()

    assert.equal(verifications(), 1)
  })

  it('读不到开关：这次触发作罢，不影响下一次', async () => {
    let failing = true
    agy().startSparkleAgyProbeLoop(async () => {
      if (failing) {
        throw new Error('config unreadable')
      }
      return true
    })

    emitAlerts(agyFailure)
    await drain()
    assert.deepEqual(world.leafTests, [])

    failing = false
    await advance(LIVENESS_COOLDOWN_MS)
    emitAlerts(agyFailure)
    await drain()

    assert.equal(verifications(), 1)
  })

  it('只认 agy 组的 TCP 拨号失败：其它组的失败、健康检查告警与 UDP 失败都不触发', async () => {
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(grokFailure, 50)
    emitAlerts(`because ${AGY_GROUP} failed multiple times, activate health check`, 50)
    emitAlerts(agyFailure.replace('[TCP]', '[UDP]'), 50)
    await drain()

    assert.deepEqual(world.leafTests, [])
    assert.deepEqual(world.calls, [])
    assert.deepEqual(verdictLogs(), [])
  })

  it('核实途中读订阅失败、连日志都写不出：不外抛，下一次触发照常换出口', async () => {
    world.profileFailure = { reason: new Error('profile config unreadable') }
    world.logFailure = true
    world.unreachable.add('台湾-1')
    agy().startSparkleAgyProbeLoop(GATE_OPEN)
    emitAlerts(agyFailure)
    await drain()

    world.profileFailure = undefined
    world.logFailure = false
    await advance(LIVENESS_COOLDOWN_MS)
    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-2')
  })
})

describe('agy 存活守卫：换出口之后立即交给真实 agy 请求定性', () => {
  beforeEach(() => {
    writeState({ lastPinCheckMs: NOW })
  })

  it('换出口的这一次触发里就用真实请求复测新出口，不等 60 秒节拍与 30 分钟复测周期', async () => {
    world.unreachable.add('台湾-1')
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-2')
    assert.deepEqual(world.probedVia, ['台湾-2'], '只复测新出口，一次')
    assert.equal(persistedPin()?.name, '台湾-2')
    assert.equal(persistedPin()?.tentative, undefined, '有了定论，不再是未验证的出口')
  })

  it('新出口被 Google 拒绝：同一次触发里就换到可用节点，不让用户在坏出口上再撞一轮', async () => {
    world.unreachable.add('台湾-1')
    outcomesByNode({ '台湾-1': LOCATION, '台湾-2': LOCATION })
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-AnyTLS')
    assert.equal(persistedPin()?.name, '台湾-AnyTLS')
    assert.equal(persistedPin()?.tentative, undefined)
    assert.ok(
      '台湾-2' in (readState()?.rejections as Record<string, number>),
      '被拒的新出口记入记忆'
    )
  })

  it('探测账号没登录：交接的复测放弃，出口保持未验证，守卫自己仍不依赖登录', async () => {
    world.unreachable.add('台湾-1')
    world.defaultOutcome = NOT_SIGNED_IN
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-2')
    assert.equal(persistedPin()?.tentative, true)
    assert.equal(world.spawns.length, 1, '只拉起一次 CLI')
  })

  it('没换出口就不交接：pin 连得通时，哪怕复测早已到期也不因告警多发 agy 请求', async () => {
    writeState({ lastPinCheckMs: 0 })
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-1')
    assert.equal(world.spawns.length, 0)
  })

  it('没换出口就不交接：没有连得通的候选时留在原出口，也不发 agy 请求', async () => {
    writeState({ lastPinCheckMs: 0 })
    for (const node of world.profileProxies) {
      world.unreachable.add(String(node.name))
    }
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-1')
    assert.equal(world.spawns.length, 0)
  })

  it('开关在核实期间被关上：已换的出口保持原样，交接不再发 agy 请求', async () => {
    world.unreachable.add('台湾-1')
    let open = true
    agy().startSparkleAgyProbeLoop(async () => open)
    world.onLeafTest = () => {
      open = false
    }

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-2')
    assert.equal(world.spawns.length, 0)
  })
})

describe('agy 存活守卫：与定时巡检互斥', () => {
  it('巡检在跑时，告警触发在读取任何配置之前就返回', async () => {
    outcomesByNode({ '台湾-1': HANG })
    const scheduled = agy().bootstrapSparkleAgyProvider()
    await settle()

    await agy().reviveSparkleAgyExitOnDialFailures()

    assert.equal(world.profileReads, 1)
    assert.deepEqual(world.leafTests, [])
    await drive(scheduled)
  })

  it('存活核实在途时，到点的巡检直接让路', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    world.onLeafTest = () => {
      world.onLeafTest = undefined
      return held
    }
    const reviving = agy().reviveSparkleAgyExitOnDialFailures()
    await settle()

    await agy().bootstrapSparkleAgyProvider()
    assert.equal(world.profileReads, 1, '只有存活核实那一轮读了订阅')
    assert.equal(world.spawns.length, 0)

    release()
    await drive(reviving)
    assert.equal(verifications(), 1)
  })
})

describe('agy 出口上的拨号失败撤回「会话有活动就是健康」', () => {
  const COUNT = AGY_EVIDENCE_DIAL_FAILURE_THRESHOLD

  /** pin 在位已久、最近有会话在写日志、窗口内没有拒绝（健康）；pin 复测超时。 */
  function arrangeHealthyPinWhoseCheckTimesOut(): void {
    writeState({ pin: { name: '台湾-1', sinceMs: NOW - 30 * MINUTE_MS }, lastPinCheckMs: 0 })
    world.evidence = productionEvidence({ lastActivityMs: NOW })
    outcomesByNode({ '台湾-1': HANG })
    // 订阅在、开关关：只让订阅数拨号失败，不让常驻巡检的定时拍与存活核实插手。
    agy().startSparkleAgyProbeLoop(GATE_CLOSED)
  }

  const unknownStreak = (): unknown => readState()?.pinUnknownStreak

  it('阈值不超过告警观察记得住的条数：否则窗口内的失败数永远够不着它', () => {
    assert.ok(COUNT <= TCP_DIAL_FAILURE_MEMORY)
  })

  it('没有拨号失败：健康的生产证据照旧否决超时累计', async () => {
    arrangeHealthyPinWhoseCheckTimesOut()

    await runDueDuty(agy())

    assert.equal(unknownStreak(), 0)
  })

  it('窗口内拨号失败够多：不再否决，超时照常累计', async () => {
    arrangeHealthyPinWhoseCheckTimesOut()
    emitAlerts(agyFailure, COUNT)

    await runDueDuty(agy())

    assert.equal(unknownStreak(), 1)
  })

  it('差一条不够', async () => {
    arrangeHealthyPinWhoseCheckTimesOut()
    emitAlerts(agyFailure, COUNT - 1)

    await runDueDuty(agy())

    assert.equal(unknownStreak(), 0)
  })

  it('只数 agy 组自己的失败', async () => {
    arrangeHealthyPinWhoseCheckTimesOut()
    emitAlerts(grokFailure, COUNT * 10)

    await runDueDuty(agy())

    assert.equal(unknownStreak(), 0)
  })

  it('失败落在判决窗口之外就不再算数', async () => {
    arrangeHealthyPinWhoseCheckTimesOut()
    emitAlerts(agyFailure, COUNT)
    mock.timers.tick(AGY_EVIDENCE_WINDOW_MS + 1000)
    world.evidence = productionEvidence({ lastActivityMs: NOW + AGY_EVIDENCE_WINDOW_MS })

    await runDueDuty(agy())

    assert.equal(unknownStreak(), 0)
  })

  it('没有订阅告警的进程（无头调度）数不到失败：判决原样保留', async () => {
    writeState({ pin: { name: '台湾-1', sinceMs: NOW - 30 * MINUTE_MS }, lastPinCheckMs: 0 })
    world.evidence = productionEvidence({ lastActivityMs: NOW })
    outcomesByNode({ '台湾-1': HANG })

    await runDueDuty(agy())

    assert.equal(unknownStreak(), 0)
    assert.equal(world.alertListeners.length, 0)
  })
})
