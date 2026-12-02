// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProbeScenes::rejectPinInProduction/seedTenuredPin
// [OUTPUT] 被拒记忆的「写入点 × 读取点 × 入口域名轮换」漂移矩阵断言
// [POS] 被拒记忆的每个写入点与每个读取点，对「同一条线路」必须用同一个身份口径：机场刷新订阅会轮换线路的入口域名
// （指纹变、线路名不变）。这里每个写入点都走真实代码路径产出记忆、读回磁盘上的落盘结果（不自己造键），
// 再让订阅轮换入口，检查每个读取点是否仍把这条线路当成被拒——任何一处改用别的口径记或认，对应的格子就红。
// 新增写入点或读取点时必须在这里加一行：矩阵里没有它，就没有任何东西会发现它与别处的口径不一致。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { rejectPinInProduction, seedTenuredPin } from './sparkleAgyProbeScenes'
import {
  JP1,
  LOCATION,
  MINUTE_MS,
  NOW,
  TW2,
  addJapanNodes,
  cacheKey,
  cacheRecord,
  killNodes,
  outcomesByNode,
  readProviderMembers,
  readState,
  resetAgyDirs,
  resetWorld,
  restartProbe,
  runBootstrap,
  runDialFailureRevive,
  runDueDuty,
  useAgyRig,
  world,
  writeCache,
  writeState,
  type Proxy
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

/** 矩阵里被拒的线路：日本是首选地区，没被回避时每个读取点都会先挑它。 */
const LINE = '日本-1'

type Rejections = Record<string, number>

const rejectionsOnDisk = (): Rejections => (readState()?.rejections ?? {}) as Rejections

/** 机场刷新订阅：同一条线路换了入口域名——线路名不变，指纹变了。 */
const withRotatedEntry = (proxy: Proxy): Proxy =>
  String(proxy.name) === LINE ? { ...proxy, server: 'rotated.example.com' } : proxy

/** 订阅里这条线路当前的入口（轮换之后是轮换后的那一条）。 */
const subscribedLine = (): Proxy =>
  world.profileProxies.find((proxy) => String(proxy.name) === LINE) ?? JP1

interface Writer {
  label: string
  /** 跑一遍真实代码路径，让它把 `LINE` 记进被拒记忆。 */
  produce: () => Promise<void>
}

interface Reader {
  label: string
  /** 把世界摆成「这个读取点要在 `LINE` 与别的节点之间选」，跑完；返回它是否仍把 `LINE` 当成普通候选。 */
  treatsLineAsClean: (rejections: Rejections) => Promise<boolean>
}

const WRITERS: Writer[] = [
  {
    label: 'pin 复测被拒',
    produce: async () => {
      addJapanNodes([JP1])
      world.selection = LINE
      writeState({ pin: { name: LINE, sinceMs: NOW - 20 * MINUTE_MS }, lastPinCheckMs: 0 })
      outcomesByNode({ [LINE]: LOCATION })
      await runBootstrap(agy())
    }
  },
  {
    label: '生产证据判 pin 被拒',
    produce: async () => {
      addJapanNodes([JP1])
      world.selection = LINE
      seedTenuredPin({ pin: { name: LINE, sinceMs: NOW - 20 * MINUTE_MS } })
      rejectPinInProduction()
      await runDueDuty(agy())
    }
  },
  {
    label: '修复扫描里候选被拒',
    produce: async () => {
      addJapanNodes([JP1])
      outcomesByNode({ '台湾-1': LOCATION, [LINE]: LOCATION })
      await runBootstrap(agy())
    }
  },
  {
    label: '升级扫描里候选被拒',
    produce: async () => {
      addJapanNodes([JP1])
      writeState({ lastUpgradeScanMs: 0 })
      outcomesByNode({ [LINE]: LOCATION })
      await runBootstrap(agy())
    }
  }
]

const READERS: Reader[] = [
  {
    label: '存活守卫挑候选',
    treatsLineAsClean: async (rejections) => {
      writeState({ rejections })
      killNodes('台湾-1')
      await runDialFailureRevive(agy())
      return world.selection === LINE
    }
  },
  {
    label: '修复扫描排候选',
    treatsLineAsClean: async (rejections) => {
      writeState({ rejections, lastPinCheckMs: 0 })
      outcomesByNode({ '台湾-1': LOCATION })
      await runBootstrap(agy())
      return world.probedVia.includes(LINE)
    }
  },
  {
    label: 'provider 成员排序',
    treatsLineAsClean: async (rejections) => {
      // 台湾-2 是任何写入点都不会记下的节点：它是「没出过问题」的对照，没有它，被回避的节点之间只按先后排。
      writeCache({
        [cacheKey(subscribedLine())]: cacheRecord(true, 50),
        [cacheKey(TW2)]: cacheRecord(true, 100)
      })
      writeState({ rejections, lastPinCheckMs: 0 })
      await runBootstrap(agy())
      return readProviderMembers()?.[0] === LINE
    }
  },
  {
    label: '首选地区升级扫描选候选',
    treatsLineAsClean: async (rejections) => {
      writeState({ rejections, lastPinCheckMs: 0, lastUpgradeScanMs: 0 })
      await runBootstrap(agy())
      return world.probedVia.includes(LINE)
    }
  }
]

/**
 * 写入点（可省略）产出记忆 → 新进程、订阅按需轮换入口 → 读取点咨询这份记忆。
 * 世界与磁盘在写入点之后重来，只带着写入点落盘的记忆：读取点只能凭磁盘上的内容认出这条线路。
 */
async function consult(
  writer: Writer | undefined,
  reader: Reader,
  rotated: boolean
): Promise<boolean> {
  let rejections: Rejections = {}
  if (writer) {
    await writer.produce()
    rejections = rejectionsOnDisk()
    // 只认「记过这条线路」，不认键长什么样：键怎么记是被测的口径，不是矩阵的前提。
    assert.ok(
      Object.keys(rejections).some((key) => key.includes(LINE)),
      `${writer.label}：没有把 ${LINE} 记下来，矩阵无从检验`
    )
    resetWorld()
    resetAgyDirs()
  }
  addJapanNodes([JP1])
  if (rotated) {
    world.profileProxies = world.profileProxies.map(withRotatedEntry)
  }
  restartProbe()
  return reader.treatsLineAsClean(rejections)
}

const entryOf = (rotated: boolean): string => (rotated ? '入口已轮换' : '入口没变')

describe('被拒记忆的身份口径：灵敏度（没有记忆时，每个读取点都会选中这条线路）', () => {
  for (const reader of READERS) {
    for (const rotated of [false, true]) {
      it(`${reader.label}，${entryOf(rotated)}`, async () => {
        assert.equal(await consult(undefined, reader, rotated), true)
      })
    }
  }
})

for (const writer of WRITERS) {
  describe(`被拒记忆的身份口径：写入点「${writer.label}」`, () => {
    for (const reader of READERS) {
      for (const rotated of [false, true]) {
        it(`${reader.label}，${entryOf(rotated)}：仍回避这条线路`, async () => {
          assert.equal(await consult(writer, reader, rotated), false)
        })
      }
    }
  })
}
