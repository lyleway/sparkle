// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置 / 生产证据，真实临时文件）· sparkleAgyProbeScenes · sparkleAgyStallReplayWorld（真实卡死时间线）· 各阈值常量
// [OUTPUT] 出口卡死守卫的行为断言：真实卡死回放下何时换出口、换给谁、换完怎么交接给真实 agy 请求、什么时候绝不动、无头进程为什么不开、卡死记忆如何拦住升级与候选
// [POS] 2026-12-03 的两次事故——日本 02 的 TLS 握手超时让 agy 断连、升级把 agy 迁回刚卡死过的节点——都发生在「探测全部通过、拨号没有失败」的出口上，
// 唯一的证据是真实请求自己的失败。这里把那两段真实时间线按读取时刻回放给巡检，钉死守卫的决策。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { GATE_CLOSED, GATE_OPEN } from './dedicatedGroupsRig'
import { AGY_EVIDENCE_GRACE_MS } from './sparkleAgyEvidenceCore'
import { AGY_DUTY_TICK_MS, AGY_PIN_CHECK_INTERVAL_MS } from './sparkleAgyProbeCore'
import {
  HANG,
  MINUTE_MS,
  NOW,
  addJapanNodes,
  assertLog,
  assertNoLog,
  killNodes,
  leafTested,
  outcomesByNode,
  persistedPin,
  productionEvidence,
  readState,
  runBootstrap,
  runDueDuty,
  runResidentDuty,
  settle,
  useAgyRig,
  world,
  writeState
} from './sparkleAgyProbeRig'
import { seedTenuredPin } from './sparkleAgyProbeScenes'
import { AGY_STALL_MEMORY_MS } from './sparkleAgyReputation'
import {
  TLS_STALL_15_21,
  TLS_STALL_16_03,
  replayTimes,
  type StallReplay
} from './sparkleAgyStallReplayWorld'

const agy = useAgyRig()

const SECOND_MS = 1000
const STALL_CAUSE = 'stalling real requests'

/** 把真实卡死时间线当作 agy 日志回放：读证据的那一刻，日志里只有那一刻之前的记录，会话刚刚还在写日志。 */
function replayStall(replay: StallReplay, onsetMs: number): void {
  const times = replayTimes(replay, onsetMs)
  world.evidenceAt = (nowMs) =>
    productionEvidence({
      stalls: times.filter((time) => time <= nowMs),
      lastActivityMs: nowMs - 5 * SECOND_MS
    })
}

const stallsOnDisk = (): Record<string, number> =>
  (readState()?.stalls ?? {}) as Record<string, number>

describe('出口卡死守卫：回放真实卡死', () => {
  it('回放 16:03：判定条件满足的那一拍就换出口，换完立刻用真实 agy 请求给新出口定性', async () => {
    seedTenuredPin()
    replayStall(TLS_STALL_16_03, NOW - 20 * SECOND_MS)

    await runResidentDuty(agy())
    assert.equal(world.selection, '台湾-1', '才 3 次失败、不到判定条件：不动')
    assert.equal(world.leafTests.length, 0)
    assert.equal(world.spawns.length, 0)

    mock.timers.tick(AGY_DUTY_TICK_MS)
    await runResidentDuty(agy())

    assert.equal(world.selection, '台湾-2')
    assertLog(`[SparkleAgyLiveness]: pin 台湾-1 ${STALL_CAUSE}, switched to 台湾-2 (tested`)
    assert.ok(
      !leafTested().includes('sparkle-agy:台湾-1'),
      '卡死的证据来自真实请求自己，不再为 pin 多做两次通用拨测'
    )
    assert.deepEqual(stallsOnDisk(), { '台湾-1': NOW + AGY_DUTY_TICK_MS }, '记下它卡死过')
    assert.deepEqual(world.probedVia, ['台湾-2'], '接力：新出口立刻被真实 agy 请求定性')
    assert.equal(persistedPin()?.tentative, undefined, '真实请求证明可用后摘掉未验证标记')
  })

  it('回放 15:21：只有后台轮询在失败、记录稀疏，也在第四次失败之后的第一拍换出口', async () => {
    seedTenuredPin()
    replayStall(TLS_STALL_15_21, NOW - 30 * SECOND_MS)

    await runResidentDuty(agy())
    assert.equal(world.selection, '台湾-1', '只有 1 次失败')

    mock.timers.tick(AGY_DUTY_TICK_MS)
    await runResidentDuty(agy())

    assert.equal(world.selection, '台湾-2')
  })

  it('常驻巡检的定时器开着守卫：下一拍就换出口', async () => {
    seedTenuredPin()
    replayStall(TLS_STALL_16_03, NOW - MINUTE_MS)
    agy().startSparkleAgyProbeLoop(GATE_OPEN)

    mock.timers.tick(AGY_DUTY_TICK_MS)
    await settle()

    assert.equal(world.selection, '台湾-2')
  })

  it('agy 组关闭时守卫也不动：整轮跳过，不碰订阅', async () => {
    seedTenuredPin()
    replayStall(TLS_STALL_16_03, NOW - MINUTE_MS)
    agy().startSparkleAgyProbeLoop(GATE_CLOSED)

    mock.timers.tick(AGY_DUTY_TICK_MS)
    await settle()

    assert.equal(world.profileReads, 0)
    assert.equal(world.selection, '台湾-1')
  })

  it('无头调度进程不开守卫：换出口的限速与隔离只记在进程内，一次性进程记不住', async () => {
    seedTenuredPin()
    replayStall(TLS_STALL_16_03, NOW - MINUTE_MS)

    await runDueDuty(agy())

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(world.leafTests, [])
    assert.deepEqual(stallsOnDisk(), {})
  })
})

describe('出口卡死守卫：决策', () => {
  it('孤立的一两次失败什么都不动，不论守卫开不开', async () => {
    seedTenuredPin()
    world.evidenceAt = (nowMs) =>
      productionEvidence({
        stalls: [nowMs - 40 * SECOND_MS, nowMs - 5 * SECOND_MS],
        lastActivityMs: nowMs
      })

    await runResidentDuty(agy())

    assert.equal(world.profileReads, 0, '连订阅都没碰')
    assert.equal(world.selection, '台湾-1')
  })

  it('新 pin 上任的宽限期内，旧出口上在途请求的失败不算它的', async () => {
    writeState({ pin: { name: '台湾-1', sinceMs: NOW - 30 * SECOND_MS }, lastPinCheckMs: NOW })
    replayStall(TLS_STALL_16_03, NOW - 30 * SECOND_MS)
    mock.timers.tick(AGY_EVIDENCE_GRACE_MS - 30 * SECOND_MS)

    await runResidentDuty(agy())

    assert.equal(world.profileReads, 0)
    assert.equal(world.selection, '台湾-1')
  })

  it('用户手动换过出口：按组里真实选择的上任时间重判，旧出口上的失败不算数', async () => {
    seedTenuredPin()
    replayStall(TLS_STALL_16_03, NOW - MINUTE_MS)
    world.selection = '日本-1'

    await runResidentDuty(agy())

    assert.equal(world.selection, '日本-1')
    assert.deepEqual(world.leafTests, [])
    assert.deepEqual(stallsOnDisk(), {})
  })

  it('没有连得通的候选：留在原出口，只记一条警告，仍记下它卡死过', async () => {
    seedTenuredPin()
    killNodes('台湾-2', '台湾-AnyTLS', '韩国-1', '新加坡-1', '美国-1')
    replayStall(TLS_STALL_16_03, NOW - MINUTE_MS)

    await runResidentDuty(agy())
    mock.timers.tick(AGY_DUTY_TICK_MS)
    await runResidentDuty(agy())

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(world.spawns, [], '没换出口就不接力、不发 agy 请求')
    const warnings = world.logs.filter((line) => line.includes('none of 5 candidate(s) reachable'))
    assert.equal(warnings.length, 1, '持续的卡死每个拍都得出同一结论，日志只写一次')
    assertLog(`pin 台湾-1 ${STALL_CAUSE}, none of 5 candidate(s) reachable; keep it`)
    assert.ok('台湾-1' in stallsOnDisk())
  })

  it('候选里不含刚卡死过的节点：不会换回去', async () => {
    seedTenuredPin({ stalls: { '台湾-2': NOW - 10 * MINUTE_MS } })
    replayStall(TLS_STALL_16_03, NOW - MINUTE_MS)

    await runResidentDuty(agy())

    assert.equal(world.selection, '台湾-AnyTLS', '跳过了台湾-2')
    assert.ok(!leafTested().includes('sparkle-agy:台湾-2'))
  })

  it('同一 30 分钟内最多换 3 次出口，之后留在原出口', async () => {
    seedTenuredPin()
    const episode = async (): Promise<void> => {
      // 新 pin 上任满宽限期之后，再来一轮真实卡死。
      mock.timers.tick(AGY_EVIDENCE_GRACE_MS + SECOND_MS)
      replayStall(TLS_STALL_16_03, Date.now())
      mock.timers.tick(AGY_DUTY_TICK_MS)
      await runResidentDuty(agy())
    }

    await episode()
    assert.equal(world.selection, '台湾-2')
    await episode()
    assert.equal(world.selection, '台湾-AnyTLS')
    await episode()
    assert.equal(world.selection, '韩国-1')
    await episode()

    assert.equal(world.selection, '韩国-1', '第 4 次被限速拦住')
    assertLog('韩国-1 stalling real requests, but 3 switches already happened within 30min')
    assert.deepEqual(Object.keys(stallsOnDisk()).sort(), [
      '台湾-1',
      '台湾-2',
      '台湾-AnyTLS',
      '韩国-1'
    ])
  })

  it('已经判被拒时走证据修复，不走卡死守卫：真实请求定性比通用拨测可靠', async () => {
    seedTenuredPin()
    const times = replayTimes(TLS_STALL_16_03, NOW - 100 * SECOND_MS).filter((time) => time <= NOW)
    world.evidence = productionEvidence({
      rejections: [NOW - 3 * MINUTE_MS, NOW - 2 * MINUTE_MS, NOW - MINUTE_MS],
      stalls: times,
      lastActivityMs: NOW - 5 * SECOND_MS
    })

    await runResidentDuty(agy())

    assertLog('trigger=production-evidence records=3')
    assertNoLog(STALL_CAUSE)
  })
})

describe('出口卡死记忆', () => {
  /** 日本节点在首选地区；它刚卡死过的时候，升级扫描不能把 agy 迁过去。 */
  const upgradeDue = { lastUpgradeScanMs: 0 }

  it('升级扫描不碰刚卡死过的日本节点（15:54 把 agy 迁回刚卡死过的节点的事故）', async () => {
    addJapanNodes()
    writeState({ ...upgradeDue, stalls: { '日本-1': NOW - 31 * MINUTE_MS } })

    await runBootstrap(agy())

    assert.deepEqual(world.probedVia, ['台湾-1'], '只复测了 pin，没有试日本节点')
    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(stallsOnDisk(), { '日本-1': NOW - 31 * MINUTE_MS }, '记忆没到期，原样留着')
  })

  it('记忆到期后升级照常进行，过期的记录落盘时丢掉', async () => {
    addJapanNodes()
    writeState({ ...upgradeDue, stalls: { '日本-1': NOW - AGY_STALL_MEMORY_MS } })

    await runBootstrap(agy())

    assert.equal(world.selection, '日本-1')
    assert.deepEqual(stallsOnDisk(), {})
  })
})

describe('出口卡死与探测超时的否决权', () => {
  it('最近有过多次失败：会话有活动不再当作出口没问题，复测超时照常累计', async () => {
    seedTenuredPin({ lastPinCheckMs: NOW - AGY_PIN_CHECK_INTERVAL_MS })
    outcomesByNode({ '台湾-1': HANG })
    // 零星散在最近 9 分钟里的 6 次失败：不是进行时的卡死，但「会话还在干活」不能再算出口健康的证明。
    world.evidence = productionEvidence({
      stalls: Array.from({ length: 6 }, (_, index) => NOW - (9 - index) * MINUTE_MS),
      lastActivityMs: NOW - MINUTE_MS
    })

    await runDueDuty(agy())

    assert.equal(readState()?.pinUnknownStreak, 1)
  })
})
