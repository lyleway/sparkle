// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）
// [OUTPUT] 实战台账的「写入点 × 读取点 × 入口域名轮换」漂移矩阵断言
// [POS] 台账的每个写入点与每个读取点，对「同一条线路」必须用同一个身份口径（节点名），并且不依赖探测缓存：
// 缓存 12 小时就过期、机场刷新订阅会轮换入口域名（指纹变、线路名不变），台账要在这两种情形下照样认得出这条线路被放行过。
// 与被拒记忆的矩阵（sparkleAgyProbeDrift.test.ts）是一对：那边钉「记得住坏的」，这边钉「记得住好的」。
// 每个写入点都走真实代码路径产出台账、读回磁盘上的落盘结果（不自己造键），世界与磁盘随后重来、只带着台账（没有探测缓存），
// 再让订阅按需轮换入口，检查每个读取点是否仍把这条线路当成被放行过——任何一处改用别的口径记或认，对应的格子就红。
// 新增写入点或读取点时必须在这里加一行：矩阵里没有它，就没有任何东西会发现它与别处的口径不一致。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  JP1,
  JP2,
  LOCATION,
  MINUTE_MS,
  NOW,
  addJapanNodes,
  killNodes,
  outcomesByNode,
  readProviderMembers,
  readState,
  resetAgyDirs,
  resetWorld,
  restartProbe,
  runBootstrap,
  runDialFailureRevive,
  useAgyRig,
  world,
  writeState,
  type Proxy
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

/** 矩阵里被放行的线路：日本是首选地区，没有放行记录时它也排在前面，所以读取点要靠「有没有现测」「进没进池」来区分。 */
const LINE = '日本-1'

type Proofs = Record<string, number>

const proofsOnDisk = (): Proofs => (readState()?.proofs ?? {}) as Proofs

/** 机场刷新订阅：同一条线路换了入口域名——线路名不变，指纹变了。 */
const withRotatedEntry = (proxy: Proxy): Proxy =>
  String(proxy.name) === LINE ? { ...proxy, server: 'rotated.example.com' } : proxy

interface Writer {
  label: string
  /** 跑一遍真实代码路径，让真实 agy 请求把 `LINE` 判为可用、记进台账。 */
  produce: () => Promise<void>
}

interface Reader {
  label: string
  /** 把世界摆成「这个读取点要在 `LINE` 与别的节点之间选」，跑完；返回它是否把 `LINE` 当成被放行过的。 */
  treatsLineAsProven: (proofs: Proofs) => Promise<boolean>
}

const WRITERS: Writer[] = [
  {
    label: 'pin 复测通过',
    produce: async () => {
      addJapanNodes([JP1])
      world.selection = LINE
      writeState({ pin: { name: LINE, sinceMs: NOW - 20 * MINUTE_MS }, lastPinCheckMs: 0 })
      await runBootstrap(agy())
    }
  },
  {
    label: '修复扫描里候选通过',
    produce: async () => {
      addJapanNodes([JP1])
      outcomesByNode({ '台湾-1': LOCATION })
      await runBootstrap(agy())
    }
  },
  {
    label: '升级扫描里候选通过',
    produce: async () => {
      addJapanNodes([JP1])
      writeState({ lastUpgradeScanMs: 0 })
      await runBootstrap(agy())
    }
  },
  {
    label: '守卫验证通过',
    produce: async () => {
      addJapanNodes([JP1])
      killNodes('台湾-1')
      await runDialFailureRevive(agy())
    }
  }
]

const READERS: Reader[] = [
  {
    label: '存活守卫挑候选',
    treatsLineAsProven: async (proofs) => {
      writeState({ proofs, lastPinCheckMs: NOW })
      killNodes('台湾-1')
      await runDialFailureRevive(agy())
      return world.selection === LINE && world.spawns.length === 0
    }
  },
  {
    label: 'provider 成员',
    treatsLineAsProven: async (proofs) => {
      writeState({ proofs, lastPinCheckMs: 0 })
      await runBootstrap(agy())
      return readProviderMembers()?.includes(LINE) === true
    }
  },
  {
    label: '修复扫描的地区内排序',
    treatsLineAsProven: async (proofs) => {
      // 同在日本的 日本-2 排在订阅里 LINE 的前面：没有放行记录时，修复扫描先试它。
      world.profileProxies = [JP2, ...world.profileProxies]
      world.members = [...world.members, String(JP2.name)]
      writeState({ proofs, lastPinCheckMs: 0 })
      outcomesByNode({ '台湾-1': LOCATION })
      await runBootstrap(agy())
      return world.probedVia.find((node) => node !== '台湾-1') === LINE
    }
  }
]

/**
 * 写入点（可省略）产出台账 → 新进程、订阅按需轮换入口 → 读取点咨询这份台账。
 * 世界与磁盘在写入点之后重来，只带着写入点落盘的台账：读取点只能凭磁盘上的内容认出这条线路，探测缓存是空的。
 */
async function consult(
  writer: Writer | undefined,
  reader: Reader,
  rotated: boolean
): Promise<boolean> {
  let proofs: Proofs = {}
  if (writer) {
    await writer.produce()
    proofs = proofsOnDisk()
    // 只认「记过这条线路」，不认键长什么样：键怎么记是被测的口径，不是矩阵的前提。
    assert.ok(
      Object.keys(proofs).some((key) => key.includes(LINE)),
      `${writer.label}：没有把 ${LINE} 记进台账，矩阵无从检验`
    )
    resetWorld()
    resetAgyDirs()
  }
  addJapanNodes([JP1])
  if (rotated) {
    world.profileProxies = world.profileProxies.map(withRotatedEntry)
  }
  restartProbe()
  return reader.treatsLineAsProven(proofs)
}

const entryOf = (rotated: boolean): string => (rotated ? '入口已轮换' : '入口没变')

describe('台账的身份口径：灵敏度（没有台账时，没有读取点会把这条线路当成被放行过的）', () => {
  for (const reader of READERS) {
    for (const rotated of [false, true]) {
      it(`${reader.label}，${entryOf(rotated)}`, async () => {
        assert.equal(await consult(undefined, reader, rotated), false)
      })
    }
  }
})

for (const writer of WRITERS) {
  describe(`台账的身份口径：写入点「${writer.label}」`, () => {
    for (const reader of READERS) {
      for (const rotated of [false, true]) {
        it(`${reader.label}，${entryOf(rotated)}：仍认得这条线路被放行过`, async () => {
          assert.equal(await consult(writer, reader, rotated), true)
        })
      }
    }
  })
}
