// [INPUT] sparkleAgyProbe 的存活入口（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· dedicatedLivenessCore::LIVENESS_LOG_INTERVAL_MS · sparkleAgyLivenessCore::AGY_GUARD_VERIFY_BUDGET_MS · sparkleAgyProbeStallFixtures::STALLED_EXIT_MODEL_REJECTED · sparkleAgyReputation::AGY_PROOF_MEMORY_MS
// [OUTPUT] 存活守卫采纳出口的资格断言：被放行过的直接接手、没放行过的先用真实请求验证、验证全被拒就留在原出口、验证给不出结论才凭连得通硬换；落点的出口、日志、复测安排与台账互相印证
// [POS] 守卫「准入」的行为钉子：用户的出口只会落在被真实 agy 请求放行过的节点上，唯一的例外是验证手段给不出任何明确结论、
// 且在日志里明说的 `last-resort`。每个落点都过 `assertLanded`：出口、日志里的依据、未验证标记与复测时间、被拒记忆与台账必须说同一件事。
// 失联时的整体决策见 sparkleAgyLiveness.test.ts，采纳之后与真实 agy 请求的交接见 sparkleAgyLivenessHandoff.test.ts，纯规则见 sparkleAgyLivenessCore.test.ts。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { LIVENESS_LOG_INTERVAL_MS } from './dedicatedLivenessCore'
import { AGY_GUARD_VERIFY_BUDGET_MS } from './sparkleAgyLivenessCore'
import { STALLED_EXIT_MODEL_REJECTED } from './sparkleAgyProbeStallFixtures'
import { AGY_PROOF_MEMORY_MS } from './sparkleAgyReputation'
import {
  HANG,
  HOUR_MS,
  LOCATION,
  NOT_SIGNED_IN,
  NOW,
  TW2,
  assertLog,
  assertNoLog,
  cacheKey,
  cacheRecord,
  callsStarting,
  killNodes,
  outcomesByNode,
  persistedPin,
  readCache,
  readProviderMembers,
  readState,
  runDialFailureRevive,
  useAgyRig,
  world,
  writeCache,
  writeState
} from './sparkleAgyProbeRig'

const agy = useAgyRig()

const REVIVE_COOLDOWN_MS = 30_000
/** 台湾-1 是 pin；它连不通时，候选按地区顺位依次是这几个，一批拨测测前 4 个。 */
const CANDIDATES = ['台湾-2', '台湾-AnyTLS', '韩国-1', '新加坡-1', '美国-1']
const FIRST_BATCH = CANDIDATES.slice(0, 4)

const revive = (): Promise<boolean> => runDialFailureRevive(agy())

const numbersOf = (key: 'rejections' | 'proofs'): Record<string, number> =>
  (readState()?.[key] ?? {}) as Record<string, number>

/**
 * 守卫落在 `node` 上、依据是 `basis`：出口、日志里的依据、未验证标记与复测时间、被拒记忆与台账必须互相印证。
 * 放行过的与最后手段落点都带未验证标记、复测时间归零（下一拍立刻用真实请求定性）；验证通过的不带，复测记刚做过。
 */
function assertLanded(node: string, basis: 'proven' | 'verified' | 'last-resort'): void {
  assert.equal(world.selection, node)
  assert.equal(persistedPin()?.name, node)
  const switches = world.logs.filter((line) => line.includes('switched to'))
  assert.equal(switches.length, 1, switches.join(''))
  assert.ok(switches[0].includes(`switched to ${node} (tested `), switches[0])
  assert.ok(switches[0].includes(`, ${basis});`), switches[0])
  const verified = basis === 'verified'
  assert.equal(persistedPin()?.tentative, verified ? undefined : true)
  assert.equal(readState()?.lastPinCheckMs === 0, !verified)
  assert.ok(!(node in numbersOf('rejections')), '落点没有被拒证据')
  if (verified) {
    assert.ok(node in numbersOf('proofs'), '验证通过的结论记进了台账')
  }
}

/** 守卫留在原出口：出口、线上组、provider 都没动，也没有任何换出口的记录。 */
function assertStayed(): void {
  assert.equal(world.selection, '台湾-1')
  assert.equal(persistedPin()?.name, '台湾-1')
  assert.deepEqual(callsStarting('change:'), [])
  assert.deepEqual(callsStarting('close:'), [])
  assert.deepEqual(callsStarting('update:'), [])
  assertNoLog('switched to')
}

describe('守卫准入：被真实请求放行过的出口直接接手', () => {
  const proofs =
    (ageMs: number): (() => void) =>
    () =>
      writeState({ lastPinCheckMs: NOW, proofs: { '台湾-2': NOW - ageMs } })
  const seeds: Array<readonly [string, () => void]> = [
    ['实战台账里有放行记录', proofs(HOUR_MS)],
    ['台账的放行距到期只差 1 毫秒', proofs(AGY_PROOF_MEMORY_MS - 1)],
    [
      '探测缓存里有有效的「可用」结论',
      () => writeCache({ [cacheKey(TW2)]: cacheRecord(true, 80, HOUR_MS) })
    ]
  ]

  for (const [label, seed] of seeds) {
    it(`${label}：不拉起 agy，记为未验证，下一拍立刻复测`, async () => {
      seed()
      killNodes('台湾-1')

      assert.equal(await revive(), true)

      assertLanded('台湾-2', 'proven')
      assert.equal(world.spawns.length, 0, '放行过的出口不必现测')
    })
  }

  it('台账的放行刚到期就不算数：和没放行过的一样先验证', async () => {
    proofs(AGY_PROOF_MEMORY_MS)()
    killNodes('台湾-1')

    await revive()

    assertLanded('台湾-2', 'verified')
    assert.deepEqual(world.probedVia, ['台湾-2'])
  })

  it('被放行过的排在地区顺位靠前却没被放行过的前面', async () => {
    writeState({ proofs: { '韩国-1': NOW - HOUR_MS } })
    killNodes('台湾-1')

    await revive()

    assertLanded('韩国-1', 'proven')
    assert.equal(world.spawns.length, 0)
  })

  it('被放行过的出口连不通：它不是落点，也不发 agy 请求测它，改验证连得通的下一个', async () => {
    writeState({ proofs: { '台湾-2': NOW - HOUR_MS } })
    killNodes('台湾-1', '台湾-2')

    await revive()

    assertLanded('台湾-AnyTLS', 'verified')
    assert.deepEqual(world.probedVia, ['台湾-AnyTLS'])
  })
})

describe('守卫准入：没被放行过的出口先用真实请求验证', () => {
  it('验证通过才接手，结论入账；线上出口除了落点没被切到任何节点', async () => {
    killNodes('台湾-1')

    assert.equal(await revive(), true)

    assertLanded('台湾-2', 'verified')
    assert.deepEqual(world.probedVia, ['台湾-2'], '验证走隐藏通道，只测要采纳的那一个')
    assert.ok(callsStarting('change:').every((call) => call === 'change:台湾-2'))
    assert.equal(readCache()[cacheKey(TW2)].usable, true)
    assertLog('(tested 4, verified); verified by real agy request')
  })

  it('第一个候选被 Google 拒了：拒绝入被拒记忆、不进 provider，接着验证下一个', async () => {
    killNodes('台湾-1')
    outcomesByNode({ '台湾-2': LOCATION })

    await revive()

    assertLanded('台湾-AnyTLS', 'verified')
    assert.deepEqual(world.probedVia, ['台湾-2', '台湾-AnyTLS'])
    assert.ok('台湾-2' in numbersOf('rejections'))
    assert.ok(!('台湾-2' in numbersOf('proofs')))
    assert.ok(!readProviderMembers()?.includes('台湾-2'))
  })

  it('只验证连得通的候选：连不通的不发 agy 请求', async () => {
    killNodes('台湾-1', '台湾-2')

    await revive()

    assertLanded('台湾-AnyTLS', 'verified')
    assert.deepEqual(world.probedVia, ['台湾-AnyTLS'])
  })

  it('验证期间订阅被切走：验证的请求发了，但不写 provider、不换出口，留一条警告', async () => {
    killNodes('台湾-1')
    world.onSpawn = () => {
      world.profile = { current: 'p2' }
    }

    assert.equal(await revive(), false)

    assertStayed()
    assert.equal(world.spawns.length, 1)
    assertLog('WARN pin 台湾-1 unreachable, but the profile changed meanwhile; keep it')
  })
})

describe('守卫准入：连得通的候选都被 Google 拒了', () => {
  const rejectFirstBatch = (): void =>
    outcomesByNode(Object.fromEntries(FIRST_BATCH.map((name) => [name, LOCATION])))

  it('留在原出口什么都不动、只留一条警告；每个被拒的节点都记入被拒记忆', async () => {
    killNodes('台湾-1')
    rejectFirstBatch()

    assert.equal(await revive(), false)

    assertStayed()
    assert.deepEqual(world.probedVia, FIRST_BATCH)
    assert.deepEqual(Object.keys(numbersOf('rejections')).sort(), [...FIRST_BATCH].sort())
    assertLog(
      'WARN pin 台湾-1 unreachable, reachable candidate(s) were rejected by real agy requests (4 judged); keep it'
    )
  })

  it('下一次触发接着验证没试过的节点，不再碰已被拒的', async () => {
    killNodes('台湾-1')
    rejectFirstBatch()
    await revive()
    world.probedVia = []

    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()

    assertLanded('美国-1', 'verified')
    assert.deepEqual(world.probedVia, ['美国-1'])
  })

  it('留下来不占换出口的名额：连着 4 次留下后，下一次照常能换', async () => {
    rejectFirstBatch()
    for (const only of FIRST_BATCH) {
      world.unreachable = new Set(['台湾-1', ...CANDIDATES.filter((name) => name !== only)])
      mock.timers.tick(REVIVE_COOLDOWN_MS)
      assert.equal(await revive(), false, `只有 ${only} 连得通，它被拒`)
    }

    world.unreachable = new Set(['台湾-1'])
    mock.timers.tick(REVIVE_COOLDOWN_MS)

    assert.equal(await revive(), true)
    assertLanded('美国-1', 'verified')
  })

  it('同一个结论的警告在间隔内只写一条', async () => {
    killNodes('台湾-1')
    outcomesByNode(Object.fromEntries(CANDIDATES.map((name) => [name, LOCATION])))
    const warnings = (): number =>
      world.logs.filter((line) => line.includes('rejected by real agy requests')).length

    await revive()
    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()

    assert.equal(warnings(), 1)
    assert.ok(REVIVE_COOLDOWN_MS < LIVENESS_LOG_INTERVAL_MS)
  })

  it('「没有连得通的候选」与「候选都被拒了」是两个结论，各记各的警告', async () => {
    killNodes('台湾-1', ...CANDIDATES)
    await revive()
    world.unreachable = new Set(['台湾-1'])
    rejectFirstBatch()

    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()

    assertLog('none of 5 candidate(s) reachable; keep it')
    assertLog('rejected by real agy requests (4 judged); keep it')
  })
})

describe('守卫准入：验证里既有被拒的、也有没结论的', () => {
  it('验证手段是好的，没结论的多半是出口本身有毛病：不凭连得通硬换，下一次触发再验证', async () => {
    killNodes('台湾-1')
    world.outcomes = [LOCATION, HANG]

    assert.equal(await revive(), false)

    assertStayed()
    assert.deepEqual(world.probedVia, ['台湾-2', '台湾-AnyTLS'])
    assert.deepEqual(Object.keys(numbersOf('rejections')), ['台湾-2'], '只记明确被拒的')
    world.probedVia = []

    mock.timers.tick(REVIVE_COOLDOWN_MS)
    await revive()

    assertLanded('韩国-1', 'verified')
    assert.deepEqual(
      world.probedVia,
      ['韩国-1'],
      '试过没结论的排到后面，被拒的不再碰：每次触发都往前推进'
    )
  })
})

describe('守卫准入：验证给不出明确结论才凭连得通硬换', () => {
  it('探测账号没登录：验证手段不可用，接手连得通的第一个，明说是最后手段，不再往下试', async () => {
    killNodes('台湾-1')
    world.defaultOutcome = NOT_SIGNED_IN

    assert.equal(await revive(), true)

    assertLanded('台湾-2', 'last-resort')
    assert.equal(world.spawns.length, 1)
    assert.deepEqual(numbersOf('rejections'), {})
    assertLog('(tested 4, last-resort); real agy check next')
  })

  it('全是没结论的响应（出口卡死时 CLI 取不到模型目录）：试遍了也只能取顺位第一个', async () => {
    killNodes('台湾-1')
    world.defaultOutcome = STALLED_EXIT_MODEL_REJECTED

    await revive()

    assertLanded('台湾-2', 'last-resort')
    assert.deepEqual(world.probedVia, FIRST_BATCH)
    assert.deepEqual(numbersOf('rejections'), {})
  })

  it('试过却没结论的节点排在没试过的后面：落点是连得通且没被这次验证试过的', async () => {
    killNodes('台湾-1')
    world.outcomes = [STALLED_EXIT_MODEL_REJECTED, NOT_SIGNED_IN]

    await revive()

    assertLanded('台湾-AnyTLS', 'last-resort')
    assert.deepEqual(world.probedVia, ['台湾-2', '台湾-AnyTLS'])
  })

  it('先判了一个被拒、随后验证手段不可用：落点不会是刚被判被拒的节点', async () => {
    killNodes('台湾-1')
    world.outcomes = [LOCATION, NOT_SIGNED_IN]

    await revive()

    assertLanded('台湾-AnyTLS', 'last-resort')
    assert.ok('台湾-2' in numbersOf('rejections'))
  })

  it('验证的请求卡到预算用完：验证最多占用预算那么久，之后同样是最后手段', async () => {
    killNodes('台湾-1')
    outcomesByNode({ '台湾-2': HANG })

    await revive()

    assertLanded('台湾-AnyTLS', 'last-resort')
    assert.equal(world.logTimes.at(-1), NOW + AGY_GUARD_VERIFY_BUDGET_MS)
  })
})
