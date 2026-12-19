import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { resetSystemPowerGuardForTests, setSystemPowerGuardForTests } from './systemPowerGuard'
import { createSystemPowerGuard } from './systemPowerGuardCore'

const HEARTBEAT_MS = 5 * 60 * 1000
const STARTUP_DELAY_MS = 60 * 1000

/** updated 远早于任何计划时刻：每次检查都到期，便于数更新次数。 */
const dueItem = (): ProfileItem => ({
  id: 'main',
  name: '主订阅',
  type: 'remote',
  url: 'https://example.com/sub',
  autoUpdate: true,
  updateTime: '07:00',
  updated: 1
})

const world: {
  items: ProfileItem[]
  listFailure: unknown
  /** 设置后读取订阅列表会一直等到它完成，模拟一次耗时的检查。 */
  gate: Promise<void> | undefined
  /** 设置后每次更新订阅都以网络错误失败。 */
  updateFailure: Error | undefined
  updated: string[]
  logs: string[]
  notices: Array<{ id?: string; title: string; body?: string; variant?: string }>
} = {
  items: [],
  listFailure: undefined,
  gate: undefined,
  updateFailure: undefined,
  updated: [],
  logs: [],
  notices: []
}

let moduleMocked = false

function loadModule(): typeof import('./profileUpdater') {
  if (!moduleMocked) {
    mock.module('../config', {
      exports: {
        getProfileConfig: async () => {
          await world.gate
          if (world.listFailure !== undefined) {
            throw world.listFailure
          }
          return { items: world.items }
        },
        addProfileItem: async (item: ProfileItem) => {
          if (world.updateFailure) {
            throw world.updateFailure
          }
          world.updated.push(item.id)
        }
      }
    })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (message: string) => {
          world.logs.push(message)
        }
      }
    })
    mock.module('../utils/notification', {
      exports: {
        showNotification: async (payload: (typeof world.notices)[number]) => {
          world.notices.push(payload)
        }
      }
    })
    moduleMocked = true
  }
  delete require.cache[require.resolve('./profileUpdater')]
  return require('./profileUpdater')
}

/** 推进假时钟后让心跳回调里的 await 链跑完（timers/promises 的 setImmediate 不受假时钟影响）。 */
async function advance(ms: number): Promise<void> {
  mock.timers.tick(ms)
  await settle()
}

describe('profileUpdater', () => {
  beforeEach(() => {
    world.items = [dueItem()]
    world.listFailure = undefined
    world.gate = undefined
    world.updateFailure = undefined
    world.updated = []
    world.logs = []
    world.notices = []
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 10, 12, 12, 0, 0) })
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it('waits for the startup delay, then checks every five minutes', async () => {
    loadModule().initProfileUpdater()

    await advance(STARTUP_DELAY_MS - 1)
    assert.deepEqual(world.updated, [])

    await advance(1)
    assert.deepEqual(world.updated, ['main'])

    await advance(HEARTBEAT_MS - 1)
    assert.deepEqual(world.updated, ['main'])

    await advance(1)
    assert.deepEqual(world.updated, ['main', 'main'])
    assert.ok(world.logs.some((line) => line.includes('update succeeded id=main')))
  })

  it('logs a failed heartbeat and keeps the schedule going', async () => {
    world.listFailure = new Error('profile config unreadable')
    loadModule().initProfileUpdater()

    await advance(STARTUP_DELAY_MS)
    assert.deepEqual(world.logs, [
      '[ProfileUpdater]: heartbeat failed: profile config unreadable\n'
    ])

    world.listFailure = undefined
    await advance(HEARTBEAT_MS)
    assert.deepEqual(world.updated, ['main'])
  })

  it('describes a thrown non-Error value in the failure log', async () => {
    world.listFailure = 'plain string failure'
    loadModule().initProfileUpdater()

    await advance(STARTUP_DELAY_MS)

    assert.deepEqual(world.logs, ['[ProfileUpdater]: heartbeat failed: plain string failure\n'])
  })

  it('restarts the startup delay when initialised again', async () => {
    const { initProfileUpdater } = loadModule()
    initProfileUpdater()
    await advance(30_000)

    initProfileUpdater()
    await advance(30_000)
    assert.deepEqual(world.updated, [])

    await advance(30_000)
    assert.deepEqual(world.updated, ['main'])
  })

  it('keeps a single heartbeat chain when re-initialised during a running check', async () => {
    const { initProfileUpdater } = loadModule()
    let finishCheck = (): void => undefined
    world.gate = new Promise<void>((resolve) => {
      finishCheck = resolve
    })
    initProfileUpdater()
    await advance(STARTUP_DELAY_MS)

    initProfileUpdater()
    world.gate = undefined
    finishCheck()
    await settle()
    assert.deepEqual(world.updated, ['main'])

    await advance(STARTUP_DELAY_MS)
    assert.deepEqual(world.updated, ['main', 'main'])

    // 被取代的那一代若续排，会在这一刻多检查一次
    await advance(HEARTBEAT_MS - STARTUP_DELAY_MS)
    assert.deepEqual(world.updated, ['main', 'main'])

    await advance(STARTUP_DELAY_MS)
    assert.deepEqual(world.updated, ['main', 'main', 'main'])
  })

  it('shares one run between concurrent callers of runDueProfileUpdates', async () => {
    const { runDueProfileUpdates } = loadModule()

    const results = await Promise.all([runDueProfileUpdates(), runDueProfileUpdates()])

    assert.deepEqual(results, [1, 1])
    assert.deepEqual(world.updated, ['main'])
  })

  it('shows one warning notification once a subscription has kept failing for a heartbeat', async () => {
    world.updateFailure = new Error('网络连接被重置或超时：https://sub.example.com')
    const { runDueProfileUpdates } = loadModule()

    await runDueProfileUpdates()
    await advance(HEARTBEAT_MS - 1)
    await runDueProfileUpdates()
    assert.deepEqual(world.notices, [])

    await advance(1)
    await runDueProfileUpdates()
    assert.deepEqual(world.notices, [
      {
        id: 'profile-update-failed:main',
        title: '订阅更新失败',
        body: '「主订阅」已连续 3 次更新失败，仍在使用上一份内容：网络连接被重置或超时：https://sub.example.com',
        variant: 'warning'
      }
    ])

    await advance(HEARTBEAT_MS)
    await runDueProfileUpdates()
    assert.equal(world.notices.length, 1, 'once per streak')
  })

  it('skips scheduled heartbeat updates during dark-wake settling and resumes once ready', async () => {
    let wallMs = Date.now()
    let monoMs = 10_000
    let idleSec = 3600
    const guard = createSystemPowerGuard({
      nowWallMs: () => wallMs,
      nowMonoMs: () => monoMs,
      isOnline: () => true,
      getIdleTimeSec: () => idleSec
    })
    guard.onLockScreen()
    wallMs += 3_600_000
    assert.equal(guard.isReady(), false)
    setSystemPowerGuardForTests(guard)
    try {
      const { initProfileUpdater } = loadModule()
      initProfileUpdater()

      await advance(STARTUP_DELAY_MS)
      assert.deepEqual(world.updated, [], 'must not fetch subscriptions during dark-wake')

      // 用户解锁并走完 20s 冷静期后，下一拍心跳恢复正常拉取
      idleSec = 0
      guard.onUnlockScreen()
      for (let i = 0; i < 4; i++) {
        wallMs += 5_000
        monoMs += 5_000
        guard.onHeartbeat()
      }
      assert.equal(guard.isReady(), true)

      await advance(HEARTBEAT_MS)
      assert.deepEqual(world.updated, ['main'])
    } finally {
      resetSystemPowerGuardForTests()
    }
  })
})
