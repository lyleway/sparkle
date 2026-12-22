// [INPUT] sparkleAgyProbe 的存活入口（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID
// [OUTPUT] agy 出口存活守卫的决策与副作用断言：何时不动、失联时换到谁、换不动时怎么办、同一结论的日志限速
// [POS] 守卫用内核单点拨测找连得通的候选，被放行过的直接采纳、没被放行过的先用真实 agy 请求验证；这里钉死它在失联时的决策。
// 采纳的依据与验证结论的各个分支见 sparkleAgyLivenessAdmission.test.ts，触发与订阅接线见 sparkleAgyLivenessLoop.test.ts，
// 出口降级（连得通而真实流量失败）见 sparkleAgyLivenessDegraded.test.ts，采纳之后与真实 agy 请求的交接见 sparkleAgyLivenessHandoff.test.ts，
// 纯规则见 dedicatedLivenessCore.test.ts / sparkleAgyLivenessCore.test.ts。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { LIVENESS_LOG_INTERVAL_MS } from './dedicatedLivenessCore'
import { registerDegradedTransportNodeNamesReader } from './proxyTransportHealthView'
import { AGY_NODE_PROVIDER_ID } from './sparkleAgyProviderCore'
import {
  AGY_GROUP,
  ANYTLS,
  HOUR_MS,
  MINUTE_MS,
  NODES,
  NOW,
  POOL,
  TW1,
  TW2,
  US1,
  assertLog,
  cacheKey,
  cacheRecord,
  callsStarting,
  killNodes,
  leafTested,
  markGeminiBlocked,
  persistedPin,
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

/** 守卫的一次核实；返回它是否换了出口（换了才需要交接给真实 agy 请求定性）。 */
const revive = (): Promise<boolean> => runDialFailureRevive(agy())

describe('agy 存活守卫：pin 还连得通', () => {
  it('什么都不动：只用一次单点拨测核实，不发 agy 请求', async () => {
    assert.equal(await revive(), false, '没换出口')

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
    killNodes('台湾-1')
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
  it('换到按地区排序的第一个连得通的候选：先用真实 agy 请求验证它，通过才切，断开旧连接', async () => {
    killNodes('台湾-1')

    assert.equal(await revive(), true, '换了出口')

    assert.equal(world.selection, '台湾-2')
    assert.deepEqual(world.probedVia, ['台湾-2'], '验证走隐藏通道，只测要采纳的那一个')
    assert.deepEqual(callsStarting('close:'), [`close:${AGY_GROUP}`])
    assertLog(
      '[SparkleAgyLiveness]: pin 台湾-1 unreachable, switched to 台湾-2 (tested 4, verified); verified by real agy request'
    )
  })

  it('候选分批拨测，一批里有连得通的就不再往后测', async () => {
    killNodes('台湾-1')

    await revive()

    assert.deepEqual(leafTested().slice(2), [
      'sparkle-agy:台湾-2',
      'sparkle-agy:台湾-AnyTLS',
      'sparkle-agy:韩国-1',
      'sparkle-agy:新加坡-1'
    ])
  })

  it('跳过连不通的候选，换到顺位里第一个连得通的', async () => {
    killNodes('台湾-1', '台湾-2', '台湾-AnyTLS')

    await revive()

    assert.equal(world.selection, '韩国-1')
  })

  it('旧 pin 的超时累计与全灭退避不属于新出口，一并作废', async () => {
    writeState({ pinUnknownStreak: 2, emptyRounds: 3, repairSkipUntilMs: NOW + 60 * MINUTE_MS })
    killNodes('台湾-1')

    await revive()

    assert.equal(readState()?.pinUnknownStreak, 0)
    assert.equal(readState()?.emptyRounds, 0)
    assert.equal(readState()?.repairSkipUntilMs, 0)
  })

  it('候选全连不通（整网故障）：留在原出口，只留一条警告，状态不变', async () => {
    killNodes(...NODES.map((node) => String(node.name)))
    writeState({ lastPinCheckMs: NOW })

    assert.equal(await revive(), false, '没换出口')

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(callsStarting('change:'), [])
    assert.deepEqual(callsStarting('close:'), [])
    assertLog('WARN pin 台湾-1 unreachable, none of 5 candidate(s) reachable; keep it')
    assert.equal(persistedPin()?.tentative, undefined)
    assert.equal(readState()?.lastPinCheckMs, NOW)
  })

  it('控制器读不到 provider 列表：候选没有可拨测的通道，视同都连不通', async () => {
    world.providersFailure = true
    killNodes('台湾-1')

    await revive()

    assert.equal(world.selection, '台湾-1')
    assertLog('none of 5 candidate(s) reachable')
  })

  it('控制器没能切过去：留在原出口，不记隔离、不占换出口的名额', async () => {
    // 台湾-1 也通过过真实请求：重载 provider 后它仍是成员，组选择不会被挤到台湾-2 身上，只能靠切换接口。
    writeCache({ [cacheKey(TW1)]: cacheRecord(true) })
    world.changeRefused = new Set(['台湾-2'])
    killNodes('台湾-1')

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
    killNodes('台湾-1')

    await revive()

    assert.equal(world.selection, '美国-1')
  })

  it('池外的候选借订阅 provider 里的同名节点拨测，池内的走 agy provider', async () => {
    writeCache({ [cacheKey(US1)]: cacheRecord(true, 80) })
    world.members = ['台湾-1', '美国-1']
    killNodes('台湾-1')

    await revive()

    assert.deepEqual(leafTested().slice(2), [
      'sparkle-agy:美国-1',
      'p1:台湾-2',
      'p1:台湾-AnyTLS',
      'p1:韩国-1'
    ])
  })

  it('传输健康总线标记宕机/物理入口熔断的节点即使曾放行，存活守卫也会先挑健康候选', async () => {
    try {
      writeCache({ [cacheKey(US1)]: cacheRecord(true, 80) })
      world.members = ['台湾-1', '美国-1']
      registerDegradedTransportNodeNamesReader(() => new Set(['美国-1']))
      killNodes('台湾-1')

      await revive()

      assert.equal(world.selection, '台湾-2')
    } finally {
      registerDegradedTransportNodeNamesReader(undefined)
    }
  })

  it('不采纳 Google 刚拒绝过的出口：缓存里判不可用的、被拒记忆里的都排除', async () => {
    writeCache({ [cacheKey(TW2)]: cacheRecord(false) })
    writeState({ rejections: { [String(ANYTLS.name)]: NOW } })
    killNodes('台湾-1')

    await revive()

    assert.equal(world.selection, '韩国-1')
    const tested = leafTested()
    assert.ok(!tested.some((entry) => entry.endsWith(':台湾-2')), String(tested))
    assert.ok(!tested.some((entry) => entry.endsWith(':台湾-AnyTLS')), String(tested))
  })

  it('被拒记忆按节点名认：机场刷新订阅换了这条线路的入口域名，它仍不当候选', async () => {
    writeState({ rejections: { [String(ANYTLS.name)]: NOW } })
    world.profileProxies = NODES.map((node) =>
      node === ANYTLS ? { ...ANYTLS, server: 'rotated.example.com' } : node
    )
    killNodes('台湾-1', '台湾-2')

    await revive()

    assert.equal(world.selection, '韩国-1', '换了入口域名的被拒线路没有被当成没出过问题的新节点')
    assert.ok(!leafTested().some((entry) => entry.endsWith(':台湾-AnyTLS')), String(leafTested()))
  })

  it('不采纳 Gemini 地区探测已确认锁区的出口：同一个 Google GeoIP，哪怕 agy 从没测过它', async () => {
    markGeminiBlocked(HOUR_MS, TW2)
    killNodes('台湾-1')

    await revive()

    assert.equal(world.selection, '台湾-AnyTLS')
    assert.ok(!leafTested().some((entry) => entry.endsWith(':台湾-2')), String(leafTested()))
  })

  it('Gemini 的锁区结论过了它自己的有效期就不再排除：证据随来源过期', async () => {
    markGeminiBlocked(7 * HOUR_MS, TW2)
    killNodes('台湾-1')

    await revive()

    assert.equal(world.selection, '台湾-2')
  })

  it('Gemini 的锁区结论不写进 agy 的被拒记忆：它不会比 Gemini 自己的结论活得更久', async () => {
    markGeminiBlocked(HOUR_MS, TW2)
    killNodes('台湾-1')

    await revive()

    assert.deepEqual(readState()?.rejections, {})
  })

  it('候选只来自当前订阅：池里残留的旧节点不当候选', async () => {
    world.members = [...POOL, '已下线节点']
    killNodes('台湾-1')

    await revive()

    assert.ok(!leafTested().some((entry) => entry.endsWith(':已下线节点')))
  })
})

describe('agy 存活守卫：限频与隔离', () => {
  it('窗口内换满 3 次后不再换，窗口过去才恢复', async () => {
    killNodes('台湾-1')
    await revive()
    assert.equal(world.selection, '台湾-2')

    killNodes('台湾-2')
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()
    assert.equal(world.selection, '台湾-AnyTLS')

    killNodes('台湾-AnyTLS')
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()
    assert.equal(world.selection, '韩国-1')

    killNodes('韩国-1')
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
    killNodes('台湾-1')
    await revive()
    assert.equal(world.selection, '台湾-2')

    world.unreachable = new Set(['台湾-2'])
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()
    assert.equal(world.selection, '台湾-AnyTLS', '台湾-1 已恢复，但还在隔离期，不能马上被换回来')

    // 台湾-2 刚被验证过、也已出隔离期：被放行过的候选排在没被放行过的前面，所以让它连不通，才轮到隔离期满的台湾-1。
    world.unreachable = new Set(['台湾-AnyTLS', '台湾-2'])
    mock.timers.tick(10 * MINUTE_MS)
    await revive()
    assert.equal(world.selection, '台湾-1')
  })
})

describe('agy 存活守卫：拨测期间订阅被切走', () => {
  it('本轮的节点清单作废：不写 provider、不换出口，留一条警告', async () => {
    killNodes('台湾-1')
    // 前两次拨测核实 pin，之后是候选；候选拨测期间订阅切走。
    world.onLeafTest = (_test, count) => {
      if (count === 3) {
        world.profile = { current: 'p2' }
      }
    }

    await revive()

    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(callsStarting('change:'), [])
    assertLog('WARN pin 台湾-1 unreachable, but the profile changed meanwhile; keep it')
  })
})

describe('agy 存活守卫：同一结论的日志限速', () => {
  /** 整网不通：每个冷却期都核实一遍、每次都得出「候选全连不通」。 */
  async function reviveRepeatedly(times: number): Promise<void> {
    for (let attempt = 0; attempt < times; attempt++) {
      await revive()
      mock.timers.tick(REVIVE_COOLDOWN_MS)
    }
  }
  const noCandidateLogs = (): number =>
    world.logs.filter((line) => line.includes('none of 5 candidate(s) reachable')).length

  it('持续的故障在间隔内只写一条，间隔过后再写一条', async () => {
    killNodes(...NODES.map((node) => String(node.name)))

    await reviveRepeatedly(5)
    assert.equal(noCandidateLogs(), 1)

    mock.timers.tick(LIVENESS_LOG_INTERVAL_MS)
    await revive()
    assert.equal(noCandidateLogs(), 2)
  })

  it('换出口的结论每次都记：它有限频，不会刷屏', async () => {
    killNodes('台湾-1')
    await revive()

    assert.equal(world.logs.filter((line) => line.includes('switched to')).length, 1)
  })
})
