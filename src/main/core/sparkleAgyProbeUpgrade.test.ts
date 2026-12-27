// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置 / 生产证据，真实临时文件）· sparkleAgyProbeScenes · sparkleAgyProbeCore 的阈值常量
// [OUTPUT] 首选地区（日本）升级扫描的行为断言：何时扫、何时不扫、扫完怎么落地
// [POS] pin 是粘性的，健康的 pin 不会自己换到日本；升级扫描是它唯一的机会，所以处处克制：
// 限频、切换不断旧连接（任何客户端的在途请求都不受影响）、只试没出过问题的日本节点、没有通过的节点就什么都不改。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { AGY_PIN_CHECK_INTERVAL_MS, AGY_UPGRADE_SCAN_INTERVAL_MS } from './sparkleAgyProbeCore'
import { registerDegradedTransportNodeNamesReader } from './proxyTransportHealthView'
import {
  HANG,
  JP1,
  JP2,
  LOCATION,
  MINUTE_MS,
  NOW,
  addJapanNodes,
  assertLog,
  assertNoLog,
  cacheKey,
  callsStarting,
  outcomesByNode,
  readCache,
  readProviderMembers,
  readState,
  runBootstrap,
  runDueDuty,
  useAgyRig,
  world,
  writeState
} from './sparkleAgyProbeRig'
import { seedTenuredPin, showPinWorkingInProduction } from './sparkleAgyProbeScenes'

const agy = useAgyRig()

/** 从未做过升级扫描（线上升级后的第一次巡检就是这个状态）：立即到期。 */
const DUE = { lastUpgradeScanMs: 0 }

const rejectionsOnDisk = (): Record<string, number> =>
  (readState()?.rejections ?? {}) as Record<string, number>

describe('首选地区升级：扫描并落地', () => {
  it('pin 健康、日本节点实测通过：切到日本，provider 日本排首位，旧连接一条都不断', async () => {
    addJapanNodes()
    writeState(DUE)

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1', '日本-1'], 'pin 先复测，再试日本节点')
    assert.equal(world.selection, '日本-1')
    assert.deepEqual(readProviderMembers(), ['日本-1', '台湾-1'])
    assert.deepEqual(callsStarting('change:'), ['change:日本-1'])
    assert.deepEqual(callsStarting('close:'), [], '台湾-1 没坏：在途请求不能被一次偏好升级打断')
    assertLog('upgraded pin 台湾-1 -> 日本-1 probed=1 pool=2')
    const state = readState()
    assert.deepEqual(state?.pin, { name: '日本-1', sinceMs: NOW })
    assert.equal(state?.lastUpgradeScanMs, NOW)
  })

  it('试到第一个通过的日本节点就停，其余日本节点不再探测', async () => {
    addJapanNodes([JP1, JP2])
    writeState(DUE)

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1', '日本-1'])
  })

  it('严格升级扫描跳过全系统传输层劣化（宕机/物理入口熔断）的日本节点，直接升级到健康日本节点', async () => {
    try {
      addJapanNodes([JP1, JP2])
      writeState(DUE)
      registerDegradedTransportNodeNamesReader(() => new Set(['日本-1']))

      await runBootstrap(agy())

      assert.deepEqual(world.probedVia, ['台湾-1', '日本-2'])
      assert.equal(world.selection, '日本-2')
    } finally {
      registerDegradedTransportNodeNamesReader(undefined)
    }
  })

  it('前面的日本节点被地区拒绝：继续试下一个日本节点，被拒的记入被拒记忆', async () => {
    addJapanNodes([JP1, JP2])
    writeState(DUE)
    outcomesByNode({ '日本-1': LOCATION })

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1', '日本-1', '日本-2'])
    assert.equal(world.selection, '日本-2')
    assert.deepEqual(Object.keys(rejectionsOnDisk()), ['日本-1'])
    assertLog('upgraded pin 台湾-1 -> 日本-2 probed=2 pool=2')
  })

  it('日本节点都没通过：留在原 pin、什么都不改，但这一次扫描的名额照扣', async () => {
    addJapanNodes()
    writeState(DUE)
    outcomesByNode({ '日本-1': LOCATION })

    await runBootstrap(agy())

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(callsStarting('change:'), [])
    assert.deepEqual(callsStarting('close:'), [])
    assert.deepEqual(readProviderMembers(), ['台湾-1'])
    assert.equal(readCache()[cacheKey(JP1)]?.usable, false)
    assertLog('no 日本 node passed the real agy check (probed=1); keep 台湾-1')
    assert.equal(readState()?.lastUpgradeScanMs, NOW)
  })

  it('日本节点只是超时：不能证明被拒，不记被拒记忆', async () => {
    addJapanNodes()
    writeState(DUE)
    outcomesByNode({ '日本-1': HANG })

    await runBootstrap(agy())

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(rejectionsOnDisk(), {})
    assertLog('no 日本 node passed the real agy check (probed=0); keep 台湾-1')
  })

  it('切换被控制器拒绝：留在原 pin，并记一条警告', async () => {
    addJapanNodes()
    writeState(DUE)
    world.changeRefused = new Set(['日本-1'])

    await runBootstrap(agy())

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(readState()?.pin, { name: '台湾-1', sinceMs: NOW })
    assertLog('WARN switching to 日本-1 failed; keep 台湾-1')
  })

  it('扫描途中订阅被切走：不用旧订阅的节点改组', async () => {
    addJapanNodes()
    writeState(DUE)
    world.onSpawn = (count) => {
      if (count === 2) {
        world.profile = { current: 'p2' }
      }
    }

    await runBootstrap(agy())

    assert.deepEqual(callsStarting('change:'), [])
    assert.deepEqual(readProviderMembers(), ['台湾-1'])
    assertNoLog('upgraded pin')
  })

  it('定时巡检到点复测 pin 时同样会升级', async () => {
    addJapanNodes()
    seedTenuredPin({ lastPinCheckMs: NOW - AGY_PIN_CHECK_INTERVAL_MS, ...DUE })

    await runDueDuty(agy())

    assert.equal(world.selection, '日本-1')
  })
})

describe('首选地区升级：不扫的情形', () => {
  it('距上次扫描不满 6 小时不扫，满 6 小时就扫', async () => {
    addJapanNodes()
    const almostDue = NOW - AGY_UPGRADE_SCAN_INTERVAL_MS + 1
    writeState({ lastUpgradeScanMs: almostDue })

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1'])
    assert.equal(readState()?.lastUpgradeScanMs, almostDue)

    mock.timers.tick(1)
    await runBootstrap(agy())

    assert.equal(world.selection, '日本-1')
  })

  it('订阅里没有日本节点：不探测、不占名额，与没有这条偏好时一致', async () => {
    writeState(DUE)

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1'])
    assert.equal(readState()?.lastUpgradeScanMs, 0)
  })

  it('pin 已经在日本：不扫', async () => {
    addJapanNodes()
    world.selection = '日本-1'
    writeState(DUE)

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['日本-1'])
    assert.equal(readState()?.lastUpgradeScanMs, 0)
  })

  it('日本节点最近被拒过：不当候选，不占名额', async () => {
    addJapanNodes()
    writeState({ ...DUE, rejections: { '日本-1': NOW - 60 * MINUTE_MS } })

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1'])
    assert.equal(readState()?.lastUpgradeScanMs, 0)
  })

  it('pin 复测只是超时：pin 没被证明可用，不升级', async () => {
    addJapanNodes()
    writeState(DUE)
    outcomesByNode({ '台湾-1': HANG })

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1'])
    assert.equal(readState()?.lastUpgradeScanMs, 0)
  })

  it('pin 被拒走修复：修复本身已经日本优先，不叠加升级扫描', async () => {
    addJapanNodes()
    writeState(DUE)
    outcomesByNode({ '台湾-1': LOCATION })

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1', '台湾-1', '日本-1'])
    assert.equal(world.selection, '日本-1')
    assert.equal(readState()?.lastUpgradeScanMs, 0)
  })
})

describe('首选地区升级：不打断任何客户端，不超截止时间', () => {
  it('agy 会话正经过出口干活：照常升级，不必等会话结束，旧连接一条都不断', async () => {
    addJapanNodes()
    writeState(DUE)
    showPinWorkingInProduction()

    await runBootstrap(agy())

    assert.equal(world.selection, '日本-1')
    assert.deepEqual(callsStarting('close:'), [])
    assertLog('upgraded pin 台湾-1 -> 日本-1')
  })

  it('截止时间内没有时间再发探测：不占名额，下一次再扫', async () => {
    addJapanNodes()
    seedTenuredPin({ lastPinCheckMs: NOW - AGY_PIN_CHECK_INTERVAL_MS, ...DUE })
    // pin 复测花掉 70 秒：离截止只剩 25 秒，不够一次探测。
    world.onSpawn = (count) => {
      if (count === 1) {
        queueMicrotask(() => mock.timers.tick(70_000))
      }
    }

    await runDueDuty(agy(), NOW + 95_000)

    assert.deepEqual(world.probedVia, ['台湾-1'])
    assert.equal(world.selection, '台湾-1')
    assert.equal(readState()?.lastUpgradeScanMs, 0)
  })
})
