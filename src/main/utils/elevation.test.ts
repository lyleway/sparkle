import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import type { SubprocessElevationPlatform } from './elevationCommandCore'

type ElevationModule = typeof import('./elevation')

interface SubprocessRun {
  platform: SubprocessElevationPlatform
  command: string
  args: string[]
  waiter?: AbortSignal
}

const world: {
  backstopMs: number[]
  subprocessRuns: SubprocessRun[]
  nativeAdmin: boolean
  nativeExitCode: number
  nativeRuns: Array<{ command: string; args: string[] }>
} = { backstopMs: [], subprocessRuns: [], nativeAdmin: false, nativeExitCode: 0, nativeRuns: [] }

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const setPlatform = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform })
}

/** 提权状态缓存在模块里，每个场景都要一份全新的模块实例。 */
function loadElevation(): ElevationModule {
  delete require.cache[require.resolve('./elevation')]
  return require('./elevation')
}

describe('execWithElevation', () => {
  before(() => {
    mock.module('./subprocessElevation', {
      exports: {
        createSubprocessElevator: (backstopMs: number) => {
          world.backstopMs.push(backstopMs)
          return {
            run: async (
              platform: SubprocessElevationPlatform,
              command: string,
              args: string[],
              waiter?: AbortSignal
            ) => {
              world.subprocessRuns.push({ platform, command, args, waiter })
            }
          }
        }
      }
    })
    mock.module(require.resolve('@uruhalushia/sparkle-native'), {
      exports: {
        isRunningAsAdmin: () => world.nativeAdmin,
        runElevated: (command: string, args: string[]) => {
          world.nativeRuns.push({ command, args })
          return world.nativeExitCode
        }
      }
    })
  })

  beforeEach(() => {
    world.backstopMs = []
    world.subprocessRuns = []
    world.nativeAdmin = false
    world.nativeExitCode = 0
    world.nativeRuns = []
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform)
  })

  for (const platform of ['darwin', 'linux'] as const) {
    it(`hands the request to the prompt elevator on ${platform}, with the caller's signal`, async () => {
      setPlatform(platform)
      const { execWithElevation } = loadElevation()
      const waiter = new AbortController()

      await execWithElevation('/opt/service', ['install'], { signal: waiter.signal })

      assert.deepEqual(world.subprocessRuns, [
        { platform, command: '/opt/service', args: ['install'], waiter: waiter.signal }
      ])
      assert.deepEqual(world.backstopMs, [120_000])
      assert.deepEqual(world.nativeRuns, [])
    })
  }

  it('uses the native elevation on Windows when the app is not an administrator', async () => {
    setPlatform('win32')
    const { execWithElevation } = loadElevation()

    await execWithElevation('schtasks.exe', ['/query'])

    assert.deepEqual(world.nativeRuns, [{ command: 'schtasks.exe', args: ['/query'] }])
    assert.deepEqual(world.subprocessRuns, [])
  })

  it('reports a failing native elevation on Windows with the exit code', async () => {
    setPlatform('win32')
    world.nativeExitCode = 5
    const { execWithElevation } = loadElevation()

    await assert.rejects(
      execWithElevation('schtasks.exe', ['/create']),
      /^Error: Windows 提权执行失败：exit code 5$/
    )
  })

  it('runs the command directly on Windows when the app already is an administrator', async () => {
    setPlatform('win32')
    world.nativeAdmin = true
    const { execWithElevation } = loadElevation()

    await execWithElevation(process.execPath, ['-e', ''])
    await assert.rejects(
      execWithElevation(process.execPath, ['-e', 'process.exit(3)']),
      /^Error: Windows 提权执行失败：/
    )

    assert.deepEqual(world.nativeRuns, [])
  })

  it('does nothing on platforms without an elevation mechanism', async () => {
    setPlatform('freebsd')
    const { execWithElevation } = loadElevation()

    await execWithElevation('/opt/service', ['install'])

    assert.deepEqual(world.subprocessRuns, [])
    assert.deepEqual(world.nativeRuns, [])
  })
})
