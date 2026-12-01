// [INPUT] sparkleGeminiExitRotation（被测）· sparkleGeminiExitRotationRig（假时钟与假控制器）· dedicatedLivenessCore 的参数 · groupFailoverEngineHarness::flush
// [OUTPUT] gemini专用 降级轮换的生命周期断言：窗口内换出口限频与限速日志、保留期满交还内核、用户或内核改动固定后不覆盖、读写失败时保留归属并重试、与在跑的轮换串行
// [POS] 固定是临时的：谁做的谁交还，且不能泄漏成永久固定。决策规则见 sparkleGeminiExitRotation.test.ts。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import {
  DEGRADED_SETTLE_MS,
  LIVENESS_COOLDOWN_MS,
  LIVENESS_LOG_INTERVAL_MS,
  LIVENESS_QUARANTINE_MS,
  LIVENESS_SWITCH_LIMIT,
  LIVENESS_SWITCH_WINDOW_MS
} from './dedicatedLivenessCore'
import { flush } from './groupFailoverEngineHarness'
import { MEMBERS, createRig } from './sparkleGeminiExitRotationRig'

describe('sparkleGeminiExitRotation 的生命周期', () => {
  describe('the rotation quota', () => {
    it('allows a few rotations per window, then keeps the exit and says so once', async () => {
      const rig = createRig()
      await rig.observeExit()
      for (let rotation = 0; rotation < LIVENESS_SWITCH_LIMIT; rotation++) {
        rig.advance(DEGRADED_SETTLE_MS)
        rig.fail()
        assert.equal(await rig.rotate(), 'switched')
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        rig.advance(LIVENESS_COOLDOWN_MS)
        rig.fail()
        assert.equal(await rig.rotate(), 'rate-limited')
      }

      const warnings = rig.logs.filter((line) => line.includes('rotations already happened'))
      assert.equal(warnings.length, 1, 'the same conclusion is logged once per interval')
      assert.match(warnings[0], /but 3 rotations already happened within 30min; keep it/)
      assert.equal(rig.pins.length, LIVENESS_SWITCH_LIMIT)
    })

    it('recovers once the window has passed, and logs the conclusion again after the log interval', async () => {
      const rig = createRig()
      await rig.observeExit()
      for (let rotation = 0; rotation < LIVENESS_SWITCH_LIMIT; rotation++) {
        rig.advance(DEGRADED_SETTLE_MS)
        rig.fail()
        await rig.rotate()
      }
      rig.advance(LIVENESS_LOG_INTERVAL_MS)
      rig.fail()
      assert.equal(await rig.rotate(), 'rate-limited')
      rig.advance(LIVENESS_LOG_INTERVAL_MS)
      rig.fail()
      assert.equal(await rig.rotate(), 'rate-limited')
      assert.equal(rig.logs.filter((line) => line.includes('rotations already happened')).length, 2)

      rig.advance(LIVENESS_SWITCH_WINDOW_MS)
      rig.fail()
      assert.equal(await rig.rotate(), 'switched')
    })
  })

  describe('handing the group back', () => {
    async function rotatedRig() {
      const rig = createRig()
      await rig.observeExit()
      rig.advance(1_000)
      rig.fail()
      await rig.rotate()
      return rig
    }

    it('unpins when the hold is over and the pin is still its own', async () => {
      const rig = await rotatedRig()

      rig.scheduled[0].task()
      await flush()

      assert.deepEqual(rig.unpins, ['n2'])
      assert.match(
        rig.logs.join(''),
        new RegExp(`released group=${GEMINI_DEDICATED_GROUP_NAME} node=n2`)
      )
    })

    it('does not touch a pin the user changed in the meantime', async () => {
      const rig = await rotatedRig()
      rig.state.group = { now: 'n5', all: MEMBERS, fixed: 'n5' }

      rig.scheduled[0].task()
      await flush()

      assert.deepEqual(rig.unpins, [])
      await rig.observeExit()
      rig.fail()
      assert.equal(await rig.rotate(), 'user-pinned', 'it no longer claims the pin')
    })

    it('stops owning the pin once the kernel dropped it by itself', async () => {
      const rig = await rotatedRig()
      rig.state.group = { now: 'n3', all: MEMBERS }

      rig.scheduled[0].task()
      await flush()

      assert.deepEqual(rig.unpins, [])
    })

    it('keeps the claim and tries again after another hold when the kernel cannot be reached', async () => {
      const rig = await rotatedRig()
      rig.state.loadFailure = new Error('controller down')

      rig.scheduled[0].task()
      await flush()

      assert.equal(rig.scheduled.length, 2, 'another release is scheduled')
      assert.equal(rig.scheduled[1].delayMs, LIVENESS_QUARANTINE_MS)
      assert.match(rig.logs.join(''), /release failed group=.* err=controller down/)

      rig.state.loadFailure = undefined
      rig.scheduled[1].task()
      await flush()
      assert.deepEqual(rig.unpins, ['n2'])
    })

    it('keeps the claim when unpinning fails, and retries', async () => {
      const rig = await rotatedRig()
      rig.state.unpinFailure = new Error('socket closed')

      rig.scheduled[0].task()
      await flush()
      assert.equal(rig.scheduled.length, 2)

      rig.state.unpinFailure = undefined
      rig.scheduled[1].task()
      await flush()
      assert.deepEqual(rig.unpins, ['n2'])
    })

    it('lets a rotation that is already running finish before a due release runs', async () => {
      const rig = await rotatedRig()
      rig.advance(LIVENESS_COOLDOWN_MS)
      rig.fail()
      let unblock: () => void = () => undefined
      rig.hooks.onTest = () =>
        new Promise<void>((resolve) => {
          unblock = resolve
          rig.hooks.onTest = undefined
        })

      const rotating = rig.rotate()
      await flush()
      rig.scheduled[0].task()
      await flush()
      assert.deepEqual(rig.unpins, [], 'the release waits in the queue')

      unblock()
      assert.equal(await rotating, 'switched')
      await flush()

      assert.deepEqual(rig.pins, ['n2', 'n3'])
      assert.deepEqual(rig.unpins, [], 'the stale release of n2 must not unpin the fresh pin on n3')
    })
  })
})
