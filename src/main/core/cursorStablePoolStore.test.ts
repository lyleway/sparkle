import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import {
  readFile as realReadFile,
  rename as realRename,
  writeFile as realWriteFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import type * as Store from './cursorStablePoolStore'
import { POOL_STATE_VERSION, type PoolState } from './cursorStablePoolState'

type WriteFile = typeof realWriteFile

const STATE: PoolState = {
  version: POOL_STATE_VERSION,
  profileId: 'p1',
  members: [
    { name: '日本 01', deadStrikes: 0 },
    { name: '台湾 01', deadStrikes: 1 }
  ],
  retiredAtMs: { '韩国 01': 1_700_000_000_000 }
}

describe('cursorStablePoolStore', () => {
  let root = ''
  let dataDir = ''
  let store: typeof Store
  let writeHook: WriteFile = realWriteFile
  const stateFile = (): string => path.join(dataDir, 'cursor-stable-pool.json')

  /** 每次装载全新的模块实例：状态缓存在模块内，新实例等同一次重启。 */
  const freshStore = (): typeof Store => {
    delete require.cache[require.resolve('./cursorStablePoolStore')]
    return require('./cursorStablePoolStore') as typeof Store
  }

  before(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sparkle-stable-pool-'))
    mock.module('../utils/dirs', { exports: { dataDir: () => dataDir } })
    mock.module('fs/promises', {
      exports: {
        readFile: realReadFile,
        rename: realRename,
        writeFile: ((...args: Parameters<WriteFile>) => writeHook(...args)) as WriteFile
      }
    })
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    dataDir = path.join(root, 'data')
    rmSync(dataDir, { recursive: true, force: true })
    mkdirSync(dataDir, { recursive: true })
    writeHook = realWriteFile
    store = freshStore()
  })

  it('has no state before anything was saved', async () => {
    assert.equal(await store.loadCursorStablePoolState(), undefined)
    assert.equal(existsSync(stateFile()), false, 'reading must not create the file')
  })

  it('serves a saved state from memory and writes it through to disk', async () => {
    await store.saveCursorStablePoolState(STATE)

    assert.deepEqual(await store.loadCursorStablePoolState(), STATE)
    assert.deepEqual(JSON.parse(readFileSync(stateFile(), 'utf8')), STATE)
  })

  it('survives a restart', async () => {
    await store.saveCursorStablePoolState(STATE)

    store = freshStore()

    assert.deepEqual(await store.loadCursorStablePoolState(), STATE)
  })

  it('treats a corrupt or structurally wrong file as no state', async () => {
    for (const content of ['{not json', '[]', JSON.stringify({ profileId: 'p1' })]) {
      writeFileSync(stateFile(), content)
      store = freshStore()
      assert.equal(await store.loadCursorStablePoolState(), undefined, content)
    }
  })

  it('keeps serving the new state when the disk write fails', async () => {
    writeHook = (() => Promise.reject(new Error('disk full'))) as WriteFile

    await store.saveCursorStablePoolState(STATE)

    assert.deepEqual(await store.loadCursorStablePoolState(), STATE)
  })

  it('ends up with the last state when saves overlap', async () => {
    const second: PoolState = { ...STATE, members: [{ name: '日本 01', deadStrikes: 0 }] }

    await Promise.all([
      store.saveCursorStablePoolState(STATE),
      store.saveCursorStablePoolState(second)
    ])

    assert.deepEqual(JSON.parse(readFileSync(stateFile(), 'utf8')), second)
    assert.deepEqual(await store.loadCursorStablePoolState(), second)
  })
})
