// [INPUT] sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）
// [OUTPUT] 每次真实 pin 复测的日志行：结论、没出结论的原因、出口是否未验证、生产证据、连续无结论的轮数
// [POS] 事后要还原复测做了几次、几次没出结论、为什么没出结论，只能读这一行日志。
// 这里钉死每次真实复测恰好留一行；没到期的拍不写；日志写不出时复测照常记账。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import {
  HANG,
  INVOCATION_REJECTED,
  LOCATION,
  MINUTE_MS,
  NOT_SIGNED_IN,
  NOW,
  REFRESH_NETWORK_FAILED_LOG,
  TW1,
  adoptTaiwan2,
  assertLog,
  cacheKey,
  okAfter,
  oauthPrompt,
  outcomesByNode,
  productionEvidence,
  readCache,
  runBootstrap,
  runDueDuty,
  useAgyRig,
  world,
  writeState,
  type CliOutcome
} from './sparkleAgyProbeRig'
import { AGY_PIN_CHECK_INTERVAL_MS } from './sparkleAgyProbeCore'
import { STALLED_EXIT_MODEL_REJECTED } from './sparkleAgyProbeStallFixtures'

const agy = useAgyRig()

const checkLines = (): string[] => world.logs.filter((line) => line.includes('pin check'))

describe('agy pin 复测日志：每次真实复测恰好一行', () => {
  it('可用：写明出口、结论、耗时、是否未验证、生产证据与连续无结论的轮数', async () => {
    await runBootstrap(agy())

    assert.deepEqual(world.logs, [
      '[SparkleAgyProbe]: pin check 台湾-1 result=usable rtt=1ms tentative=no production=unobserved streak=0\n'
    ])
  })

  it('地区被拒要同节点再确认一次，但只算一次复测：写的是确认后的结论', async () => {
    world.outcomes = [LOCATION, okAfter(50)]

    await runBootstrap(agy())

    assert.equal(checkLines().length, 1)
    assertLog('pin check 台湾-1 result=usable rtt=50ms')
  })

  it('两次都被拒：结论是不可用，随后进入修复', async () => {
    outcomesByNode({ '台湾-1': LOCATION })

    await runBootstrap(agy())

    assertLog('pin check 台湾-1 result=unusable rtt=1ms tentative=no production=unobserved')
    assertLog('repair start')
  })

  describe('没出结论时写明原因，并累计连续无结论的轮数', () => {
    const noConclusion: Array<readonly [string, CliOutcome, string]> = [
      ['探测超时', HANG, 'timeout'],
      ['刷新登录令牌出错', oauthPrompt(REFRESH_NETWORK_FAILED_LOG), 'token-refresh'],
      [
        'CLI 退出了但没有可定性的响应',
        {
          kind: 'chunks',
          chunks: [{ stream: 'stderr', text: 'error: connection reset' }],
          code: 1
        },
        'http-500'
      ],
      // 出口卡死时 CLI 拿不到模型目录，以「模型选择被拒」收场：文案与探针失明一样，但这是出口的问题。
      ['出口卡死：CLI 拿不到模型目录', STALLED_EXIT_MODEL_REJECTED, 'http-500']
    ]

    for (const [label, outcome, cause] of noConclusion) {
      it(`${label}：result=unknown cause=${cause}`, async () => {
        outcomesByNode({ '台湾-1': outcome })

        await runBootstrap(agy())

        assertLog(`pin check 台湾-1 result=unknown cause=${cause}`)
        assertLog('streak=1')
      })
    }

    it('生产流量刚在这个出口上正常工作：这一轮不计入，日志里看得出为什么', async () => {
      writeState({ pin: { name: '台湾-1', sinceMs: NOW - 30 * MINUTE_MS } })
      world.evidence = productionEvidence({ lastActivityMs: NOW - 2 * MINUTE_MS })
      outcomesByNode({ '台湾-1': HANG })

      await runBootstrap(agy())

      assertLog('result=unknown cause=timeout')
      assertLog('production=healthy streak=0')
    })
  })

  describe('探测手段不可用：写明 fatal 与原因，整轮中止', () => {
    const unavailable: Array<readonly [string, CliOutcome, string]> = [
      ['agy CLI 起不来', { kind: 'error' }, 'cli-unavailable'],
      ['探测账号没登录', NOT_SIGNED_IN, 'not-signed-in'],
      ['CLI 拒绝了探测的调用方式', INVOCATION_REJECTED, 'probe-rejected']
    ]

    for (const [label, outcome, cause] of unavailable) {
      it(`${label}：result=fatal cause=${cause}`, async () => {
        world.defaultOutcome = outcome

        await runBootstrap(agy())

        assertLog(`pin check 台湾-1 result=fatal cause=${cause}`)
        assert.equal(checkLines().length, 1)
      })
    }
  })

  it('复测没到期的拍：不发探测，也不写这一行', async () => {
    await runBootstrap(agy())
    const lines = world.logs.length
    mock.timers.tick(5 * MINUTE_MS)

    await runDueDuty(agy())

    assert.equal(world.spawns.length, 1)
    assert.equal(world.logs.length, lines)
  })

  it('出口还没被真实请求验证：写 tentative=yes，定性之后的下一次复测写 tentative=no', async () => {
    await adoptTaiwan2(agy())

    await runDueDuty(agy())
    assertLog('pin check 台湾-2 result=usable rtt=1ms tentative=yes')

    mock.timers.tick(AGY_PIN_CHECK_INTERVAL_MS)
    await runDueDuty(agy())
    assertLog('pin check 台湾-2 result=usable rtt=1ms tentative=no')
  })

  it('日志写不出：复测照常记账，不因此中断', async () => {
    world.logFailure = true

    await runBootstrap(agy())

    assert.equal(readCache()[cacheKey(TW1)].usable, true)
    assert.equal(world.selection, '台湾-1')
    assert.deepEqual(world.logs, [])
  })
})
