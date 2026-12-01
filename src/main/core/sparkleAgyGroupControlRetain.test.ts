// [INPUT] sparkleAgyGroupControl（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProviderFixtures::REGION_PRIORITY
// [OUTPUT] convergeAgyProvider 对「要保留的出口」的行为断言
// [POS] 存活守卫刚采纳、还没经真实 agy 请求验证的出口不在已验证池里：provider 收敛必须把它并回成员，
// 否则这次重载会把组从它身上挤走。其余收敛分支见 sparkleAgyGroupControl.test.ts。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { REGION_PRIORITY } from './sparkleAgyProviderFixtures'
import {
  NODES,
  TW1,
  cacheKey,
  cacheRecord,
  callsStarting,
  groupControl,
  readProviderMembers,
  useAgyRig,
  world
} from './sparkleAgyProbeRig'

useAgyRig()

describe('convergeAgyProvider：要保留的出口', () => {
  it('并回池里：池按已验证节点收窄时，它不被挤出 provider', async () => {
    const cache = new Map([[cacheKey(TW1), cacheRecord(true)]])
    world.members = ['台湾-1']

    const names = await groupControl().convergeAgyProvider(
      NODES,
      REGION_PRIORITY,
      cache,
      undefined,
      ['台湾-2']
    )

    assert.deepEqual(names, ['台湾-1', '台湾-2'])
    assert.deepEqual(readProviderMembers(), ['台湾-1', '台湾-2'])
    assert.deepEqual(callsStarting('update:'), ['update:sparkle-agy'])
  })

  it('没有要保留的出口时，同样的输入把池收窄到已验证节点', async () => {
    const cache = new Map([[cacheKey(TW1), cacheRecord(true)]])
    world.members = ['台湾-1', '台湾-2']

    const names = await groupControl().convergeAgyProvider(NODES, REGION_PRIORITY, cache)

    assert.deepEqual(names, ['台湾-1'])
    assert.deepEqual(readProviderMembers(), ['台湾-1'])
  })
})
