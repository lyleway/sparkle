import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { makeTempDir } from '../../../scripts/testing/tempDirs'
import type { ElevationOptions } from '../utils/elevation'
import { buildCorePermissionScript } from './permissionScriptCore'

type PermissionModule = typeof import('./permission')

interface ElevationCall {
  command: string
  args: string[]
  options: ElevationOptions | undefined
}

const defaultCoreDir = '/work dir'

const world: {
  coreDir: string
  elevations: ElevationCall[]
  elevationFailure: Error | undefined
  elevateTasks: number
} = { coreDir: defaultCoreDir, elevations: [], elevationFailure: undefined, elevateTasks: 0 }

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const setPlatform = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform })
}

describe('core permission', () => {
  let permission: PermissionModule

  before(() => {
    mock.module('../utils/dirs', {
      exports: { mihomoCorePath: (name: string) => `${world.coreDir}/${name}` }
    })
    mock.module('../utils/elevation', {
      exports: {
        execWithElevation: async (
          command: string,
          args: string[],
          options?: ElevationOptions
        ): Promise<void> => {
          world.elevations.push({ command, args, options })
          if (world.elevationFailure) {
            throw world.elevationFailure
          }
        }
      }
    })
    mock.module('../sys/misc', {
      exports: {
        createElevateTask: async (): Promise<void> => {
          world.elevateTasks++
        }
      }
    })
    permission = require('./permission')
  })

  beforeEach(() => {
    world.coreDir = defaultCoreDir
    world.elevations = []
    world.elevationFailure = undefined
    world.elevateTasks = 0
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform)
  })

  it('grants every core with a single prompt on macOS', async () => {
    setPlatform('darwin')

    await permission.manualGrantCorePermition()

    assert.deepEqual(world.elevations, [
      {
        command: 'sh',
        args: [
          '-c',
          buildCorePermissionScript('grant', 'darwin'),
          'sh',
          '/work dir/mihomo',
          '/work dir/mihomo-alpha'
        ],
        options: {}
      }
    ])
  })

  it('grants only the requested core and forwards the caller signal on Linux', async () => {
    setPlatform('linux')
    const waiter = new AbortController()

    await permission.manualGrantCorePermition(['mihomo-alpha'], { signal: waiter.signal })

    assert.deepEqual(world.elevations, [
      {
        command: 'sh',
        args: ['-c', buildCorePermissionScript('grant', 'linux'), 'sh', '/work dir/mihomo-alpha'],
        options: { signal: waiter.signal }
      }
    ])
  })

  it('revokes with one prompt as well', async () => {
    setPlatform('darwin')

    await permission.revokeCorePermission(['mihomo'])

    assert.deepEqual(world.elevations, [
      {
        command: 'sh',
        args: ['-c', buildCorePermissionScript('revoke', 'darwin'), 'sh', '/work dir/mihomo'],
        options: {}
      }
    ])
  })

  it('grants through the elevated scheduled task on Windows and never revokes there', async () => {
    setPlatform('win32')

    await permission.manualGrantCorePermition()
    await permission.revokeCorePermission()

    assert.equal(world.elevateTasks, 1)
    assert.deepEqual(world.elevations, [])
  })

  it('reports a cancelled prompt as UserCancelledError, whatever the wording', async () => {
    setPlatform('darwin')
    world.elevationFailure = new Error('macOS 提权执行失败：execution error: User canceled. (-128)')

    await assert.rejects(permission.manualGrantCorePermition(['mihomo']), {
      name: 'UserCancelledError'
    })
    await assert.rejects(permission.revokeCorePermission(['mihomo']), {
      name: 'UserCancelledError'
    })
  })

  it('rethrows real failures unchanged', async () => {
    setPlatform('linux')
    world.elevationFailure = new Error('Linux 提权执行失败：pkexec not found')

    await assert.rejects(
      permission.manualGrantCorePermition(['mihomo']),
      /^Error: Linux 提权执行失败：pkexec not found$/
    )
  })

  it('lets the caller tell its own abort apart from a user cancel', async () => {
    setPlatform('darwin')
    const waiter = new AbortController()
    const reason = new Error('TUN_PERMISSION_TIMEOUT')
    world.elevationFailure = reason
    waiter.abort(reason)

    await assert.rejects(
      permission.manualGrantCorePermition(['mihomo'], { signal: waiter.signal }),
      (error: unknown) => error === reason
    )
  })
  describe('permission check', () => {
    const installCore = (dir: string, name: string, mode: number): void => {
      const file = path.join(dir, name)
      writeFileSync(file, '')
      chmodSync(file, mode)
    }

    it('reports which cores carry the setuid bit', async () => {
      world.coreDir = makeTempDir('spk-core-perm-')
      installCore(world.coreDir, 'mihomo', 0o4755)
      installCore(world.coreDir, 'mihomo-alpha', 0o755)

      assert.deepEqual(await permission.checkCorePermission(), {
        mihomo: true,
        'mihomo-alpha': false
      })
      assert.equal(permission.checkCorePermissionSync('mihomo'), true)
      assert.equal(permission.checkCorePermissionSync('mihomo-alpha'), false)
    })

    it('treats a core that is not installed as not permitted', async () => {
      world.coreDir = makeTempDir('spk-core-perm-')

      assert.deepEqual(await permission.checkCorePermission(), {
        mihomo: false,
        'mihomo-alpha': false
      })
      assert.equal(permission.checkCorePermissionSync('mihomo'), false)
    })

    it('needs no permission on Windows', () => {
      setPlatform('win32')

      assert.equal(permission.checkCorePermissionSync('mihomo'), true)
    })
  })
})
