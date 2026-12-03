import assert from 'node:assert/strict'
import os from 'node:os'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import type { NetworkCoreController } from './network'

type NetworkModule = typeof import('./network')

const detectionIntervalSeconds = 10

const world: {
  online: boolean
  sysProxyEnabled: boolean
  sysProxyCalls: unknown[][]
  sysProxyImpl: () => Promise<void>
  logs: string[]
} = {
  online: true,
  sysProxyEnabled: false,
  sysProxyCalls: [],
  sysProxyImpl: async () => undefined,
  logs: []
}

const onlineInterfaces = { en0: [{ internal: false, family: 'IPv4' }] }
const offlineInterfaces = { lo0: [{ internal: true, family: 'IPv4' }] }

/** 网络状态存在模块里，每个用例都要一份全新的模块实例。 */
function loadNetwork(): NetworkModule {
  delete require.cache[require.resolve('./network')]
  return require('./network')
}

describe('network detection', () => {
  let unhandled: unknown[]
  let networkInterfaces: { mock: { restore(): void } }
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }

  before(() => {
    mock.module('electron', { exports: { net: { isOnline: () => world.online } } })
    mock.module('../config', {
      exports: {
        getAppConfig: async () => ({
          networkDetectionInterval: detectionIntervalSeconds,
          onlyActiveDevice: false,
          sysProxy: { enable: world.sysProxyEnabled }
        }),
        getControledMihomoConfig: async () => ({ tun: { device: 'mihomo' } }),
        patchAppConfig: async () => undefined
      }
    })
    mock.module('../service/api', { exports: { setSysDns: async () => undefined } })
    mock.module('../sys/sysproxy', {
      exports: {
        triggerSysProxy: (...args: unknown[]) => {
          world.sysProxyCalls.push(args)
          return world.sysProxyImpl()
        }
      }
    })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string) => {
          world.logs.push(line)
        }
      }
    })
  })

  beforeEach(() => {
    world.online = true
    world.sysProxyEnabled = false
    world.sysProxyCalls = []
    world.sysProxyImpl = async () => undefined
    world.logs = []
    unhandled = []
    networkInterfaces = mock.method(os, 'networkInterfaces', () =>
      world.online ? onlineInterfaces : offlineInterfaces
    )
    mock.timers.enable({ apis: ['setInterval'] })
    process.on('unhandledRejection', onUnhandled)
  })

  afterEach(async () => {
    await settle()
    process.off('unhandledRejection', onUnhandled)
    mock.timers.reset()
    networkInterfaces.mock.restore()
    assert.deepEqual(unhandled, [])
  })

  async function tick(times = 1): Promise<void> {
    for (let round = 0; round < times; round++) {
      mock.timers.tick(detectionIntervalSeconds * 1000)
      await settle()
    }
  }

  const controllerOf = (overrides: Partial<NetworkCoreController> = {}): NetworkCoreController => ({
    shouldStartCore: () => true,
    startCore: async () => undefined,
    stopCore: async () => undefined,
    ...overrides
  })

  it('starts the core when the network is back and the controller asks for it', async () => {
    const started: boolean[] = []
    const network = loadNetwork()
    await network.startNetworkDetection(
      controllerOf({
        shouldStartCore: (networkDownHandled) => {
          started.push(networkDownHandled)
          return started.length === 1
        }
      })
    )

    await tick(2)

    assert.deepEqual(started, [false, false])
    assert.deepEqual(world.logs, [])
  })

  it('stops the core once when the network goes down, then offers to restart it when it returns', async () => {
    const calls: string[] = []
    const network = loadNetwork()
    await network.startNetworkDetection(
      controllerOf({
        shouldStartCore: (networkDownHandled) => {
          calls.push(`shouldStart:${networkDownHandled}`)
          return true
        },
        startCore: async () => {
          calls.push('start')
        },
        stopCore: async () => {
          calls.push('stop')
        }
      })
    )

    world.online = false
    await tick(3)
    world.online = true
    await tick()

    assert.deepEqual(calls, ['stop', 'shouldStart:true', 'start'])
  })

  it('switches the system proxy off and on around a network outage', async () => {
    world.sysProxyEnabled = true
    const network = loadNetwork()
    await network.startNetworkDetection(controllerOf())

    world.online = false
    await tick()
    world.online = true
    await tick()

    assert.deepEqual(world.sysProxyCalls, [
      [false, false, true],
      [true, false, undefined]
    ])
  })

  describe('a failing core start', () => {
    const failing = (reason: () => string): NetworkCoreController =>
      controllerOf({
        startCore: async () => {
          throw new Error(reason())
        }
      })

    it('is logged once instead of escaping as an unhandled rejection', async () => {
      const network = loadNetwork()
      await network.startNetworkDetection(failing(() => 'core refused to start'))

      await tick(4)

      assert.deepEqual(world.logs, [
        '[Network]: network detection failed, Error: core refused to start\n'
      ])
    })

    it('is logged again when the reason changes, and after a success in between', async () => {
      let reason = 'first reason'
      let failNext = true
      const network = loadNetwork()
      await network.startNetworkDetection(
        controllerOf({
          startCore: async () => {
            if (failNext) {
              throw new Error(reason)
            }
          }
        })
      )

      await tick(2)
      reason = 'second reason'
      await tick()
      failNext = false
      await tick()
      failNext = true
      await tick()

      assert.deepEqual(world.logs, [
        '[Network]: network detection failed, Error: first reason\n',
        '[Network]: network detection failed, Error: second reason\n',
        '[Network]: network detection failed, Error: second reason\n'
      ])
    })

    it('keeps being retried on every round until the core starts', async () => {
      let attempts = 0
      const network = loadNetwork()
      await network.startNetworkDetection(
        controllerOf({
          startCore: async () => {
            attempts++
            throw new Error('still down')
          }
        })
      )

      await tick(5)

      assert.equal(attempts, 5)
    })
  })

  it('does not begin another round while the previous one is still running', async () => {
    let starts = 0
    let finishStart: () => void = () => undefined
    const network = loadNetwork()
    await network.startNetworkDetection(
      controllerOf({
        startCore: () => {
          starts++
          return new Promise<void>((resolve) => {
            finishStart = resolve
          })
        }
      })
    )

    await tick(3)
    assert.equal(starts, 1)

    finishStart()
    await settle()
    await tick()
    assert.equal(starts, 2)
  })

  it('logs a failing system proxy switch instead of letting it escape', async () => {
    world.sysProxyEnabled = true
    world.sysProxyImpl = async () => {
      throw new Error('networksetup denied')
    }
    const network = loadNetwork()
    await network.startNetworkDetection(controllerOf())

    await tick()

    assert.deepEqual(world.logs, [
      '[Network]: enable system proxy failed, Error: networksetup denied\n'
    ])
  })

  it('logs a failing core stop when the network goes down', async () => {
    const network = loadNetwork()
    await network.startNetworkDetection(
      controllerOf({
        stopCore: async () => {
          throw new Error('core would not stop')
        }
      })
    )

    world.online = false
    await tick()

    assert.deepEqual(world.logs, [
      '[Network]: network detection failed, Error: core would not stop\n'
    ])
  })

  describe('stopping the detection', () => {
    const probingController = (probes: boolean[]): NetworkCoreController =>
      controllerOf({
        shouldStartCore: (networkDownHandled) => {
          probes.push(networkDownHandled)
          return false
        }
      })

    it('ends the periodic checks', async () => {
      const probes: boolean[] = []
      const network = loadNetwork()
      await network.startNetworkDetection(probingController(probes))
      await tick()
      assert.equal(probes.length, 1)

      await network.stopNetworkDetection()
      await tick(3)

      assert.equal(probes.length, 1)
    })

    it('ends the detection with one stop even if it was started twice', async () => {
      const probes: boolean[] = []
      const network = loadNetwork()
      const controller = probingController(probes)
      await network.startNetworkDetection(controller)
      await network.startNetworkDetection(controller)

      await network.stopNetworkDetection()
      await tick(2)

      assert.equal(probes.length, 0)
    })

    it('is harmless without a running detection, which can still be started afterwards', async () => {
      const probes: boolean[] = []
      const network = loadNetwork()

      await network.stopNetworkDetection()
      await network.startNetworkDetection(probingController(probes))
      await tick()

      assert.equal(probes.length, 1)
    })
  })
})
