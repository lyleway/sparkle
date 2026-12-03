import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { afterEach, before, describe, it, mock } from 'node:test'
import { makeTempDir } from '../../../scripts/testing/tempDirs'
import { createCoreHookWaiter } from './coreHookWaiter'

type StartupHookModule = typeof import('./startupHook')

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

describe('createCoreStartupHook', () => {
  // 目录名里的空格与引号必须被转义，否则授权后的 sh 会把它拆成多个参数
  const dataDirectory = makeTempDir("sparkle hook 'dir' ")
  let startupHook: StartupHookModule

  before(() => {
    mock.module('../utils/dirs', { exports: { dataDir: () => dataDirectory } })
    startupHook = require('./startupHook')
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform)
  })

  it('touches the up and down marker files through a real sh, whatever the directory is called', async () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' })
    const hook = await startupHook.createCoreStartupHook()

    assert.equal(hook.hookDir, path.join(dataDirectory, 'core-hooks'))
    assert.equal(existsSync(hook.upFile), false)

    execFileSync('sh', ['-c', hook.postUpCommand])
    assert.equal(existsSync(hook.upFile), true)

    const downFile = hook.upFile.replace(/\.up$/, '.down')
    assert.equal(existsSync(downFile), false)
    execFileSync('sh', ['-c', hook.postDownCommand])
    assert.equal(existsSync(downFile), true)
  })

  it('uses the Windows shell syntax on Windows', async () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' })
    delete process.env.ProgramData

    const hook = await startupHook.createCoreStartupHook()

    assert.equal(hook.postUpCommand, `type nul > ${hook.upFile}`)
  })

  it('hands out the hook waiter of coreHookWaiter itself, so callers wait with the tested implementation', () => {
    assert.equal(startupHook.createCoreHookWaiter, createCoreHookWaiter)
  })
})
