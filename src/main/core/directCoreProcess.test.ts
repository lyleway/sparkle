import assert from 'node:assert/strict'
import os from 'node:os'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { DirectCoreProcess } from './directCoreProcess'
import {
  FakeChild,
  createHook,
  createHost,
  launchOptions,
  loadModule,
  resetWorld,
  restoreWorld,
  say,
  settle,
  track,
  world
} from './directCoreProcessWorld'
import type { Tracked } from './directCoreProcessWorld'

let core: DirectCoreProcess

beforeEach(() => {
  resetWorld()
  core = loadModule().createDirectCoreProcess(createHost())
})

afterEach(restoreWorld)

async function launched(options = launchOptions()): Promise<Tracked<Promise<void>[]>> {
  const launching = track(core.launch(options))
  await settle()
  return launching
}

describe('launch：子进程与日志', () => {
  it('按传入的路径、参数与环境启动，并登记为当前进程', async () => {
    const options = launchOptions({ env: { PATH: '/usr/bin', HOME: '/home/user' } })

    await launched(options)

    assert.deepEqual(world.spawned, [
      {
        command: options.corePath,
        args: options.spawnArgs,
        options: { detached: false, stdio: undefined, env: options.env }
      }
    ])
    assert.equal(core.current(), world.child)
    assert.deepEqual(world.calls, ['ensureLogDir', 'resetLogBuffer'])
  })

  it('stdout 写入 info 内核日志、stderr 写入 error 内核日志，两路都交给日志通知', async () => {
    await launched()

    await say('stdout', 'out line\n')
    await say('stderr', 'err line\n')

    assert.deepEqual(world.writables, [
      { name: 'core', level: 'info' },
      { name: 'core', level: 'error' }
    ])
    assert.deepEqual(world.coreLogs, { info: 'out line\n', error: 'err line\n' })
    assert.deepEqual(world.logChunks, ['out line\n', 'err line\n'])
  })

  it('把子进程交给钩子等待器', async () => {
    const hook = createHook()

    await launched(launchOptions({ hookWaiter: hook.waiter }))

    assert.deepEqual(hook.attached, [world.child])
  })

  for (const priority of ['PRIORITY_BELOW_NORMAL', 'PRIORITY_HIGH'] as const) {
    it(`有 pid 时按配置设置 CPU 优先级（${priority}）`, async () => {
      world.child = new FakeChild(4242)

      await launched(launchOptions({ mihomoCpuPriority: priority }))

      assert.deepEqual(world.priorityCalls, [[4242, os.constants.priority[priority]]])
    })
  }

  it('没有 pid（启动失败）时不设置优先级', async () => {
    await launched()

    assert.deepEqual(world.priorityCalls, [])
  })

  it('设置优先级失败只记日志，不中断启动', async () => {
    world.child = new FakeChild(4242)
    world.priorityFailure = new Error('EPERM')

    const launching = await launched()

    assert.deepEqual(world.appLogs, ['[Manager]: set core priority failed, Error: EPERM\n'])
    assert.equal(world.child.listenerCount('close'), 1)
    assert.equal(launching.state, 'pending')
  })

  it('detached：脱离父进程运行，立即返回永不完成的就绪承诺，不挂退出处理与日志管道', async () => {
    const options = launchOptions({ detached: true })

    const launching = await launched(options)

    assert.equal(launching.state, 'resolved')
    assert.deepEqual(world.spawned[0].options, {
      detached: true,
      stdio: 'ignore',
      env: options.env
    })
    assert.equal(world.child.unrefCalls, 1)
    assert.equal(world.child.listenerCount('close'), 0)
    assert.equal(world.child.stdout.listenerCount('data'), 0)
    const [readiness] = launching.value ?? []
    assert.ok(readiness)
    const tracked = track(readiness)
    await settle()
    assert.equal(tracked.state, 'pending')
  })
})

describe('意外退出', () => {
  it('预算内：记录退出并重启内核，不停止', async () => {
    world.retryAllowed = true
    await launched()

    world.child.emit('close', 1, null)
    await settle()

    assert.deepEqual(world.calls.slice(2), ['flushLogNotifications', 'host.restartCore'])
    assert.deepEqual(world.appLogs, [
      '[Manager]: Core closed, code: 1, signal: null\n',
      '[Manager]: Try Restart Core\n'
    ])
  })

  it('预算耗尽：只记录退出并停止内核，不再重启', async () => {
    world.retryAllowed = false
    await launched()

    world.child.emit('close', null, 'SIGKILL')
    await settle()

    assert.deepEqual(world.calls.slice(2), ['flushLogNotifications', 'host.stopCore'])
    assert.deepEqual(world.appLogs, ['[Manager]: Core closed, code: null, signal: SIGKILL\n'])
  })
})

describe('stop', () => {
  it('终止存活的子进程并清掉引用', async () => {
    await launched()

    await core.stop()

    assert.deepEqual(world.stopped, [world.child])
    assert.equal(core.current(), undefined)
  })

  it('子进程已被标记为终止：不再终止，保留引用供网络检测判断需要重启', async () => {
    await launched()
    world.child.killed = true

    await core.stop()

    assert.deepEqual(world.stopped, [])
    assert.equal(core.current(), world.child)
  })

  it('没有子进程时什么也不做', async () => {
    await core.stop()

    assert.deepEqual(world.stopped, [])
    assert.equal(core.current(), undefined)
  })
})
