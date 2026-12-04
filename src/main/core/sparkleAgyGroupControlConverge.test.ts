// [INPUT] sparkleAgyGroupControl（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProviderFixtures::REGION_PRIORITY
// [OUTPUT] convergeAgyProvider 的行为断言：收敛分支、要保留的出口、实战台账对成员的作用
// [POS] provider 收敛到目标集合：没变不写盘不重载、有变写盘重载并按需断开旧连接；
// 存活守卫刚采纳、还没经真实 agy 请求验证的出口不在已验证池里，收敛必须把它并回成员，否则这次重载会把组从它身上挤走；
// 实战台账记着被放行的节点即使缓存里已没有记录也留在池里。其余组操作分支见 sparkleAgyGroupControl.test.ts。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AgyNodeProbeCache, AgyProxyRecord } from './sparkleAgyProviderCore'
import { REGION_PRIORITY } from './sparkleAgyProviderFixtures'
import {
  AGY_GROUP,
  HK1,
  HOUR_MS,
  NODES,
  NOW,
  POOL,
  TW1,
  cacheKey,
  cacheRecord,
  callsStarting,
  groupControl,
  readProviderMembers,
  useAgyRig,
  world
} from './sparkleAgyProbeRig'

const DETAIL = `detail:${AGY_GROUP}`
const CLOSE = `close:${AGY_GROUP}`

useAgyRig()

function converge(
  proxies: readonly AgyProxyRecord[],
  options: {
    cache?: AgyNodeProbeCache
    proofs?: Map<string, number>
    retain?: readonly string[]
  } = {}
): Promise<string[]> {
  return groupControl().convergeAgyProvider({
    proxies,
    regionPriority: REGION_PRIORITY,
    probeCache: options.cache,
    proofs: options.proofs ?? new Map(),
    retain: options.retain
  })
}

describe('convergeAgyProvider：provider 收敛到目标集合', () => {
  it('没有任何节点有资格进 agy 池：返回空数组，不写盘不重载', async () => {
    const names = await converge([HK1])

    assert.deepEqual(names, [])
    assert.deepEqual(callsStarting('update:'), [])
    assert.equal(readProviderMembers(), undefined)
  })

  it('成员集合没变：不写盘不重载', async () => {
    const names = await converge(NODES)

    assert.deepEqual(names, POOL)
    assert.deepEqual(callsStarting('update:'), [])
    assert.equal(readProviderMembers(), undefined)
  })

  it('成员数一样但有一个不同：照样写盘并重载', async () => {
    world.members = [...POOL.slice(0, 5), '旧节点']

    const names = await converge(NODES)

    assert.deepEqual(names, POOL)
    assert.deepEqual(readProviderMembers(), POOL)
    assert.deepEqual(callsStarting('update:'), ['update:sparkle-agy'])
    assert.deepEqual(world.members, POOL)
  })

  it('重载让组选择变了：断开旧连接', async () => {
    const cache = new Map([[cacheKey(TW1), cacheRecord(false)]])

    const names = await converge(NODES, { cache })

    // 台湾-1 被移出池子，mihomo 把选择落到第一个成员 台湾-2。
    assert.deepEqual(names, POOL.slice(1))
    assert.equal(world.selection, '台湾-2')
    assert.deepEqual(world.calls, [DETAIL, DETAIL, 'update:sparkle-agy', DETAIL, CLOSE])
  })

  it('重载没改变组选择：不断连', async () => {
    world.members = POOL.slice(0, 5)

    await converge(NODES)

    assert.deepEqual(callsStarting('close:'), [])
  })

  it('重载后断连失败不影响结果', async () => {
    const cache = new Map([[cacheKey(TW1), cacheRecord(false)]])
    world.closeFailure = true

    const names = await converge(NODES, { cache })

    assert.deepEqual(names, POOL.slice(1))
    assert.deepEqual(callsStarting('close:'), [CLOSE])
  })

  it('provider 重载失败会抛给调用方（由巡检统一记日志）', async () => {
    world.members = POOL.slice(0, 5)
    world.updateFailure = { reason: new Error('mihomo is down') }

    await assert.rejects(converge(NODES), /mihomo is down/)
  })
})

describe('convergeAgyProvider：要保留的出口', () => {
  it('并回池里：池按已验证节点收窄时，它不被挤出 provider', async () => {
    const cache = new Map([[cacheKey(TW1), cacheRecord(true)]])
    world.members = ['台湾-1']

    const names = await converge(NODES, { cache, retain: ['台湾-2'] })

    assert.deepEqual(names, ['台湾-1', '台湾-2'])
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-2'])
    assert.deepEqual(callsStarting('update:'), ['update:sparkle-agy'])
  })

  it('没有要保留的出口时，同样的输入把池收窄到已验证节点', async () => {
    const cache = new Map([[cacheKey(TW1), cacheRecord(true)]])
    world.members = ['台湾-1', '台湾-2']

    const names = await converge(NODES, { cache })

    assert.deepEqual(names, ['台湾-1'])
    assert.deepEqual(readProviderMembers(), ['台湾-1'])
  })
})

describe('convergeAgyProvider：实战台账', () => {
  it('缓存里没有任何记录时，台账记着放行的节点就是池：不退回全员冷启动', async () => {
    const proofs = new Map([['韩国-1', NOW - HOUR_MS]])

    const names = await converge(NODES, { proofs })

    assert.deepEqual(names, ['韩国-1'])
    assert.deepEqual(readProviderMembers(), ['韩国-1'])
  })

  it('与缓存里仍有效的放行并在一起：有样本的在前，只有台账的在后', async () => {
    const cache = new Map([[cacheKey(TW1), cacheRecord(true)]])
    const proofs = new Map([['韩国-1', NOW - HOUR_MS]])

    const names = await converge(NODES, { cache, proofs })

    assert.deepEqual(names, ['台湾-1', '韩国-1'])
  })

  it('缓存里更新的「不可用」结论推翻更早的台账放行', async () => {
    const cache = new Map([[cacheKey(TW1), cacheRecord(false, 100, 10 * 60_000)]])
    const proofs = new Map([
      ['台湾-1', NOW - 3 * HOUR_MS],
      ['韩国-1', NOW - HOUR_MS]
    ])

    const names = await converge(NODES, { cache, proofs })

    assert.deepEqual(names, ['韩国-1'])
  })
})
