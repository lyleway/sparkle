import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { facadeSources, world } from './managerBoundaryWorld'
import type { DirectChild } from './managerBoundaryWorld'
import {
  advance,
  beginScenario,
  endScenario,
  macOs26Release,
  runUntilSettled
} from './serviceOutageWorld'

const failedStartNotice = 'notify:内核启动出错'

const beginElevated = (): ReturnType<typeof beginScenario> =>
  beginScenario({ osRelease: macOs26Release, appConfig: { corePermissionMode: 'elevated' } })

/** 按发生顺序取出指定的几个调用，用来断言它们的先后。 */
const orderOf = (...names: string[]): string[] => world.calls.filter((call) => names.includes(call))

afterEach(endScenario)

describe('restartCore', () => {
  it('先清掉 tailscale 授权通知，停旧核，标记就绪原因为手动，再启动新核', async () => {
    const { manager } = await beginElevated()

    await runUntilSettled(manager.restartCore())

    assert.deepEqual(orderOf('tailscale.clear', 'readyReason:manual', 'direct.launch'), [
      'tailscale.clear',
      'readyReason:manual',
      'direct.launch'
    ])
    assert.ok(world.calls.indexOf('direct.stop') < world.calls.indexOf('readyReason:manual'))
    assert.equal(world.calls.includes(failedStartNotice), false)
  })

  it('等新核就绪才算完成', async () => {
    const { manager } = await beginElevated()
    let becomeReady: () => void = () => undefined
    world.directReady = () =>
      new Promise<void>((resolve) => {
        becomeReady = resolve
      })
    let finished = false

    const restarting = manager.restartCore().then(() => {
      finished = true
    })
    await advance(5_000)
    assert.equal(finished, false, '内核还没就绪，重启不能结束')

    becomeReady()
    await runUntilSettled(restarting)

    assert.equal(finished, true)
  })

  it('force 只让停旧核时跳过恢复 DNS，启动流程自己的那次停止不受影响', async () => {
    const { manager } = await beginElevated()

    await runUntilSettled(manager.restartCore())
    const normalStopRecoversDns =
      world.calls.indexOf('dns.recover') < world.calls.indexOf('readyReason:manual')
    world.calls = []
    await runUntilSettled(manager.restartCore(true))
    const forcedStopRecoversDns =
      world.calls.indexOf('dns.recover') < world.calls.indexOf('readyReason:manual')

    assert.equal(normalStopRecoversDns, true)
    assert.equal(forcedStopRecoversDns, false)
  })

  it('启动失败：通知用户，不抛错', async () => {
    const { manager } = await beginElevated()
    world.directLaunchError = new Error('port in use')

    await runUntilSettled(manager.restartCore())

    assert.ok(world.calls.includes(failedStartNotice))
  })

  it('内核没能就绪：通知用户，不抛错', async () => {
    const { manager } = await beginElevated()
    world.directReady = () => Promise.reject(new Error('core not ready'))

    await runUntilSettled(manager.restartCore())

    assert.ok(world.calls.includes(failedStartNotice))
  })
})

describe('keepCoreAlive', () => {
  it('service 模式：内核由服务守护，什么都不做', async () => {
    const { manager } = await beginScenario({ osRelease: macOs26Release })

    await runUntilSettled(manager.keepCoreAlive())

    assert.deepEqual(world.calls, [])
    assert.equal(existsSync(path.join(world.dataDir, 'core.pid')), false)
  })

  it('非 service 模式：以守护方式启动内核，并把它的 pid 写进 pid 文件', async () => {
    const { manager } = await beginElevated()
    world.directChild = { pid: 4242 }

    await runUntilSettled(manager.keepCoreAlive())

    assert.ok(world.calls.includes('direct.launch:detached'))
    assert.equal(world.calls.includes('direct.launch'), false)
    assert.equal(readFileSync(path.join(world.dataDir, 'core.pid'), 'utf-8'), '4242')
  })

  it('拿不到内核的 pid：不写 pid 文件', async () => {
    const { manager } = await beginElevated()
    world.directChild = {}

    await runUntilSettled(manager.keepCoreAlive())

    assert.equal(existsSync(path.join(world.dataDir, 'core.pid')), false)
    assert.equal(world.calls.includes(failedStartNotice), false, '没有 pid 不是启动失败')
  })

  it('启动失败：通知用户，不抛错', async () => {
    const { manager } = await beginElevated()
    world.directLaunchError = new Error('port in use')

    await runUntilSettled(manager.keepCoreAlive())

    assert.ok(world.calls.includes(failedStartNotice))
  })

  it('读不到配置：通知用户，不抛错', async () => {
    const { manager } = await beginElevated()
    world.appConfigError = new Error('config unreadable')

    await runUntilSettled(manager.keepCoreAlive())

    assert.ok(world.calls.includes(failedStartNotice))
  })
})

describe('quitWithoutCore', () => {
  it('先守护内核，再启动流量监视，最后退出应用', async () => {
    const { manager } = await beginElevated()

    await runUntilSettled(manager.quitWithoutCore())

    assert.deepEqual(orderOf('direct.launch:detached', 'monitor.start:true', 'app.exit'), [
      'direct.launch:detached',
      'monitor.start:true',
      'app.exit'
    ])
  })

  it('守护失败也照常退出，不把用户留在半退出状态', async () => {
    const { manager } = await beginElevated()
    world.directLaunchError = new Error('port in use')

    await runUntilSettled(manager.quitWithoutCore())

    assert.deepEqual(
      orderOf('direct.launch:detached', failedStartNotice, 'monitor.start:true', 'app.exit'),
      ['direct.launch:detached', failedStartNotice, 'monitor.start:true', 'app.exit']
    )
  })
})

describe('网络检测装配', () => {
  const shouldStartCoreCases: Array<{
    name: string
    networkDownHandled: boolean
    child: DirectChild | undefined
    expected: boolean
  }> = [
    {
      name: '断网已处理且没有内核进程：拉起',
      networkDownHandled: true,
      child: undefined,
      expected: true
    },
    {
      name: '断网已处理但内核进程还在：不拉起',
      networkDownHandled: true,
      child: {},
      expected: false
    },
    {
      name: '没有断网事件且没有内核进程：不拉起',
      networkDownHandled: false,
      child: undefined,
      expected: false
    },
    {
      name: '内核进程已被杀掉：无论如何都拉起',
      networkDownHandled: false,
      child: { killed: true },
      expected: true
    },
    {
      name: '断网已处理且内核进程已被杀掉：拉起',
      networkDownHandled: true,
      child: { killed: true },
      expected: true
    }
  ]

  for (const { name, networkDownHandled, child, expected } of shouldStartCoreCases) {
    it(`何时拉起内核：${name}`, async () => {
      const { manager } = await beginElevated()
      await manager.startNetworkDetection()
      world.directChild = child

      assert.equal(world.networkController?.shouldStartCore(networkDownHandled), expected)
    })
  }

  it('停止内核用 manager 自己的 stopCore', async () => {
    const { manager } = await beginElevated()
    await manager.startNetworkDetection()

    assert.equal(world.networkController?.stopCore, manager.stopCore)
  })

  it('拉起内核等它就绪才算完成', async () => {
    const { manager } = await beginElevated()
    await manager.startNetworkDetection()
    let becomeReady: () => void = () => undefined
    world.directReady = () =>
      new Promise<void>((resolve) => {
        becomeReady = resolve
      })
    let finished = false

    const starting = world.networkController?.startCore().then(() => {
      finished = true
    })
    await advance(5_000)
    assert.ok(world.calls.includes('direct.launch'))
    assert.equal(finished, false, '内核还没就绪，拉起不能结束')

    becomeReady()
    await runUntilSettled(starting ?? Promise.reject(new Error('网络检测控制器没有注册')))

    assert.equal(finished, true)
  })
})

describe('装配', () => {
  it('门面原样转出权限与网卡函数', async () => {
    const { manager } = await beginElevated()

    assert.equal(manager.checkCorePermission, facadeSources.checkCorePermission)
    assert.equal(manager.checkCorePermissionSync, facadeSources.checkCorePermissionSync)
    assert.equal(manager.manualGrantCorePermition, facadeSources.manualGrantCorePermition)
    assert.equal(manager.revokeCorePermission, facadeSources.revokeCorePermission)
    assert.equal(manager.getDefaultDevice, facadeSources.getDefaultDevice)
    assert.equal(manager.stopNetworkDetection, facadeSources.stopNetworkDetection)
  })

  it('直启子进程的宿主：停止、启动、重启都回到 manager 自己', async () => {
    const { manager } = await beginElevated()
    const host = world.directCoreHost
    assert.ok(host)

    assert.equal(host.stopCore, manager.stopCore)
    await runUntilSettled(host.startCore())
    assert.ok(world.calls.includes('direct.launch'))
    world.calls = []
    await runUntilSettled(host.restartCore())
    assert.deepEqual(orderOf('tailscale.clear', 'readyReason:manual', 'direct.launch'), [
      'tailscale.clear',
      'readyReason:manual',
      'direct.launch'
    ])
  })

  it('事件流重新连上而服务里没有内核：经服务重新拉起内核并通知界面', async () => {
    const { manager, fake } = await beginScenario({
      osRelease: macOs26Release,
      responder: (request) =>
        request.method === 'GET' && request.path === '/core'
          ? { statusCode: 500, body: JSON.stringify({ error: 'core not running' }) }
          : { statusCode: 200, body: '{}' }
    })
    const starts = (): number =>
      fake.requests.filter((request) => request.method === 'POST' && request.path === '/core/start')
        .length
    await Promise.all(await runUntilSettled(manager.startCore()))
    assert.equal(starts(), 1)
    const onStreamState = world.streamStateHandler
    assert.ok(onStreamState, '会话订阅了事件流状态')

    await runUntilSettled(Promise.resolve(onStreamState('connected')))

    assert.equal(starts(), 2, '内核经服务再次启动')
    assert.ok(
      world.logs.some((line) => line.includes('Service reconnected without running core')),
      '记下了这次自动拉起'
    )
    assert.ok(world.calls.includes('mainWindow.send:core-started'), '界面被通知内核已启动')
  })
})
