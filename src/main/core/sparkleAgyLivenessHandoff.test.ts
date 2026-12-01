// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）
// [OUTPUT] 存活守卫采纳的出口在后续巡检里的去向：留在 provider、被真实 agy 请求定性、被否定后换走、无登录时不空转
// [POS] 守卫只保证出口「连得通」，Google 认不认由真实 agy 请求回答（定时复测）。这里钉死两层之间的交接：
// 未验证的出口不能被池的收窄挤走（否则守卫的切换白做），定性之后标记清除，没登录时也不会因此每一拍都拉起 CLI。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import {
  HANG,
  LOCATION,
  NOT_SIGNED_IN,
  NOW,
  TW1,
  TW2,
  cacheKey,
  cacheRecord,
  callsStarting,
  readCache,
  readProviderMembers,
  readState,
  runDialFailureRevive,
  runDueDuty,
  useAgyRig,
  world,
  writeCache,
  writeState
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

/** 磁盘上巡检状态里的 pin；`tentative` 表示守卫采纳了它，但还没经真实 agy 请求验证。 */
function persistedPin(): { name: string; tentative?: true } | null {
  return (readState()?.pin ?? null) as { name: string; tentative?: true } | null
}

/**
 * 池已按「通过真实请求」的节点收窄到只剩台湾-1，而它连不通：守卫借订阅里的台湾-2 换出口。
 * 复测时间预置成「刚做过」，用来观察守卫是否让下一拍立刻到期。
 */
async function adoptTaiwan2(): Promise<void> {
  writeCache({ [cacheKey(TW1)]: cacheRecord(true) })
  writeState({ lastPinCheckMs: NOW })
  world.members = ['台湾-1']
  world.unreachable.add('台湾-1')
  await runDialFailureRevive(agy())
}

describe('agy 存活守卫采纳的出口：留在 provider 里', () => {
  it('池按已验证节点收窄时，也不把组从刚采纳的出口上挤走', async () => {
    await adoptTaiwan2()

    assert.equal(world.selection, '台湾-2')
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-2'])
    assert.deepEqual(persistedPin()?.tentative, true)
  })

  it('之后的巡检复测没有定论（超时）：它仍是未验证，provider 不重写、组不被挤走', async () => {
    await adoptTaiwan2()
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
    await adoptTaiwan2()

    await runDueDuty(agy())

    assert.deepEqual(world.probedVia, ['台湾-2'])
  })

  it('复测可用：转正，清除未验证标记，并计入已验证的池', async () => {
    await adoptTaiwan2()

    await runDueDuty(agy())

    assert.equal(persistedPin()?.tentative, undefined)
    assert.equal(readCache()[cacheKey(TW2)].usable, true)
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-2'])
    assert.equal(world.selection, '台湾-2')
  })

  it('复测被 Google 拒绝：照既有的修复路径换走，新 pin 不带未验证标记', async () => {
    await adoptTaiwan2()
    world.outcomeByNode = { '台湾-2': LOCATION }

    await runDueDuty(agy())

    assert.notEqual(world.selection, '台湾-2')
    assert.equal(readCache()[cacheKey(TW2)].usable, false)
    assert.equal(persistedPin()?.name, world.selection)
    assert.equal(persistedPin()?.tentative, undefined)
  })

  it('探测账号没登录：这一拍放弃、出口保持未验证，但不会每一拍都拉起 CLI', async () => {
    await adoptTaiwan2()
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
    await adoptTaiwan2()
    world.unreachable.add('台湾-2')
    mock.timers.tick(30_000)

    await runDialFailureRevive(agy())

    assert.equal(world.selection, '台湾-AnyTLS', '台湾-1 刚被换下，还在隔离期')
    assert.equal(persistedPin()?.name, '台湾-AnyTLS')
    assert.equal(persistedPin()?.tentative, true)
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-AnyTLS'])
  })
})
