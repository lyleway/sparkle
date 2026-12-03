import assert from 'node:assert/strict'
import { before, beforeEach, describe, it, mock } from 'node:test'
import type { ServiceAPIError as ServiceAPIErrorType } from './serviceErrors'

type ManagerModule = typeof import('./manager')
type ServiceState = Awaited<ReturnType<ManagerModule['serviceStatus']>>

interface StatusCommand {
  file: string
  args: string[]
  timeout: unknown
}

const notInstalledOutput = '{\n  "status": { "state": "not-installed" }\n}\n'

const world: {
  commandRuns: StatusCommand[]
  commandFailure: (Error & { stdout?: string; stderr?: string; killed?: boolean }) | undefined
  commandOutput: string
  pingFailure: Error | undefined
  testFailure: Error | undefined
} = {
  commandRuns: [],
  commandFailure: undefined,
  commandOutput: '',
  pingFailure: undefined,
  testFailure: undefined
}

describe('serviceStatus', () => {
  let manager: ManagerModule
  let ServiceAPIError: typeof ServiceAPIErrorType

  before(() => {
    mock.module('child_process', {
      exports: {
        execFile: (file: string, args: string[], ...rest: unknown[]) => {
          // execFile(file, args[, options], callback)：没传 options 时回调是第三个参数
          const callback = rest.pop() as (
            error: Error | null,
            result?: { stdout: string; stderr: string }
          ) => void
          const options = (rest[0] ?? {}) as { timeout?: unknown }
          world.commandRuns.push({ file, args, timeout: options.timeout })
          if (world.commandFailure) {
            callback(world.commandFailure)
          } else {
            callback(null, { stdout: world.commandOutput, stderr: '' })
          }
        }
      }
    })
    mock.module('../utils/dirs', { exports: { servicePath: () => '/opt/sparkle-service' } })
    mock.module('../utils/elevation', { exports: { execWithElevation: async () => undefined } })
    mock.module('../config/app', {
      exports: { getAppConfig: async () => ({}), patchAppConfig: async () => undefined }
    })
    mock.module('./auth-store', {
      exports: { loadServiceAuthSecret: async () => null, saveServiceAuthSecret: async () => {} }
    })
    mock.module('@uruhalushia/sparkle-native', {
      exports: { getCurrentUserSid: () => '' }
    })
    mock.module('./api', {
      exports: {
        initServiceAPI: () => {},
        getServiceAxios: () => ({}),
        ping: async () => {
          if (world.pingFailure) {
            throw world.pingFailure
          }
        },
        test: async () => {
          if (world.testFailure) {
            throw world.testFailure
          }
        }
      }
    })
    manager = require('./manager')
    ServiceAPIError = require('./serviceErrors').ServiceAPIError
  })

  beforeEach(() => {
    world.commandRuns = []
    world.commandFailure = undefined
    world.commandOutput = ''
    world.pingFailure = undefined
    world.testFailure = undefined
  })

  it('never lets the status command run unbounded', async () => {
    await manager.serviceStatus()

    assert.deepEqual(world.commandRuns, [
      { file: '/opt/sparkle-service', args: ['service', 'status'], timeout: 5_000 }
    ])
  })

  it('reports unknown when the status command is killed by its timeout', async () => {
    world.commandFailure = Object.assign(new Error('Command failed'), {
      killed: true,
      stdout: '',
      stderr: ''
    })

    assert.equal(await manager.serviceStatus(), 'unknown')
  })

  it('still reads not-installed from the output of a failed status command', async () => {
    world.commandFailure = Object.assign(new Error('Command failed'), {
      stdout: notInstalledOutput,
      stderr: ''
    })

    assert.equal(await manager.serviceStatus(), 'not-installed')
  })

  const decisions: Array<[string, () => void, ServiceState]> = [
    [
      'not-installed from the status output',
      () => {
        world.commandOutput = notInstalledOutput
      },
      'not-installed'
    ],
    ['running when ping and test both answer', () => {}, 'running'],
    [
      'need-init when the service rejects the signature',
      () => {
        world.testFailure = new ServiceAPIError('unauthorized', { status: 401 })
      },
      'need-init'
    ],
    [
      'need-init when the service is not initialised yet',
      () => {
        world.testFailure = new ServiceAPIError('not initialised', { status: 503 })
      },
      'need-init'
    ],
    [
      'unknown when the service answers test with another failure',
      () => {
        world.testFailure = new ServiceAPIError('boom', { status: 500 })
      },
      'unknown'
    ],
    [
      'need-init when the socket is not accessible',
      () => {
        world.pingFailure = new Error('connect EACCES /tmp/sparkle-service.sock')
      },
      'need-init'
    ],
    [
      'stopped when nothing listens on the socket',
      () => {
        world.pingFailure = new Error('connect ECONNREFUSED /tmp/sparkle-service.sock')
      },
      'stopped'
    ]
  ]
  for (const [name, arrange, expected] of decisions) {
    it(`reports ${name}`, async () => {
      arrange()

      assert.equal(await manager.serviceStatus(), expected)
    })
  }
})
