import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { DirectCoreProcess } from './directCoreProcess'
import {
  controllerListenErrorLine,
  controllerReadyLine,
  createHook,
  createHost,
  deferred,
  launchOptions,
  loadModule,
  resetWorld,
  restoreWorld,
  say,
  settle,
  setPlatform,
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

async function launch(
  overrides: Parameters<typeof launchOptions>[0] = {}
): Promise<Tracked<Promise<void>[]>> {
  const launching = track(core.launch(launchOptions(overrides)))
  await settle()
  return launching
}

/** launch 返回的就绪承诺数组里唯一的那一个。 */
function readinessOf(launching: Tracked<Promise<void>[]>): Tracked<void> {
  const [readiness] = launching.value ?? []
  assert.ok(readiness, 'launch 应该返回一个就绪承诺')
  return track(readiness)
}

describe('post-up 钩子模式', () => {
  it('钩子完成前不返回；完成后启动数据流，并返回内核初始化承诺', async () => {
    const hook = createHook()
    const initialization = deferred<void>()
    world.completeInitialization = () => initialization.promise

    const launching = await launch({
      coreStartupMode: 'post-up',
      hookWaiter: hook.waiter,
      logLevel: 'debug'
    })
    assert.equal(launching.state, 'pending')
    assert.ok(!world.calls.includes('startStreamsWithGrace'))

    hook.release()
    await settle()

    assert.equal(launching.state, 'resolved')
    assert.ok(world.calls.includes('startStreamsWithGrace'))
    assert.deepEqual(world.initLogLevels, ['debug'])
    const readiness = readinessOf(launching)
    await settle()
    assert.equal(readiness.state, 'pending')
    initialization.resolve()
    await settle()
    assert.equal(readiness.state, 'resolved')
  })

  it('钩子失败：launch 以同一错误失败', async () => {
    const hook = createHook()
    const launching = await launch({ coreStartupMode: 'post-up', hookWaiter: hook.waiter })

    hook.fail(new Error('hook broke'))
    await settle()

    assert.equal(launching.state, 'rejected')
    assert.match(String(launching.reason), /hook broke/)
  })

  it('钩子完成前控制器监听失败：launch 失败并带上原始日志', async () => {
    const hook = createHook()
    const launching = await launch({ coreStartupMode: 'post-up', hookWaiter: hook.waiter })

    await say('stdout', controllerListenErrorLine())

    assert.equal(launching.state, 'rejected')
    assert.equal(launching.reason, `控制器监听错误:\n${controllerListenErrorLine()}`)
  })

  it('没有钩子等待器时退回日志判定', async () => {
    const launching = await launch({ coreStartupMode: 'post-up', hookWaiter: undefined })
    assert.equal(launching.state, 'pending')

    await say('stdout', controllerReadyLine())

    assert.equal(launching.state, 'resolved')
  })
})

describe('日志判定模式', () => {
  it('控制器就绪日志之前不返回；就绪后启动数据流并返回初始化承诺', async () => {
    const launching = await launch()
    assert.equal(launching.state, 'pending')
    await say('stdout', 'some unrelated line\n')
    assert.equal(launching.state, 'pending')

    await say('stdout', controllerReadyLine())
    await say('stdout', controllerReadyLine())

    assert.equal(launching.state, 'resolved')
    assert.equal(world.calls.filter((call) => call === 'startStreamsWithGrace').length, 1)
    assert.ok(!world.calls.includes('completeInitialization'))
  })

  it('没有 provider：默认 provider 日志出现后，先等控制器可用，再完成初始化并传下日志级别', async () => {
    const controller = deferred<void>()
    const initialization = deferred<void>()
    world.waitForReady = () => controller.promise
    world.completeInitialization = () => initialization.promise
    const launching = await launch({ logLevel: 'warning' })
    await say('stdout', controllerReadyLine())
    const readiness = readinessOf(launching)

    await say('stdout', 'msg="Start initial compatible provider default"\n')
    assert.ok(world.calls.includes('waitForMihomoReady'))
    assert.ok(!world.calls.includes('completeInitialization'))

    controller.resolve()
    await settle()
    assert.deepEqual(world.initLogLevels, ['warning'])
    assert.equal(readiness.state, 'pending')

    initialization.resolve()
    await settle()
    assert.equal(readiness.state, 'resolved')
  })

  it('有 provider：全部 provider 的启动日志出现后才开始初始化', async () => {
    world.runtimeConfig = { 'proxy-providers': { Alpha: {} }, 'rule-providers': { Beta: {} } }
    const launching = await launch()
    await say('stdout', controllerReadyLine())
    const readiness = readinessOf(launching)

    await say('stdout', 'msg="Start initial compatible provider default"\n')
    await say('stdout', 'msg="Start initial provider Alpha"\n')
    assert.ok(!world.calls.includes('waitForMihomoReady'))

    await say('stdout', 'msg="Start initial provider Beta"\n')
    assert.ok(world.calls.includes('waitForMihomoReady'))
    assert.ok(world.calls.includes('completeInitialization'))
    assert.equal(readiness.state, 'resolved')
  })

  it('每一行启动日志都交给 TUN 启动守卫；初始化开始后不再处理新日志', async () => {
    const launching = await launch()
    await say('stdout', controllerReadyLine())
    readinessOf(launching)

    await say('stdout', 'line one\n')
    await say('stdout', 'msg="Start initial compatible provider default"\n')
    await say('stdout', 'line after initialization\n')

    assert.deepEqual(world.tunLines, [
      'line one\n',
      'msg="Start initial compatible provider default"\n'
    ])
  })

  it('初始化失败：就绪承诺以同一错误失败', async () => {
    world.completeInitialization = () => Promise.reject(new Error('gist unreachable'))
    const launching = await launch()
    await say('stdout', controllerReadyLine())
    const readiness = readinessOf(launching)

    await say('stdout', 'msg="Start initial compatible provider default"\n')

    assert.equal(readiness.state, 'rejected')
    assert.match(String(readiness.reason), /gist unreachable/)
  })

  it('控制器监听失败：launch 失败并带上原始日志', async () => {
    const launching = await launch()

    await say('stdout', controllerListenErrorLine())

    assert.equal(launching.state, 'rejected')
    assert.equal(launching.reason, `控制器监听错误:\n${controllerListenErrorLine()}`)
  })
})

describe('内核自更新（仅 Windows）', () => {
  it('更新完成日志：强制停止后重新启动，并等新内核就绪', async () => {
    setPlatform('win32')
    world.hostStart = async () => [Promise.reject(new Error('port busy'))]
    await launch()

    await say('stdout', 'msg="updater: finished"\n')

    assert.deepEqual(world.calls.slice(2), ['host.stopCore:force', 'host.startCore'])
    assert.deepEqual(world.notifications, [
      { title: '内核启动出错', body: 'Error: port busy', variant: 'danger' }
    ])
  })

  it('更新后重启成功：不发通知', async () => {
    setPlatform('win32')
    world.hostStart = async () => [Promise.resolve()]
    await launch()

    await say('stdout', 'msg="updater: finished"\n')

    assert.deepEqual(world.calls.slice(2), ['host.stopCore:force', 'host.startCore'])
    assert.deepEqual(world.notifications, [])
  })

  it('其他平台忽略这条日志', async () => {
    setPlatform('darwin')
    await launch()

    await say('stdout', 'msg="updater: finished"\n')

    assert.deepEqual(world.calls.slice(2), [])
  })
})
