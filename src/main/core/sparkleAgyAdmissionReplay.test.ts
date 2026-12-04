// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProbeScenes::replayStall/seedTenuredPin · sparkleAgyProbeStallFixtures::STALLED_EXIT_MODEL_REJECTED · sparkleAgyStallReplayWorld::TLS_STALL_16_03
// [OUTPUT] 守卫「准入」对 2026-12-03 / 12-04 四次真实换出口的回放断言：同样的订阅、同样的节点结局，用户的出口落在哪、有没有先落到坏出口上
// [POS] 四次真实事故的日志（app-2026-12-3.log:1354 / :1897、app-2026-12-4.log:1095 / :1351，节点名照抄；时间都从守卫换出口算起）：
//   12-03 02:20:06 pin 日本-优化2 unreachable, switched to 日本-优化 (tested 4)  → 日本-优化 的真实请求没有结论（http-500），修复扫描 probed=0，03:53:47 才修复到 🇯🇵 日本 02（约 94 分钟）
//   12-03 07:23:05 pin 🇯🇵 日本 02 unreachable, switched to 台湾-优化 (tested 4)  → 23 秒后被 Google 判不可用，109 秒后修复到 🇹🇼 台湾 01
//   12-04 03:03:08 pin 🇯🇵 日本 02 stalling real requests, switched to 日本-优化2 (tested 4) → 35 秒后被判不可用，76 秒后修复到 🇯🇵 日本 01
//   12-04 05:29:46 pin 🇯🇵 日本 01 unreachable, switched to 🇯🇵 日本 02 (tested 4) → 13 秒后复测可用（对照：好路径不能被准入改坏）
// 四次里三次翻车的共同点是：守卫只验证了「连得通」，就把用户的出口交给订阅里排在前面、却从没被真实 agy 请求放行过的「优化」线路。
// 这里用同样的订阅与结局回放，钉死现在的落点：要么是台账里放行过的出口，要么是现测通过的出口，坏线路连出口都没当过。
// 12-03 02:20 是假设题：当时没有台账，探测整体又给不出结论（probed=0）——有 24 小时内的放行记录才避得开，
// 没有记录且验证全是没结论时只能凭连得通硬换（见 sparkleAgyLivenessAdmission.test.ts「全是没结论的响应」）。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { AGY_DUTY_TICK_MS } from './sparkleAgyProbeCore'
import {
  HOUR_MS,
  LOCATION,
  MINUTE_MS,
  NOW,
  assertLog,
  assertNoLog,
  callsStarting,
  killNodes,
  outcomesByNode,
  persistedPin,
  readProviderMembers,
  readState,
  runDialFailureRevive,
  runResidentDuty,
  useAgyRig,
  world,
  writeState,
  type Proxy
} from './sparkleAgyProbeRig'
import { replayStall, seedTenuredPin } from './sparkleAgyProbeScenes'
import { STALLED_EXIT_MODEL_REJECTED } from './sparkleAgyProbeStallFixtures'
import { TLS_STALL_16_03 } from './sparkleAgyStallReplayWorld'

const agy = useAgyRig()

const JP_OPT2 = '日本-优化2'
const JP_OPT = '日本-优化'
const JP_01 = '🇯🇵 日本 01'
const JP_02 = '🇯🇵 日本 02'
const TW_OPT = '台湾-优化'
const TW_01 = '🇹🇼 台湾 01'

/** 订阅里按出场顺序排好的节点；组里的成员就是它们全部（provider 已经收录）。 */
function subscribe(...names: string[]): void {
  world.profileProxies = names.map(
    (name, index): Proxy => ({ name, type: 'ss', server: `n${index}.example.com`, port: 443 })
  )
  world.members = [...names]
}

/** 用户的出口停在 `pin` 上、刚复测过；`pin` 随后失联。 */
function pinnedOn(pin: string): void {
  world.selection = pin
  writeState({ pin: { name: pin, sinceMs: NOW - 20 * MINUTE_MS }, lastPinCheckMs: NOW })
}

const rejectionsOnDisk = (): string[] => Object.keys(readState()?.rejections ?? {})

/** 线上组从没被切到过 `node`：没有 `change:` 记录，用户的流量没有经过它。 */
function assertNeverLandedOn(node: string): void {
  assert.ok(!callsStarting('change:').includes(`change:${node}`), world.calls.join('\n'))
  assertNoLog(`switched to ${node}`)
}

describe('回放 12-03 02:20（假设题）：日本-优化2 失联，订阅里排在前面的「日本-优化」拿不到真实请求的结论', () => {
  const seed = (): void => {
    subscribe(JP_OPT2, JP_OPT, JP_01, JP_02, TW_01)
    pinnedOn(JP_OPT2)
    killNodes(JP_OPT2)
    outcomesByNode({ [JP_OPT]: STALLED_EXIT_MODEL_REJECTED })
  }

  it('台账记得日本 02 放行过：直接接手它，没放行过的「日本-优化」连真实请求都不发', async () => {
    seed()
    writeState({ proofs: { [JP_02]: NOW - 5 * HOUR_MS } })

    assert.equal(await runDialFailureRevive(agy()), true)

    assert.equal(world.selection, JP_02)
    assert.equal(world.spawns.length, 0)
    assertLog(`switched to ${JP_02} (tested`)
    assertLog(', proven); real agy check next')
    assertNeverLandedOn(JP_OPT)
  })

  it('台账是空的：现测「日本-优化」没有结论就接着测下一个，落在现测通过的出口上', async () => {
    seed()

    assert.equal(await runDialFailureRevive(agy()), true)

    assert.deepEqual(world.probedVia, [JP_OPT, JP_01])
    assert.equal(world.selection, JP_01)
    assert.equal(persistedPin()?.name, JP_01)
    assertLog(`switched to ${JP_01} (tested`)
    assertLog(', verified); verified by real agy request')
    assertNeverLandedOn(JP_OPT)
  })
})

describe('回放 12-03 07:23：日本 02 失联，订阅里排在前面的「台湾-优化」会被 Google 拒', () => {
  it('现测发现「台湾-优化」被拒就不采纳，记入被拒记忆，落在现测通过的 🇹🇼 台湾 01', async () => {
    subscribe(JP_02, TW_OPT, TW_01)
    pinnedOn(JP_02)
    killNodes(JP_02)
    outcomesByNode({ [TW_OPT]: LOCATION })

    assert.equal(await runDialFailureRevive(agy()), true)

    assert.deepEqual(world.probedVia, [TW_OPT, TW_01])
    assert.equal(world.selection, TW_01)
    assertLog(`switched to ${TW_01} (tested`)
    assertLog(', verified); verified by real agy request')
    assertNeverLandedOn(TW_OPT)
    assert.deepEqual(rejectionsOnDisk(), [TW_OPT])
    assert.ok(!readProviderMembers()?.includes(TW_OPT), '被拒的线路也不再留在 provider 里')
  })
})

describe('回放 12-04 03:03：日本 02 卡死，订阅里排在前面的「日本-优化2」会被 Google 拒', () => {
  it('卡死守卫同样先现测：「日本-优化2」被拒就不采纳，落在现测通过的 🇯🇵 日本 01', async () => {
    subscribe(JP_02, JP_OPT2, JP_01, TW_01)
    seedTenuredPin({ pin: { name: JP_02, sinceMs: NOW - 20 * MINUTE_MS } })
    world.selection = JP_02
    outcomesByNode({ [JP_OPT2]: LOCATION })
    replayStall(TLS_STALL_16_03, NOW - 20_000)

    await runResidentDuty(agy())
    assert.equal(world.selection, JP_02, '才 3 次失败、不到判定条件：不动')

    mock.timers.tick(AGY_DUTY_TICK_MS)
    await runResidentDuty(agy())

    assert.deepEqual(world.probedVia, [JP_OPT2, JP_01])
    assert.equal(world.selection, JP_01)
    assertLog(`pin ${JP_02} stalling real requests, switched to ${JP_01} (tested`)
    assertLog(', verified); verified by real agy request')
    assertNeverLandedOn(JP_OPT2)
    assert.deepEqual(rejectionsOnDisk(), [JP_OPT2])
  })
})

describe('回放 12-04 05:29：日本 01 失联，换到日本 02（对照：好路径不能被准入改坏）', () => {
  it('日本 02 现测通过就接手，一次真实请求，不绕路', async () => {
    subscribe(JP_01, JP_02, TW_01)
    pinnedOn(JP_01)
    killNodes(JP_01)

    assert.equal(await runDialFailureRevive(agy()), true)

    assert.deepEqual(world.probedVia, [JP_02])
    assert.equal(world.selection, JP_02)
    assertLog(`pin ${JP_01} unreachable, switched to ${JP_02} (tested`)
    assertLog(', verified); verified by real agy request')
    assert.deepEqual(rejectionsOnDisk(), [])
  })

  it('台账里它早就放行过：一次真实请求都不发，直接接手', async () => {
    subscribe(JP_01, JP_02, TW_01)
    pinnedOn(JP_01)
    killNodes(JP_01)
    writeState({ proofs: { [JP_02]: NOW - HOUR_MS } })

    assert.equal(await runDialFailureRevive(agy()), true)

    assert.equal(world.selection, JP_02)
    assert.equal(world.spawns.length, 0)
    assertLog(', proven); real agy check next')
  })
})
