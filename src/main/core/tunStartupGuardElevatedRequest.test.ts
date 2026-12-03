import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { TUN_PERMISSION_LOG_INTERVAL_MS } from './coreReadinessGateCore'
import {
  TUN_PERMISSION_TIMEOUT_MS,
  advance,
  loadTunStartupGuard,
  resetWorld,
  world
} from './tunStartupGuardWorld'

/** 用户一直没响应授权框：永不结算。 */
const unansweredPrompt = (): Promise<void> =>
  new Promise<void>(() => {
    // 永不结算
  })

const failingGrant = async (): Promise<void> => {
  throw new Error('user declined')
}

const fallbackWording = /系统代理兜底|授权超时/

/** 日志里的就绪轨迹：各阶段结论依次出现的顺序，连续重复（等待进度）折叠成一项。 */
const readinessTrail = (): string[] =>
  world.logs
    .flatMap((line) => {
      const outcome = /outcome=(\w+)/.exec(line)?.[1]
      if (outcome) return [outcome]
      if (line.includes('pre-start permission grant skipped')) return ['skipped-start']
      if (line.includes('elevated core permission not granted')) return ['not-granted']
      return []
    })
    .filter((entry, index, all) => entry !== all[index - 1])

const awaitingLines = (): number =>
  world.logs.filter((line) => line.includes('outcome=awaiting_permission')).length

describe('requestElevatedCorePermission: the permission an elevated core needs, asked before anything is stopped', () => {
  beforeEach(() => {
    resetWorld()
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it('judges by the mode the core is about to run in: elevated needs setuid although the config still says service', async () => {
    world.mode = 'service'
    world.hasSetuid = false

    const outcome = await loadTunStartupGuard().requestElevatedCorePermission()

    assert.equal(outcome, 'ready')
    assert.deepEqual(world.grants, [['mihomo']])
  })

  it('asks for the enabled core', async () => {
    world.core = 'mihomo-alpha'

    await loadTunStartupGuard().requestElevatedCorePermission()

    assert.deepEqual(world.grants, [['mihomo-alpha']])
  })

  it('asks for nothing when tun is off', async () => {
    world.tunEnabled = false

    const outcome = await loadTunStartupGuard().requestElevatedCorePermission()

    assert.equal(outcome, 'ready')
    assert.deepEqual(world.grants, [])
    assert.equal(world.setuidChecks, 0)
    assert.deepEqual(world.notifications, [])
  })

  it('asks for nothing when the core already carries setuid', async () => {
    world.hasSetuid = true

    const outcome = await loadTunStartupGuard().requestElevatedCorePermission()

    assert.equal(outcome, 'ready')
    assert.deepEqual(world.grants, [])
    assert.deepEqual(world.notifications, [])
  })

  it('does not ask on Windows, where the elevated core runs through a scheduled task', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const outcome = await loadTunStartupGuard().requestElevatedCorePermission()

      assert.equal(outcome, 'ready')
      assert.deepEqual(world.grants, [])
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  it('is ready after the grant, and touches neither the config nor the system proxy', async () => {
    const outcome = await loadTunStartupGuard().requestElevatedCorePermission()

    assert.equal(outcome, 'ready')
    assert.deepEqual(world.patches, [])
    assert.deepEqual(world.sysProxyCalls, [])
    assert.ok(world.logs.some((line) => line.includes('core permission granted')))
    assert.equal(world.grantSignals[0]?.aborted, true, 'nothing is left open after the grant')
  })

  it('is declined when the grant fails, and changes nothing: no system proxy, no config, no fallback message', async () => {
    world.grantImpl = failingGrant

    const outcome = await loadTunStartupGuard().requestElevatedCorePermission()

    assert.equal(outcome, 'declined')
    assert.deepEqual(world.patches, [])
    assert.deepEqual(world.sysProxyCalls, [])
    assert.equal(
      world.notifications.some((item) => fallbackWording.test(`${item.title}${item.body ?? ''}`)),
      false
    )
    assert.equal(world.grantSignals[0]?.aborted, true)
    assert.ok(world.logs.some((line) => line.includes('elevated core permission not granted')))
    assert.ok(world.logs.some((line) => line.includes('user declined')))
  })

  it('is declined, with the prompt closed, once nobody answers within the permission timeout', async () => {
    world.grantImpl = unansweredPrompt
    const pending = loadTunStartupGuard().requestElevatedCorePermission()
    await settle()

    await advance(TUN_PERMISSION_TIMEOUT_MS - 1)
    assert.equal(world.grantSignals[0]?.aborted, false, 'still waiting while the user may answer')

    await advance(1)
    const outcome = await pending

    assert.equal(outcome, 'declined')
    assert.equal(world.grantSignals[0]?.aborted, true)
    assert.deepEqual(world.sysProxyCalls, [])
    assert.deepEqual(world.patches, [])
    assert.equal(
      world.notifications.some((item) => fallbackWording.test(`${item.title}${item.body ?? ''}`)),
      false
    )
  })

  it('tells the user a password is needed, exactly once', async () => {
    await loadTunStartupGuard().requestElevatedCorePermission()

    assert.deepEqual(
      world.notifications.map((item) => item.title),
      ['Sparkle 需要内核权限']
    )
  })
})

describe('the readiness trail the permission prompt leaves in the log, whichever entry point asks', () => {
  beforeEach(() => {
    resetWorld()
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it('before the start: asked, then granted', async () => {
    await loadTunStartupGuard().ensureTunCorePermissionBeforeStart()

    assert.deepEqual(readinessTrail(), ['permission_required', 'permission_granted'])
  })

  it('before the start: asked, still waiting, timed out, and the start goes on without the permission', async () => {
    world.grantImpl = unansweredPrompt
    const pending = loadTunStartupGuard().ensureTunCorePermissionBeforeStart()
    await settle()

    await advance(TUN_PERMISSION_TIMEOUT_MS)
    await pending

    assert.deepEqual(readinessTrail(), [
      'permission_required',
      'awaiting_permission',
      'permission_timeout',
      'skipped-start'
    ])
  })

  it('before the start: a failed grant is not reported as a timeout', async () => {
    world.grantImpl = failingGrant

    await loadTunStartupGuard().ensureTunCorePermissionBeforeStart()

    assert.deepEqual(readinessTrail(), ['permission_required', 'skipped-start'])
  })

  it('before switching to elevated: asked, then granted', async () => {
    await loadTunStartupGuard().requestElevatedCorePermission()

    assert.deepEqual(readinessTrail(), ['permission_required', 'permission_granted'])
  })

  it('before switching to elevated: asked, still waiting, timed out, not granted', async () => {
    world.grantImpl = unansweredPrompt
    const pending = loadTunStartupGuard().requestElevatedCorePermission()
    await settle()

    await advance(TUN_PERMISSION_TIMEOUT_MS)
    await pending

    assert.deepEqual(readinessTrail(), [
      'permission_required',
      'awaiting_permission',
      'permission_timeout',
      'not-granted'
    ])
  })

  it('before switching to elevated: a failed grant is not reported as a timeout', async () => {
    world.grantImpl = failingGrant

    await loadTunStartupGuard().requestElevatedCorePermission()

    assert.deepEqual(readinessTrail(), ['permission_required', 'not-granted'])
  })

  it('reports the wait while the prompt is open, and stops the moment it is answered', async () => {
    let answer: () => void = () => undefined
    world.grantImpl = () =>
      new Promise<void>((resolve) => {
        answer = resolve
      })
    const pending = loadTunStartupGuard().requestElevatedCorePermission()
    await settle()

    await advance(TUN_PERMISSION_LOG_INTERVAL_MS * 2)
    assert.equal(awaitingLines(), 2)

    answer()
    await pending
    const written = awaitingLines()
    await advance(TUN_PERMISSION_TIMEOUT_MS)

    assert.equal(awaitingLines(), written, 'an answered prompt leaves no progress timer behind')
  })
})
