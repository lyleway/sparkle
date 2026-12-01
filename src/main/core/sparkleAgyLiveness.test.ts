// [INPUT] sparkleAgyProbe 的存活入口（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID
// [OUTPUT] agy 出口存活守卫的决策与副作用断言：何时不动、换到谁、换不动时怎么办
// [POS] 守卫只用内核单点拨测、不发任何 agy 请求；这里钉死它的决策。触发与订阅接线见 sparkleAgyLivenessLoop.test.ts，
// 采纳之后与真实 agy 请求的交接见 sparkleAgyLivenessHandoff.test.ts，纯规则见 sparkleAgyLivenessCore.test.ts。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { AGY_NODE_PROVIDER_ID } from './sparkleAgyProviderCore'
import {
  AGY_GROUP,
  ANYTLS,
  MINUTE_MS,
  NODES,
  NOW,
  POOL,
  TW2,
  US1,
  assertLog,
  cacheKey,
  cacheRecord,
  callsStarting,
  leafTested,
  readState,
  runDialFailureRevive,
  useAgyRig,
  world,
  writeCache,
  writeState
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

const REACHABILITY_URL = 'https://gemini.google.com'
const REVIVE_COOLDOWN_MS = 30_000

const revive = (): Promise<void> => runDialFailureRevive(agy())

/** 这些节点经任何 provider 单点拨测都超时。 */
function kill(...nodes: string[]): void {
  for (const node of nodes) {
    world.unreachable.add(node)
  }
}

/** 磁盘上巡检状态里的 pin；`tentative` 表示采纳了但还没经真实 agy 请求验证。 */
function persistedPin(): { name: string; tentative?: true } | null {
  return (readState()?.pin ?? null) as { name: string; tentative?: true } | null
}

describe('agy 存活守卫：pin 还连得通', () => {
  it('什么都不动：只用一次单点拨测核实，不发 agy 请求', async () => {
    await revive()

    assert.deepEqual(world.leafTests, [
      { provider: AGY_NODE_PROVIDER_ID, node: '台湾-1', url: REACHABILITY_URL, timeoutMs: 5000 }
    ])
    assert.equal(world.spawns.length, 0)
    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(callsStarting('change:'), [])
    assert.deepEqual(callsStarting('close:'), [])
    assert.equal(world.logs.length, 0)
  })

  it('单次拨测失败不判死：再测一次通了就不动', async () => {
    kill('台湾-1')
    world.onLeafTest = (_test, count) => {
      if (count === 2) {
        world.unreachable.clear()
      }
    }

    await revive()

    assert.deepEqual(leafTested(), ['sparkle-agy:台湾-1', 'sparkle-agy:台湾-1'])
    assert.equal(world.selection, '台湾-1')
    assert.equal(world.logs.length, 0)
  })

  it('组里没有选中节点：没有可核实的对象', async () => {
    world.selection = undefined

    await revive()

    assert.deepEqual(world.leafTests, [])
    assert.deepEqual(callsStarting('change:'), [])
  })

  const idleCases: Array<readonly [string, () => void]> = [
    ['没有选订阅', () => (world.profile = {})],
    ['选的是默认订阅', () => (world.profile = { current: 'default' })],
    ['订阅里没有节点', () => (world.profileProxies = [])],
    ['agy 组还没生成', () => (world.groupMissing = true)]
  ]

  for (const [label, arrange] of idleCases) {
    it(`${label}时什么都不做`, async () => {
      arrange()

      await revive()

      assert.deepEqual(world.leafTests, [])
      assert.equal(world.spawns.length, 0)
      assert.equal(world.logs.length, 0)
      assert.deepEqual(callsStarting('change:'), [])
    })
  }
})

describe('agy 存活守卫：pin 连不通', () => {
  it('换到按地区排序的第一个连得通的候选，断开旧连接，不发任何 agy 请求', async () => {
    kill('台湾-1')

    await revive()

    assert.equal(world.selection, '台湾-2')
    assert.equal(world.spawns.length, 0, '换出口不依赖探测账号登录')
    assert.deepEqual(callsStarting('close:'), [`close:${AGY_GROUP}`])
    assertLog(
      '[SparkleAgyLiveness]: pin 台湾-1 unreachable, switched to 台湾-2 (tested 4); real agy check next'
    )
  })

  it('候选分批拨测，一批里有连得通的就不再往后测', async () => {
    kill('台湾-1')

    await revive()

    assert.deepEqual(leafTested().slice(2), [
      'sparkle-agy:台湾-2',
      'sparkle-agy:台湾-AnyTLS',
      'sparkle-agy:韩国-1',
      'sparkle-agy:新加坡-1'
    ])
  })

  it('跳过连不通的候选，换到顺位里第一个连得通的', async () => {
    kill('台湾-1', '台湾-2', '台湾-AnyTLS')

    await revive()

    assert.equal(world.selection, '韩国-1')
  })

  it('采纳的出口记为未验证，并让下一拍的 pin 复测立刻到期', async () => {
    writeState({ lastPinCheckMs: NOW })
    kill('台湾-1')

    await revive()

    assert.equal(persistedPin()?.name, '台湾-2')
    assert.equal(persistedPin()?.tentative, true)
    assert.equal(readState()?.lastPinCheckMs, 0)
  })

  it('旧 pin 的超时累计与全灭退避不属于新出口，一并作废', async () => {
    writeState({ pinUnknownStreak: 2, emptyRounds: 3, repairSkipUntilMs: NOW + 60 * MINUTE_MS })
    kill('台湾-1')

    await revive()

    assert.equal(readState()?.pinUnknownStreak, 0)
    assert.equal(readState()?.emptyRounds, 0)
    assert.equal(readState()?.repairSkipUntilMs, 0)
  })

  it('候选全连不通（整网故障）：留在原出口，只留一条警告，状态不变', async () => {
    kill(...NODES.map((node) => String(node.name)))
    writeState({ lastPinCheckMs: NOW })

    await revive()

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(callsStarting('change:'), [])
    assert.deepEqual(callsStarting('close:'), [])
    assertLog('WARN pin 台湾-1 unreachable, none of 5 candidate(s) reachable; keep it')
    assert.equal(persistedPin()?.tentative, undefined)
    assert.equal(readState()?.lastPinCheckMs, NOW)
  })

  it('控制器读不到 provider 列表：候选没有可拨测的通道，视同都连不通', async () => {
    world.providersFailure = true
    kill('台湾-1')

    await revive()

    assert.equal(world.selection, '台湾-1')
    assertLog('none of 5 candidate(s) reachable')
  })

  it('控制器没能切过去：留在原出口，不记隔离、不占换出口的名额', async () => {
    world.changeRefused = new Set(['台湾-2'])
    kill('台湾-1')

    for (let attempt = 0; attempt < 4; attempt++) {
      mock.timers.tick(REVIVE_COOLDOWN_MS)
      await revive()
    }
    assertLog('WARN switching to 台湾-2 failed; keep 台湾-1')
    assert.equal(persistedPin()?.tentative, undefined)

    world.changeRefused = new Set()
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()

    assert.equal(world.selection, '台湾-2', '前面失败的尝试没有用掉 3 次换出口的名额')
  })
})

describe('agy 存活守卫：挑选候选', () => {
  it('先押在已通过真实 agy 请求的出口上，再按地区挑没测过的', async () => {
    writeCache({ [cacheKey(US1)]: cacheRecord(true, 80) })
    world.members = ['台湾-1', '美国-1']
    kill('台湾-1')

    await revive()

    assert.equal(world.selection, '美国-1')
  })

  it('池外的候选借订阅 provider 里的同名节点拨测，池内的走 agy provider', async () => {
    writeCache({ [cacheKey(US1)]: cacheRecord(true, 80) })
    world.members = ['台湾-1', '美国-1']
    kill('台湾-1')

    await revive()

    assert.deepEqual(leafTested().slice(2), [
      'sparkle-agy:美国-1',
      'p1:台湾-2',
      'p1:台湾-AnyTLS',
      'p1:韩国-1'
    ])
  })

  it('不采纳 Google 刚拒绝过的出口：缓存里判不可用的、被拒记忆里的都排除', async () => {
    writeCache({ [cacheKey(TW2)]: cacheRecord(false) })
    writeState({ flags: { [cacheKey(ANYTLS)]: NOW } })
    kill('台湾-1')

    await revive()

    assert.equal(world.selection, '韩国-1')
    const tested = leafTested()
    assert.ok(!tested.some((entry) => entry.endsWith(':台湾-2')), String(tested))
    assert.ok(!tested.some((entry) => entry.endsWith(':台湾-AnyTLS')), String(tested))
  })

  it('候选只来自当前订阅：池里残留的旧节点不当候选', async () => {
    world.members = [...POOL, '已下线节点']
    kill('台湾-1')

    await revive()

    assert.ok(!leafTested().some((entry) => entry.endsWith(':已下线节点')))
  })
})

describe('agy 存活守卫：限频与隔离', () => {
  it('窗口内换满 3 次后不再换，窗口过去才恢复', async () => {
    kill('台湾-1')
    await revive()
    assert.equal(world.selection, '台湾-2')

    kill('台湾-2')
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()
    assert.equal(world.selection, '台湾-AnyTLS')

    kill('台湾-AnyTLS')
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()
    assert.equal(world.selection, '韩国-1')

    kill('韩国-1')
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    world.leafTests = []
    await revive()
    assert.equal(world.selection, '韩国-1', '名额用完，出口再坏也不换')
    assertLog('WARN pin 韩国-1 unreachable, but 3 switches already happened within 30min; keep it')
    assert.equal(world.leafTests.length, 2, '名额用完后不再白拨测候选')

    mock.timers.tick(30 * MINUTE_MS)
    await revive()
    assert.equal(world.selection, '新加坡-1')
  })

  it('刚被换下的出口 10 分钟内不当候选，隔离期满后可以回来', async () => {
    kill('台湾-1')
    await revive()
    assert.equal(world.selection, '台湾-2')

    world.unreachable = new Set(['台湾-2'])
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()
    assert.equal(world.selection, '台湾-AnyTLS', '台湾-1 已恢复，但还在隔离期，不能马上被换回来')

    world.unreachable = new Set(['台湾-AnyTLS'])
    mock.timers.tick(10 * MINUTE_MS)
    await revive()
    assert.equal(world.selection, '台湾-1')
  })
})
