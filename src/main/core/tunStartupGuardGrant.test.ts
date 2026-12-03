import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import {
  PERMISSION_ERROR_LINE,
  RECOVERY_DEBOUNCE_MS,
  TUN_PERMISSION_TIMEOUT_MS,
  advance,
  loadTunStartupGuard,
  resetWorld,
  world
} from './tunStartupGuardWorld'

/** 授权框是用户屏幕上的真实窗口：没人再等它时必须被关掉，否则会残留并被下一次请求叠成多个。 */
const unansweredPrompt = (): Promise<void> =>
  new Promise<void>(() => {
    // 永不结算：用户一直没响应授权框
  })

describe('tunStartupGuard permission prompt lifecycle', () => {
  beforeEach(() => {
    resetWorld()
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  })

  afterEach(() => {
    mock.timers.reset()
  })

  describe('before the core starts', () => {
    it('keeps the prompt open while the user may still answer', async () => {
      world.grantImpl = unansweredPrompt
      const pending = loadTunStartupGuard().ensureTunCorePermissionBeforeStart()
      await settle()

      await advance(TUN_PERMISSION_TIMEOUT_MS - 1)

      assert.equal(world.grantSignals.length, 1)
      assert.equal(world.grantSignals[0]?.aborted, false)
      await advance(1)
      await pending
    })

    it('closes the prompt when the permission timeout expires', async () => {
      world.grantImpl = unansweredPrompt
      const pending = loadTunStartupGuard().ensureTunCorePermissionBeforeStart()
      await settle()

      await advance(TUN_PERMISSION_TIMEOUT_MS)
      await pending

      assert.equal(world.grantSignals[0]?.aborted, true)
    })

    it('closes the prompt when the grant fails, and after it succeeds there is nothing left open', async () => {
      world.grantImpl = async () => {
        throw new Error('user declined')
      }
      await loadTunStartupGuard().ensureTunCorePermissionBeforeStart()
      assert.equal(world.grantSignals[0]?.aborted, true)

      world.grantImpl = async () => undefined
      await loadTunStartupGuard().ensureTunCorePermissionBeforeStart()
      assert.equal(world.grantSignals[1]?.aborted, true)
    })
  })

  describe('recovering from a TUN permission error in the core log', () => {
    it('does not wait for an unanswered prompt forever: it closes it and falls back to the system proxy', async () => {
      world.grantImpl = unansweredPrompt
      const guard = loadTunStartupGuard()

      guard.watchTunStartupLogLine(PERMISSION_ERROR_LINE)
      await advance(RECOVERY_DEBOUNCE_MS)
      assert.equal(world.grantSignals.length, 1)
      assert.equal(world.grantSignals[0]?.aborted, false)

      await advance(TUN_PERMISSION_TIMEOUT_MS)

      assert.equal(world.grantSignals[0]?.aborted, true)
      assert.equal(world.restarts, 0)
      assert.deepEqual(world.sysProxyCalls, [[true, false]])
      assert.ok(world.logs.some((line) => line.includes('permission recovery failed')))
      assert.ok(world.notifications.some((item) => item.title.includes('TUN 启动失败')))
    })

    it('restarts the core after a successful grant and leaves no prompt open', async () => {
      const guard = loadTunStartupGuard()

      guard.watchTunStartupLogLine(PERMISSION_ERROR_LINE)
      await advance(RECOVERY_DEBOUNCE_MS)

      assert.equal(world.restarts, 1)
      assert.equal(world.grantSignals[0]?.aborted, true)
    })
  })
})
