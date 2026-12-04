// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· dedicatedGroupsRig::GATE_OPEN
// [OUTPUT] 存活守卫采纳的出口在后续巡检里的去向：留在 provider、被真实 agy 请求定性、被否定后换走、无登录时不空转；
// 以及告警触发的守卫换出口之后立即接力的行为：验证过的不重复复测、没换出口不接力、开关被关上不接力
// [POS] 守卫只保证出口「连得通」，Google 认不认由真实 agy 请求回答（定时复测）。这里钉死两层之间的交接：
// 未验证的出口不能被池的收窄挤走（否则守卫的切换白做），定性之后标记清除，没登录时也不会因此每一拍都拉起 CLI；
// 守卫换了出口就接着跑一次到期巡检，已被真实请求验证过的出口不再发第二个请求。

import assert from 'node:assert/strict'
import { beforeEach, describe, it, mock } from 'node:test'
import { GATE_OPEN } from './dedicatedGroupsRig'
import {
  AGY_GROUP,
  HANG,
  LOCATION,
  NOT_SIGNED_IN,
  NOW,
  TW2,
  adoptTaiwan2,
  assertLog,
  assertNoLog,
  cacheKey,
  callsStarting,
  dialFailureLine,
  drain,
  emitAlerts,
  outcomesByNode,
  persistedPin,
  readCache,
  readProviderMembers,
  readState,
  runDialFailureRevive,
  runDueDuty,
  useAgyRig,
  world,
  writeState
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

const agyFailure = dialFailureLine(AGY_GROUP)

describe('agy 存活守卫采纳的出口：留在 provider 里', () => {
  it('池按已验证节点收窄时，也不把组从刚采纳的出口上挤走', async () => {
    await adoptTaiwan2(agy())

    assert.equal(world.selection, '台湾-2')
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-2'])
    assert.deepEqual(persistedPin()?.tentative, true)
  })

  it('之后的巡检复测没有定论（超时）：它仍是未验证，provider 不重写、组不被挤走', async () => {
    await adoptTaiwan2(agy())
    const reloads = callsStarting('update:').length
    world.outcomeByNode = { '台湾-2': HANG }

    await runDueDuty(agy())

    assert.deepEqual(world.probedVia, ['台湾-2'])
    assert.equal(world.selection, '台湾-2')
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-2'])
    assert.equal(callsStarting('update:').length, reloads)
    assert.equal(persistedPin()?.tentative, true)
  })
})

describe('agy 存活守卫采纳的出口：交给真实 agy 请求定性', () => {
  it('下一拍就用真实请求复测它，不等 30 分钟的复测周期', async () => {
    await adoptTaiwan2(agy())

    await runDueDuty(agy())

    assert.deepEqual(world.probedVia, ['台湾-2'])
  })

  it('复测可用：转正，清除未验证标记，并计入已验证的池', async () => {
    await adoptTaiwan2(agy())

    await runDueDuty(agy())

    assert.equal(persistedPin()?.tentative, undefined)
    assert.equal(readCache()[cacheKey(TW2)].usable, true)
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-2'])
    assert.equal(world.selection, '台湾-2')
  })

  it('复测被 Google 拒绝：照既有的修复路径换走，新 pin 不带未验证标记', async () => {
    await adoptTaiwan2(agy())
    world.outcomeByNode = { '台湾-2': LOCATION }

    await runDueDuty(agy())

    assert.notEqual(world.selection, '台湾-2')
    assert.equal(readCache()[cacheKey(TW2)].usable, false)
    assert.equal(persistedPin()?.name, world.selection)
    assert.equal(persistedPin()?.tentative, undefined)
  })

  it('探测账号没登录：这一拍放弃、出口保持未验证，但不会每一拍都拉起 CLI', async () => {
    await adoptTaiwan2(agy())
    world.defaultOutcome = NOT_SIGNED_IN

    await runDueDuty(agy())
    await runDueDuty(agy())
    mock.timers.tick(60_000)
    await runDueDuty(agy())

    assert.equal(world.spawns.length, 1)
    assert.equal(world.selection, '台湾-2')
    assert.equal(persistedPin()?.tentative, true)
  })
})

describe('agy 存活守卫采纳的出口：自己也连不通', () => {
  it('未验证不是保护：照样再换，旧的未验证标记随旧 pin 一起消失', async () => {
    await adoptTaiwan2(agy())
    world.unreachable.add('台湾-2')
    world.defaultOutcome = NOT_SIGNED_IN
    mock.timers.tick(30_000)

    await runDialFailureRevive(agy())

    assert.equal(world.selection, '台湾-AnyTLS', '台湾-1 刚被换下，还在隔离期')
    assert.equal(persistedPin()?.name, '台湾-AnyTLS')
    assert.equal(persistedPin()?.tentative, true)
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-AnyTLS'])
  })
})

describe('agy 存活守卫：换出口之后立即交给真实 agy 请求定性', () => {
  beforeEach(() => {
    writeState({ lastPinCheckMs: NOW })
  })

  it('换出口的这一次触发里新出口就已被真实请求定性，不等 60 秒节拍与 30 分钟复测周期', async () => {
    world.unreachable.add('台湾-1')
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-2')
    assert.deepEqual(world.probedVia, ['台湾-2'], '采纳前验证过一次，交接不再重复复测')
    assert.equal(persistedPin()?.name, '台湾-2')
    assert.equal(persistedPin()?.tentative, undefined, '有了定论，不再是未验证的出口')
  })

  it('候选被 Google 拒绝：验证里就把它排除，一步换到可用节点，用户的出口从没落到坏节点上', async () => {
    world.unreachable.add('台湾-1')
    outcomesByNode({ '台湾-1': LOCATION, '台湾-2': LOCATION })
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assertNoLog('switched to 台湾-2')
    assert.ok(!readProviderMembers()?.includes('台湾-2'), '被拒的候选没有进 provider')
    assert.equal(world.selection, '台湾-AnyTLS')
    assert.equal(persistedPin()?.name, '台湾-AnyTLS')
    assert.equal(persistedPin()?.tentative, undefined)
    assert.ok(
      '台湾-2' in (readState()?.rejections as Record<string, number>),
      '被拒的新出口记入记忆'
    )
  })

  it('探测账号没登录：验证不了候选，守卫只能凭连得通接手，出口保持未验证；交接的复测同样放弃', async () => {
    world.unreachable.add('台湾-1')
    world.defaultOutcome = NOT_SIGNED_IN
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    emitAlerts(agyFailure)
    await drain()

    assert.equal(world.selection, '台湾-2')
    assert.equal(persistedPin()?.tentative, true)
    assert.equal(world.spawns.length, 2, '守卫的验证与交接的复测各拉起一次 CLI，之后不再空转')
    assertLog('(tested 4, last-resort); real agy check next')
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
    assert.deepEqual(world.probedVia, ['台湾-2'], '只有采纳前的那次验证，交接不再发请求')
  })
})
