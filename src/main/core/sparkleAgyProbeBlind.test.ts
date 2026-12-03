// [INPUT] sparkleAgyCli::requestNativeAgy · sparkleAgyProbe（经 sparkleAgyProbeRig 装配：假 agy CLI / mihomo / 配置，真实临时文件）· sparkleAgyProbeMethod::AGY_PROBE_METHOD · sparkleAgyProbeCore::AGY_PIN_CHECK_INTERVAL_MS
// [OUTPUT] 「探测手段失效」（探针失明）的行为断言：怎样判定、巡检怎样对待、手段变更后怎样重新复测
// [POS] CLI 在发请求之前就拒绝了探测的调用方式（如下线的模型、不存在的参数）时，对任何出口都得不出结论。
// 这不是「出口没跑通」：不能算进空轮次与退避、不能把没测过的节点记成「已试」，恢复之后下一轮必须立刻能修复。
// 状态里的退避与「已试」带着旧手段的结论，手段变更后整体作废，见 sparkleAgyState.test.ts 的单元断言与这里的端到端断言。

import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { AGY_PIN_CHECK_INTERVAL_MS } from './sparkleAgyProbeCore'
import { STALLED_EXIT_MODEL_REJECTED } from './sparkleAgyProbeStallFixtures'
import {
  AICODE_REJECTION_LOG,
  assertLog,
  assertNoLog,
  cacheKey,
  drive,
  INVOCATION_REJECTED,
  LOCATION,
  MINUTE_MS,
  NO_LOGIN_PROMPT_LOG,
  agyCli,
  NOW,
  OK,
  oauthPrompt,
  probeAlert,
  readCache,
  readState,
  runBootstrap,
  runDueDuty,
  TW1,
  TW2,
  useAgyRig,
  world,
  writeState,
  type CliOutcome
} from './sparkleAgyProbeRig'

const agy = useAgyRig()
const PROXY = 'http://127.0.0.1:18888'
const BLIND_NOTICE_ID = 'agy-probe-blind'

const request = () => drive(agyCli().requestNativeAgy(90_000, PROXY))

const printed = (stream: 'stdout' | 'stderr', text: string, code: number, log?: string) =>
  ({ kind: 'chunks', chunks: [{ stream, text }], code, log }) satisfies CliOutcome

describe('agy probe blindness: how a CLI run is classified', () => {
  it('calls a rejected model or effort blind, with the CLI text as evidence', async () => {
    world.defaultOutcome = INVOCATION_REJECTED

    const response = await request()

    assert.equal(response.kind, 'blind')
    assert.ok(response.kind === 'blind' && response.evidence.includes('invalid model selection'))
  })

  it('calls an unknown flag blind', async () => {
    world.defaultOutcome = printed('stdout', 'flags provided but not defined: -no-such-flag', 2)

    const response = await request()

    assert.equal(response.kind, 'blind')
  })

  it('finds the rejection in the CLI log when nothing was printed', async () => {
    world.defaultOutcome = {
      kind: 'chunks',
      chunks: [],
      code: 1,
      log: 'E1201 20:43:55.239343       1 printmode.go:311] Print mode: invalid model selection (--model "x" --effort "low"): unknown model'
    }

    const response = await request()

    assert.ok(response.kind === 'blind' && response.evidence.includes('unknown model'))
  })

  it('lets a sign-in problem win: the same run may also complain about other things', async () => {
    world.defaultOutcome = oauthPrompt(
      `${NO_LOGIN_PROMPT_LOG}\nE1201 20:43:55.239343       1 printmode.go:311] Print mode: invalid model selection`
    )

    const response = await request()

    assert.equal(response.kind, 'unauthenticated')
  })

  it('lets a location rejection win: that exit is judged by what Google said about it', async () => {
    world.defaultOutcome = printed(
      'stderr',
      'error: invalid model selection (--model "x")',
      1,
      AICODE_REJECTION_LOG
    )

    const response = await request()

    assert.ok(response.kind === 'response' && response.status === 400)
  })

  it('does not call it blind when the exit stalled the CLI: the model list never arrived through it', async () => {
    world.defaultOutcome = STALLED_EXIT_MODEL_REJECTED

    const response = await request()

    assert.ok(response.kind === 'response' && response.status === 500)
  })

  it('never calls a successful run blind, whatever its reply happens to say', async () => {
    world.defaultOutcome = printed(
      'stdout',
      'The phrase "invalid model selection" is a CLI error.',
      0
    )

    const response = await request()

    assert.ok(response.kind === 'response' && response.status === 200)
  })
})

describe('agy probe blindness: what a round does when it cannot measure', () => {
  /** 现场：在位的 pin 被地区拒绝（两次复测都是），而探测手段对每个候选都被 CLI 拒绝。 */
  async function runRoundWithBlindProbe(): Promise<void> {
    world.outcomes = [LOCATION, LOCATION]
    world.defaultOutcome = INVOCATION_REJECTED
    await runBootstrap(agy())
  }

  it('keeps the node it is on and says why, instead of reporting an empty scan', async () => {
    await runRoundWithBlindProbe()

    assertLog('the agy CLI rejected the probe invocation (')
    assertLog('scan aborted because the probe is unavailable; keep 台湾-2')
    assertNoLog('no node passed the real agy check')
    assert.equal(world.selection, '台湾-2')
  })

  it('holds a candidate whose exit stalls the CLI against that node and scans on, without pausing', async () => {
    const shown: string[] = []
    probeAlert().setAgyProbeNotifier({
      show: async (notice) => {
        shown.push(notice.id)
      },
      dismiss: () => {}
    })
    world.outcomes = [LOCATION, LOCATION]
    world.outcomeByNode = { '台湾-2': STALLED_EXIT_MODEL_REJECTED }

    await runBootstrap(agy())

    assertNoLog('rejected the probe invocation')
    assertNoLog('scan aborted because the probe is unavailable')
    assert.deepEqual(shown, [])
    assertLog('repaired pin 台湾-1 -> 台湾-AnyTLS')
    assert.equal(world.selection, '台湾-AnyTLS', 'the scan went past the stalled exit')
    assert.ok(
      cacheKey(TW2) in (readState()?.attempts as Record<string, number>),
      'the stalled exit counts as tried'
    )
  })

  it('does not count the round as empty and starts no back-off', async () => {
    await runRoundWithBlindProbe()

    const state = readState()
    assert.equal(state?.emptyRounds, 0)
    assert.equal(state?.repairSkipUntilMs, 0)
    assert.equal(state?.phase, 'repairing', 'the repair is still under way, not given up on')
  })

  it('does not mark candidates it could not measure as attempted, nor cache a verdict for them', async () => {
    await runRoundWithBlindProbe()

    assert.deepEqual(readState()?.attempts, {})
    assert.equal(readCache()[cacheKey(TW2)], undefined)
    assert.equal(readCache()[cacheKey(TW1)].usable, false, 'what the pin check measured is kept')
  })

  it('tells the user once that self-checks are paused, and takes it back when probing works again', async () => {
    const shown: string[] = []
    const dismissed: string[] = []
    probeAlert().setAgyProbeNotifier({
      show: async (notice) => {
        shown.push(notice.id)
      },
      dismiss: (id) => {
        dismissed.push(id)
      }
    })

    await runRoundWithBlindProbe()
    assert.deepEqual(shown, [BLIND_NOTICE_ID])
    assert.deepEqual(dismissed, [])

    mock.timers.tick(AGY_PIN_CHECK_INTERVAL_MS)
    world.defaultOutcome = OK
    await runDueDuty(agy())

    assert.deepEqual(shown, [BLIND_NOTICE_ID])
    assert.deepEqual(dismissed, [BLIND_NOTICE_ID])
  })

  it('repairs at the very next round once the probe works, as if the blind round never happened', async () => {
    await runRoundWithBlindProbe()

    mock.timers.tick(AGY_PIN_CHECK_INTERVAL_MS)
    world.outcomes = [LOCATION, LOCATION]
    world.defaultOutcome = OK
    await runDueDuty(agy())

    assertLog('repaired pin 台湾-2 -> ')
    assert.notEqual(world.selection, '台湾-2')
  })
})

describe('agy probe blindness: state left behind by another probe method', () => {
  const PIN = { name: '台湾-1', sinceMs: NOW - 30 * MINUTE_MS }
  /** 旧手段在这个现场留下的结论：连续落空后退避了 90 分钟，复测要等一个周期。 */
  const BACKED_OFF = {
    pin: PIN,
    lastPinCheckMs: NOW,
    phase: 'exhausted',
    emptyRounds: 4,
    repairSkipUntilMs: NOW + 90 * MINUTE_MS
  }

  it('re-checks and repairs at once, though the old back-off would have held for 90 minutes', async () => {
    writeState({ ...BACKED_OFF, probeMethod: '--model gemini-3.8-flash-low' })
    world.outcomes = [LOCATION, LOCATION]

    await runDueDuty(agy())

    assertLog('repaired pin 台湾-1 -> ')
    assert.equal(readState()?.emptyRounds, 0)
    assert.equal(readState()?.repairSkipUntilMs, 0)
  })

  it('leaves the same back-off alone when the current probe wrote it', async () => {
    writeState(BACKED_OFF)

    await runDueDuty(agy())

    assert.equal(world.spawns.length, 0)
    assertNoLog('repair start')
  })
})
