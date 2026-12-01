// [INPUT] sparkleGeminiLiveness（被测，每个用例重新加载）· sparkleGeminiLivenessRig（mihomo 控制器与日志的替身）· dedicatedGroupsRig 的开关替身 · dedicatedLivenessCore 的参数
// [OUTPUT] gemini专用 存活层的轮换接线断言：出口连得通而真实流量持续失败时固定下一个成员、保留期满交还内核，以及开关、provider、日志故障下的不动作
// [POS] 触发与拨测顺序见 sparkleGeminiLiveness.test.ts，轮换的决策规则见 sparkleGeminiExitRotation.test.ts；这里只钉死接线：失败条数从告警流进入，固定与交还经控制器。

import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { GATE_OPEN } from './dedicatedGroupsRig'
import { DEGRADED_FAILURE_THRESHOLD, LIVENESS_QUARANTINE_MS } from './dedicatedLivenessCore'
import type * as GeminiLiveness from './sparkleGeminiLiveness'
import {
  COOLDOWN_MS,
  NOW,
  drain,
  emit,
  failedDial,
  installMocks,
  loadLiveness,
  resetWorld,
  verdictLogs,
  world
} from './sparkleGeminiLivenessRig'

describe('sparkleGeminiLiveness 的降级轮换接线', () => {
  let liveness: typeof GeminiLiveness

  before(installMocks)

  beforeEach(() => {
    resetWorld()
    mock.timers.enable({ apis: ['Date'], now: NOW })
    liveness = loadLiveness()
  })

  afterEach(() => {
    mock.timers.reset()
  })

  describe('when the exit answers probes but real traffic keeps failing', () => {
    /** 第一次核实让存活层认识当前出口；之后同一出口上的失败才算它的。 */
    async function observeCurrentExit(): Promise<void> {
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()
      mock.timers.tick(COOLDOWN_MS)
    }

    it('pins the group to the next reachable member and gives it back after the hold', async () => {
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      await observeCurrentExit()

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME), DEGRADED_FAILURE_THRESHOLD)
      await drain()

      assert.deepEqual(world.pins, [
        { group: GEMINI_DEDICATED_GROUP_NAME, node: 'n2', options: { source: 'auto' } }
      ])
      assert.match(verdictLogs().join(''), /exit n1 failing real traffic, rotated to n2/)
      assert.deepEqual(world.unpins, [])
    })

    it('hands the group back to the kernel when the hold is over', async () => {
      // 保留期是真实的定时器：这条用例里把它也换成假的，才能推进到期。
      mock.timers.reset()
      mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      await observeCurrentExit()
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME), DEGRADED_FAILURE_THRESHOLD)
      await drain()
      assert.equal(world.pins.length, 1)

      mock.timers.tick(LIVENESS_QUARANTINE_MS - 1)
      await drain()
      assert.deepEqual(world.unpins, [], 'still held')

      mock.timers.tick(1)
      await drain()
      assert.deepEqual(world.unpins, [GEMINI_DEDICATED_GROUP_NAME])
      assert.match(verdictLogs().join(''), /released group=.* node=n2/)
    })

    it('does nothing for failures that stay below the threshold', async () => {
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      await observeCurrentExit()

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME), DEGRADED_FAILURE_THRESHOLD - 2)
      await drain()

      assert.deepEqual(world.pins, [])
    })

    it('does not rotate while the group is switched off', async () => {
      let open = true
      liveness.startSparkleGeminiLiveness(async () => open)
      await observeCurrentExit()
      open = false

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME), DEGRADED_FAILURE_THRESHOLD)
      await drain()

      assert.deepEqual(world.pins, [])
    })

    it('does not rotate while the provider is missing from the running config', async () => {
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      await observeCurrentExit()
      world.providerMissing = true

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME), DEGRADED_FAILURE_THRESHOLD)
      await drain()

      assert.deepEqual(world.pins, [])
    })

    it('still rotates when the log file cannot be written', async () => {
      world.logFails = true
      liveness.startSparkleGeminiLiveness(GATE_OPEN)
      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME))
      await drain()
      mock.timers.tick(COOLDOWN_MS)

      emit(failedDial(GEMINI_DEDICATED_GROUP_NAME), DEGRADED_FAILURE_THRESHOLD)
      await drain()

      assert.deepEqual(
        world.pins.map(({ node }) => node),
        ['n2']
      )
    })
  })
})
