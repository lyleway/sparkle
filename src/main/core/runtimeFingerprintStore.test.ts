import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import type {
  readAppliedRuntimeFingerprint,
  writeAppliedRuntimeFingerprint
} from './runtimeFingerprintStore'

describe('runtimeFingerprintStore', () => {
  let root: string
  let workDir: string
  let profileWorkRoot: string
  const appConfig: { diffWorkDir: boolean } = { diffWorkDir: false }
  const profileConfig: { current?: string } = { current: 'p1' }

  let readFp: typeof readAppliedRuntimeFingerprint
  let writeFp: typeof writeAppliedRuntimeFingerprint

  before(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'sparkle-fp-store-'))
    workDir = path.join(root, 'work')
    profileWorkRoot = path.join(root, 'profiles-work')

    mock.module('../config', {
      exports: {
        getAppConfig: async (): Promise<{ diffWorkDir: boolean }> => ({ ...appConfig }),
        getProfileConfig: async (): Promise<{ current?: string }> => ({ ...profileConfig })
      }
    })
    mock.module('../utils/dirs', {
      exports: {
        mihomoWorkDir: (): string => workDir,
        mihomoProfileWorkDir: (id?: string): string => path.join(profileWorkRoot, String(id))
      }
    })

    const loaded = await import('./runtimeFingerprintStore')
    readFp = loaded.readAppliedRuntimeFingerprint
    writeFp = loaded.writeAppliedRuntimeFingerprint
  })

  beforeEach(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(profileWorkRoot, { recursive: true, force: true })
    appConfig.diffWorkDir = false
    profileConfig.current = 'p1'
  })

  after(() => {
    mock.restoreAll()
    rmSync(root, { recursive: true, force: true })
  })

  it('returns undefined when no fingerprint file exists or when the file is corrupt', async () => {
    assert.equal(await readFp(), undefined)
    await writeFp('abc123')
    writeFileSync(path.join(workDir, '.applied-runtime-fingerprint.json'), '{bad json', 'utf-8')
    assert.equal(await readFp(), undefined)
  })

  it('persists and reads back the fingerprint in workDir and profileWorkDir', async () => {
    await writeFp('fp-shared')
    assert.equal(await readFp(), 'fp-shared')

    appConfig.diffWorkDir = true
    assert.equal(await readFp(), undefined)
    await writeFp('fp-isolated')
    assert.equal(await readFp(), 'fp-isolated')

    appConfig.diffWorkDir = false
    assert.equal(await readFp(), 'fp-shared')
  })
})
