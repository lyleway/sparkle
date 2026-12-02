// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProbeCore 的重试间隔
// [OUTPUT] 存活守卫刚采纳、还没被真实请求定性的出口，复测没出结论后的快速重试：何时排、到点重测、何时作废、何时让位给修复
// [POS] 采纳的出口只确认过连得通，复测没结论（超时、令牌刷新出错）它仍是未验证；空等满一个复测周期（30 分钟）太久，
// 所以一分钟后再测一次，仍没结论就走修复扫描的严格模式。已验证的 pin、有结论的复测、探测手段不可用都不排重试，
// 重试也不能让位给别的动作之后还留在状态里。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { AGY_MIN_PROBE_TIMEOUT_MS, AGY_TENTATIVE_RETRY_MS } from './sparkleAgyProbeCore'
import {
  HANG,
  LOCATION,
  MINUTE_MS,
  NOT_SIGNED_IN,
  adoptTaiwan2,
  assertLog,
  assertNoLog,
  persistedPin,
  readState,
  restartProbe,
  runDialFailureRevive,
  runDueDuty,
  useAgyRig,
  world
} from './sparkleAgyProbeRig'
import { rejectPinInProduction } from './sparkleAgyProbeScenes'

const agy = useAgyRig()

const retryAtMs = (): unknown => readState()?.tentativeRetryAtMs

/** 采纳出口之后的第一次复测没出结论（超时）：重试排在这次复测一分钟之后。 */
async function adoptAndTimeOut(): Promise<void> {
  await adoptTaiwan2(agy())
  world.outcomeByNode = { '台湾-2': HANG }
  await runDueDuty(agy())
}

describe('刚采纳的出口：复测没出结论', () => {
  it('一分钟后再测一次，不空等满一个复测周期', async () => {
    await adoptAndTimeOut()

    const state = readState()
    assert.equal(world.spawns.length, 1)
    assert.equal(
      state?.tentativeRetryAtMs,
      (state?.lastPinCheckMs as number) + AGY_TENTATIVE_RETRY_MS
    )
    assert.equal(persistedPin()?.tentative, true)
  })

  it('没到点的拍不动，到点那一拍重测', async () => {
    await adoptAndTimeOut()
    world.outcomeByNode = {}

    mock.timers.tick(AGY_TENTATIVE_RETRY_MS - 1)
    await runDueDuty(agy())
    assert.equal(world.spawns.length, 1)

    mock.timers.tick(1)
    await runDueDuty(agy())
    assert.equal(world.spawns.length, 2)
  })

  it('重测有了定论：出口转正，不再有待办的重试，也不触发修复', async () => {
    await adoptAndTimeOut()
    world.outcomeByNode = {}
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)

    await runDueDuty(agy())

    assert.equal(persistedPin()?.tentative, undefined)
    assert.equal(retryAtMs(), 0)
    assert.equal(world.selection, '台湾-2')
    assertNoLog('repair start')
  })

  it('重测仍没结论：不再空等，立刻走严格修复，也不再排重试', async () => {
    await adoptAndTimeOut()
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)

    await runDueDuty(agy())

    assertLog('pin 台湾-2 verdict=unknown streak=2')
    assert.equal(retryAtMs(), 0)
  })

  it('重试排在状态文件里：进程重启之后到点照样重测', async () => {
    await adoptAndTimeOut()
    const restarted = restartProbe()
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)
    world.outcomeByNode = {}

    await runDueDuty(restarted)

    assert.equal(world.spawns.length, 2)
    assert.equal(persistedPin()?.tentative, undefined)
  })
})

describe('不排重试的情形', () => {
  it('复测有了定论：什么也不排', async () => {
    await adoptTaiwan2(agy())

    await runDueDuty(agy())

    assert.equal(persistedPin()?.tentative, undefined)
    assert.equal(retryAtMs(), 0)
  })

  it('已被真实请求验证的 pin 复测超时：照旧按复测周期，不排重试', async () => {
    world.outcomeByNode = { '台湾-1': HANG }

    await runDueDuty(agy())
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)
    await runDueDuty(agy())

    assert.equal(retryAtMs(), 0)
    assert.equal(world.spawns.length, 1)
  })

  it('探测手段不可用：不排重试，之后的拍也不会拉起 CLI', async () => {
    await adoptTaiwan2(agy())
    world.defaultOutcome = NOT_SIGNED_IN

    await runDueDuty(agy())
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)
    await runDueDuty(agy())

    assert.equal(retryAtMs(), 0)
    assert.equal(world.spawns.length, 1)
  })

  it('到点的重测遇到探测手段不可用：重试到此用掉，不会每一拍再来', async () => {
    await adoptAndTimeOut()
    world.outcomeByNode = {}
    world.defaultOutcome = NOT_SIGNED_IN
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)

    await runDueDuty(agy())
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)
    await runDueDuty(agy())

    assert.equal(retryAtMs(), 0)
    assert.equal(world.spawns.length, 2)
  })
})

describe('重试到点却没做成', () => {
  it('截止时间太近、探测发不出去：重试原样留着，下一次接着做', async () => {
    await adoptAndTimeOut()
    const scheduled = retryAtMs()
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)

    await runDueDuty(agy(), Date.now() + AGY_MIN_PROBE_TIMEOUT_MS - 1)

    assert.equal(world.spawns.length, 1)
    assert.equal(retryAtMs(), scheduled)

    world.outcomeByNode = {}
    await runDueDuty(agy())
    assert.equal(world.spawns.length, 2)
    assert.equal(persistedPin()?.tentative, undefined)
  })

  it('重测没结论、修复又没来得及动手：这次复测相当于没做完，下一次照样先重测', async () => {
    await adoptAndTimeOut()
    const scheduled = retryAtMs()
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)

    // 截止时间只够这一次探测：探测超时之后修复已无时间可用。
    await runDueDuty(agy(), Date.now() + AGY_MIN_PROBE_TIMEOUT_MS)

    assert.equal(world.spawns.length, 2)
    assert.equal(retryAtMs(), scheduled)

    world.outcomeByNode = {}
    await runDueDuty(agy())
    assert.equal(world.spawns.length, 3, '重测没有因为修复没做成而被推迟')
    assert.equal(persistedPin()?.tentative, undefined)
  })
})

describe('重试让位给别的动作', () => {
  it('用户换了出口：旧出口的重试作废，不会拿它去测新出口', async () => {
    await adoptAndTimeOut()
    world.selection = '台湾-1'
    world.members = ['台湾-1', '台湾-2']
    world.unreachable.clear()

    await runDialFailureRevive(agy())
    mock.timers.tick(AGY_TENTATIVE_RETRY_MS)
    await runDueDuty(agy())

    assert.equal(persistedPin()?.name, '台湾-1')
    assert.equal(retryAtMs(), 0)
    assert.equal(world.spawns.length, 1)
  })

  it('生产证据判定被拒而修复没换走出口：这次修复就算做过复测，重试不留着', async () => {
    await adoptAndTimeOut()
    world.outcomeByNode = {}
    world.defaultOutcome = LOCATION
    mock.timers.tick(5 * MINUTE_MS)
    rejectPinInProduction()

    await runDueDuty(agy())

    assertLog('trigger=production-evidence')
    assert.equal(persistedPin()?.name, '台湾-2')
    assert.equal(retryAtMs(), 0)
  })
})
