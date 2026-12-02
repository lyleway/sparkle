// [INPUT] sparkleAgyProbe 的存活入口（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· dedicatedLivenessCore::DEGRADED_FAILURE_THRESHOLD · dedicatedGroupsRig::GATE_CLOSED
// [OUTPUT] agy 出口降级判定的断言：失败够多才换出口、失败差一条 / 发生在上岗之前 / 落在窗口之外不算、候选全连不通时留在原出口、与失联共用换出口名额
// [POS] 降级 = pin 单点拨测连得通、真实流量却大面积失败：证据是告警流里的拨号失败条数（失败由测试直接喂给订阅，核实由测试直接调）。
// 失联时的决策见 sparkleAgyLiveness.test.ts，触发与订阅接线见 sparkleAgyLivenessLoop.test.ts。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { GATE_CLOSED } from './dedicatedGroupsRig'
import { DEGRADED_FAILURE_THRESHOLD } from './dedicatedLivenessCore'
import {
  AGY_GROUP,
  MINUTE_MS,
  NODES,
  NOW,
  assertLog,
  callsStarting,
  dialFailureLine,
  emitAlerts,
  killNodes,
  leafTested,
  persistedPin,
  readState,
  runDialFailureRevive,
  useAgyRig,
  world,
  writeState
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

const REVIVE_COOLDOWN_MS = 30_000

const revive = (): Promise<boolean> => runDialFailureRevive(agy())

describe('agy 存活守卫：pin 降级（连得通，真实流量却在大面积失败）', () => {
  /** 只订阅内核告警、不让常驻巡检与存活核实插手：失败条数由测试直接喂，核实由测试直接调。pin 已上岗多时，失败才都算它的。 */
  function failRealTraffic(count = DEGRADED_FAILURE_THRESHOLD): void {
    writeState({ ...readState(), pin: { name: world.selection, sinceMs: NOW - 30 * MINUTE_MS } })
    agy().startSparkleAgyProbeLoop(GATE_CLOSED)
    emitAlerts(dialFailureLine(AGY_GROUP), count)
  }
  const unreachableExceptPin = (): string[] =>
    NODES.map((node) => String(node.name)).filter((name) => name !== '台湾-1')

  it('失败够多：pin 单点拨测通也换到连得通的候选，不发任何 agy 请求', async () => {
    failRealTraffic()

    await revive()

    assert.equal(world.selection, '台湾-2')
    assert.equal(world.spawns.length, 0)
    assert.deepEqual(leafTested().slice(0, 2), ['sparkle-agy:台湾-1', 'sparkle-agy:台湾-2'])
    assertLog(
      '[SparkleAgyLiveness]: pin 台湾-1 failing real traffic, switched to 台湾-2 (tested 4); real agy check next'
    )
  })

  it('采纳的出口同样记为未验证，并让下一拍的 pin 复测立刻到期', async () => {
    writeState({ lastPinCheckMs: NOW })
    failRealTraffic()

    await revive()

    assert.equal(persistedPin()?.name, '台湾-2')
    assert.equal(persistedPin()?.tentative, true)
    assert.equal(readState()?.lastPinCheckMs, 0)
  })

  it('失败差一条不算降级：零星失败不为之换出口、断连接', async () => {
    failRealTraffic(DEGRADED_FAILURE_THRESHOLD - 1)

    await revive()

    assert.equal(world.selection, '台湾-1')
    assert.equal(world.leafTests.length, 1, '只核实了 pin，没有去测候选')
    assert.deepEqual(callsStarting('change:'), [])
  })

  it('失败发生在 pin 上任之前：属于被换下的出口，不算到新出口头上', async () => {
    failRealTraffic()
    mock.timers.tick(1_000)
    writeState({ pin: { name: '台湾-1', sinceMs: NOW + 500 } })

    await revive()

    assert.equal(world.selection, '台湾-1')
    assert.equal(world.leafTests.length, 1)
  })

  it('失败落在判据窗口之外就不再算数', async () => {
    failRealTraffic()
    mock.timers.tick(120_000 + 1)

    await revive()

    assert.equal(world.selection, '台湾-1')
  })

  it('候选全连不通：留在原出口，只留一条警告，状态不变', async () => {
    killNodes(...unreachableExceptPin())
    writeState({ lastPinCheckMs: NOW })
    failRealTraffic()

    await revive()

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(callsStarting('change:'), [])
    assertLog('WARN pin 台湾-1 failing real traffic, none of 5 candidate(s) reachable; keep it')
    assert.equal(readState()?.lastPinCheckMs, NOW)
  })

  it('降级换出口与失联共用 3 次 / 30 分钟的名额，用完不再换', async () => {
    killNodes('台湾-1')
    await revive()
    assert.equal(world.selection, '台湾-2')
    world.unreachable.clear()

    for (const expected of ['台湾-AnyTLS', '韩国-1']) {
      mock.timers.tick(REVIVE_COOLDOWN_MS)
      failRealTraffic()
      await revive()
      assert.equal(world.selection, expected)
    }

    mock.timers.tick(REVIVE_COOLDOWN_MS)
    failRealTraffic()
    await revive()

    assert.equal(world.selection, '韩国-1', '名额用完，出口再差也不换')
    assertLog('WARN pin 韩国-1 failing real traffic, but 3 switches already happened')
  })
})
