// [INPUT] sparkleGeminiExitRotation（被测）· sparkleGeminiExitRotationRig（假时钟与假控制器）· dedicatedLivenessCore 的参数
// [OUTPUT] gemini专用 降级轮换的决策断言：何时判降级、轮换到谁、不碰用户固定、从自己的固定再次轮换并隔离被换下的出口
// [POS] 轮换只做固定与交还、不断连接；这里钉死它的决策。限频与到期交还见 sparkleGeminiExitRotationLifecycle.test.ts，触发接线见 sparkleGeminiLivenessRotation.test.ts。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEGRADED_FAILURE_THRESHOLD,
  DEGRADED_SETTLE_MS,
  DEGRADED_WINDOW_MS,
  LIVENESS_COOLDOWN_MS,
  LIVENESS_QUARANTINE_MS
} from './dedicatedLivenessCore'
import { MEMBERS, createRig } from './sparkleGeminiExitRotationRig'
import type { RotationGroup } from './sparkleGeminiExitRotation'

describe('sparkleGeminiExitRotation', () => {
  describe('deciding whether the exit is degraded', () => {
    it('has nothing to rotate when the group does not exist', async () => {
      const rig = createRig()
      rig.state.group = undefined

      assert.equal(await rig.rotate(), 'no-group')
    })

    it('does nothing while the failures since the exit took office stay below the threshold', async () => {
      const rig = createRig()
      await rig.observeExit()
      rig.advance(1_000)
      rig.fail(DEGRADED_FAILURE_THRESHOLD - 1)

      assert.equal(await rig.rotate(), 'not-degraded')
      assert.deepEqual(rig.tested, [], 'no probe is spent on a healthy exit')
      assert.deepEqual(rig.pins, [])
      assert.deepEqual(rig.logs, [])
    })

    it('does not count the failures that happened before the exit took office', async () => {
      const rig = createRig()
      rig.fail()
      rig.advance(1_000)

      assert.equal(await rig.rotate(), 'not-degraded', 'they belong to the exit that was replaced')
      rig.advance(DEGRADED_SETTLE_MS)
      rig.fail()
      assert.equal(await rig.rotate(), 'switched', 'fresh failures on the same exit do count')
    })

    it('does not count the failures recorded while a new exit is still settling in', async () => {
      const rig = createRig()
      await rig.rotate()
      rig.advance(DEGRADED_SETTLE_MS - 1)
      rig.fail()

      assert.equal(
        await rig.rotate(),
        'not-degraded',
        'the connections were started on the previous exit'
      )
      rig.advance(1)
      rig.fail()
      assert.equal(await rig.rotate(), 'switched', 'once it has settled in its failures count')
    })

    it('starts counting again when the kernel moves the group to another member', async () => {
      const rig = createRig()
      await rig.observeExit()
      rig.advance(1_000)
      rig.fail()
      // 存活核实纠正了存活标记，内核随即把组顺延到 n2：之后第一次看到它。
      rig.advance(5_000)
      rig.state.group = { now: 'n2', all: MEMBERS }

      assert.equal(await rig.rotate(), 'not-degraded', 'the failures were n1’s, n2 just took over')
      rig.advance(DEGRADED_SETTLE_MS)
      rig.fail()
      assert.equal(await rig.rotate(), 'switched', 'failures on n2 itself still count')
    })

    it('forgets failures that fell out of the window', async () => {
      const rig = createRig()
      await rig.observeExit()
      rig.advance(1_000)
      rig.fail()
      rig.advance(DEGRADED_WINDOW_MS + 1)

      assert.equal(await rig.rotate(), 'not-degraded')
    })
  })

  describe('rotating away', () => {
    async function degradedRig(overrides: Partial<RotationGroup> = {}) {
      const rig = createRig(overrides)
      await rig.observeExit()
      rig.advance(1_000)
      rig.fail()
      return rig
    }

    it('pins the first reachable member after the current one and holds it for the quarantine period', async () => {
      const rig = await degradedRig()
      rig.state.dead.add('n2')

      assert.equal(await rig.rotate(), 'switched')

      assert.deepEqual(rig.tested.slice(0, 1), ['n1'], 'the current exit is checked first')
      assert.deepEqual(rig.pins, ['n3'])
      assert.equal(rig.scheduled.length, 1)
      assert.equal(rig.scheduled[0].delayMs, LIVENESS_QUARANTINE_MS)
      assert.match(
        rig.logs.join(''),
        /exit n1 failing real traffic, rotated to n3 \(tested 4\); the group goes back to the kernel after 10min/
      )
    })

    it('leaves a current exit that is plainly unreachable to the kernel', async () => {
      const rig = await degradedRig()
      rig.state.dead.add('n1')

      assert.equal(await rig.rotate(), 'current-unreachable')
      assert.deepEqual(rig.pins, [])
      assert.deepEqual(rig.logs, [], 'the liveness walk already reports unreachable members')
    })

    it('keeps the exit and says so when no other member is reachable', async () => {
      const rig = await degradedRig()
      rig.state.dead = new Set(MEMBERS.slice(1))

      assert.equal(await rig.rotate(), 'no-candidate')
      assert.deepEqual(rig.pins, [])
      assert.match(
        rig.logs.join(''),
        /WARN exit n1 failing real traffic, none of 5 candidate\(s\) reachable; keep it/
      )
    })

    it('keeps the exit and records nothing when the controller refuses the pin', async () => {
      const rig = await degradedRig()
      rig.state.pinFailure = new Error('proxy not found')

      assert.equal(await rig.rotate(), 'switch-failed')
      assert.match(
        rig.logs.join(''),
        /WARN rotating from n1 to n2 failed err=proxy not found; keep it/
      )
      assert.deepEqual(rig.scheduled, [], 'nothing was pinned, so nothing to hand back')

      rig.state.pinFailure = undefined
      rig.advance(LIVENESS_COOLDOWN_MS)
      assert.equal(await rig.rotate(), 'switched', 'a failed attempt used no rotation quota')
      assert.deepEqual(rig.pins, ['n2'])
    })

    it('never pins over a node the user chose', async () => {
      const rig = await degradedRig({ now: 'n3', fixed: 'n3' })

      assert.equal(await rig.rotate(), 'user-pinned')
      assert.deepEqual(rig.pins, [])
      assert.deepEqual(rig.tested, [])
      assert.match(
        rig.logs.join(''),
        /WARN exit n3 failing real traffic, but the group is pinned to n3; keep it/
      )
    })
  })

  describe('rotating again from its own pin', () => {
    it('may replace a pin it set itself, quarantines both replaced exits and cancels the old release', async () => {
      const rig = createRig()
      await rig.observeExit()
      rig.advance(1_000)
      rig.fail()
      assert.equal(await rig.rotate(), 'switched')
      assert.deepEqual(rig.pins, ['n2'])

      rig.advance(LIVENESS_COOLDOWN_MS)
      rig.fail()
      assert.equal(await rig.rotate(), 'switched')

      assert.deepEqual(rig.pins, ['n2', 'n3'], 'n1 is quarantined, so n2 is replaced by n3, not n1')
      assert.equal(rig.scheduled[0].cancelled, true)
      assert.equal(rig.scheduled[1].cancelled, false)
    })

    it('brings a replaced exit back as a candidate once its quarantine is over', async () => {
      const rig = createRig()
      await rig.observeExit()
      rig.advance(1_000)
      rig.fail()
      await rig.rotate()
      rig.state.group = { now: 'n2', all: ['n2', 'n1', 'n3'], fixed: 'n2' }

      rig.advance(LIVENESS_QUARANTINE_MS - 1_001)
      rig.fail()
      assert.equal(await rig.rotate(), 'switched')
      assert.equal(rig.pins.at(-1), 'n3', 'n1 is still quarantined')

      rig.state.group = { now: 'n3', all: ['n3', 'n1', 'n2'], fixed: 'n3' }
      rig.advance(LIVENESS_COOLDOWN_MS)
      rig.fail()
      assert.equal(await rig.rotate(), 'switched')
      assert.equal(rig.pins.at(-1), 'n1', 'n1’s quarantine is over')
    })
  })
})
