// [INPUT] sparkleAgyProbe 的存活入口（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProbeStallFixtures::STALLED_EXIT_MODEL_REJECTED
// [OUTPUT] 守卫准入的结局空间扫描：验证的每个候选可能的结局（通过 / 被拒 / 没结论 / 卡住 / 手段不可用）的所有组合，落点、被拒记忆与台账必须满足同一组不变量
// [POS] 单个场景只能证明「这一种结局」是对的；准入要保证的是一条对所有结局都成立的规则——用户的出口绝不会落在这次验证里被判被拒的节点上，
// 留下来当且仅当验证里有明确的拒绝、没有通过、验证手段也没坏。这里把三个候选的结局序列穷举一遍（验证到通过、卡住、手段不可用就停，
// 之后不会再有候选被测），每条序列都过同一组断言；规则改了，哪一条序列违反了不变量，名字里就写着。
// 逐个场景的行为见 sparkleAgyLivenessAdmission.test.ts。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { STALLED_EXIT_MODEL_REJECTED } from './sparkleAgyProbeStallFixtures'
import {
  HANG,
  LOCATION,
  NOT_SIGNED_IN,
  OK,
  killNodes,
  persistedPin,
  readState,
  runDialFailureRevive,
  useAgyRig,
  world,
  type CliOutcome
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

type Step = 'ok' | 'rejected' | 'unknown' | 'hang' | 'fatal'

const STEPS: readonly Step[] = ['ok', 'rejected', 'unknown', 'hang', 'fatal']

const OUTCOME: Record<Step, CliOutcome> = {
  ok: OK,
  rejected: LOCATION,
  unknown: STALLED_EXIT_MODEL_REJECTED,
  hang: HANG,
  fatal: NOT_SIGNED_IN
}

/** 验证接着往下测的只有「被拒」与「没结论」：通过就采纳，卡住把预算用完，手段不可用中止验证。 */
const CONTINUES: ReadonlySet<Step> = new Set(['rejected', 'unknown'])

/** 连得通的候选恰好是前三个：台湾-2、台湾-AnyTLS、韩国-1。 */
const REACHABLE = ['台湾-2', '台湾-AnyTLS', '韩国-1']

function* sequences(length: number, prefix: Step[] = []): Generator<Step[]> {
  if (prefix.length === length) {
    yield prefix
    return
  }
  for (const step of STEPS) {
    const next = [...prefix, step]
    if (CONTINUES.has(step)) {
      yield* sequences(length, next)
    } else {
      yield next
    }
  }
}

const keysOf = (key: 'rejections' | 'proofs'): string[] =>
  Object.keys((readState()?.[key] ?? {}) as Record<string, number>).sort()

/** 守卫采纳了谁、依据是什么；留在原出口返回 undefined。 */
function landing(): { node: string; basis: string } | undefined {
  const line = world.logs.find((entry) => entry.includes('switched to'))
  const match = line?.match(/switched to (.+) \(tested \d+, ([a-z-]+)\)/)
  return match ? { node: match[1], basis: match[2] } : undefined
}

describe('守卫准入：验证结局的所有组合', () => {
  for (const steps of sequences(REACHABLE.length)) {
    it(`验证结局 ${steps.join(' → ')}`, async () => {
      killNodes('台湾-1', '新加坡-1', '美国-1')
      world.outcomes = steps.map((step) => OUTCOME[step])

      const switched = await runDialFailureRevive(agy())

      const probed = world.probedVia
      assert.deepEqual(
        probed,
        REACHABLE.slice(0, steps.length),
        '每一步结局对应一次探测，终止之后不再探测'
      )
      const probedWhere = (wanted: Step): string[] =>
        probed.filter((_, index) => steps[index] === wanted).sort()
      const rejected = probedWhere('rejected')
      assert.deepEqual(keysOf('rejections'), rejected, '被拒记忆只记被判被拒的')
      assert.deepEqual(keysOf('proofs'), probedWhere('ok'), '台账只记通过的')

      const stays = !steps.includes('ok') && !steps.includes('fatal') && rejected.length > 0
      assert.equal(switched, !stays, '留下来当且仅当：有明确的拒绝、没有通过、验证手段没坏')
      const landed = landing()
      assert.equal(landed !== undefined, switched)
      assert.equal(persistedPin()?.name, landed?.node ?? '台湾-1')
      if (landed === undefined) {
        return
      }
      assert.ok(!rejected.includes(landed.node), `落在了这次验证判被拒的 ${landed.node}`)
      if (steps.includes('ok')) {
        assert.equal(landed.basis, 'verified')
        assert.equal(steps[probed.indexOf(landed.node)], 'ok', '通过的才是验证采纳的')
      } else {
        assert.equal(landed.basis, 'last-resort')
      }
    })
  }
})
