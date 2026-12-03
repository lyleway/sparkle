import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { makeTempDir } from '../../../scripts/testing/tempDirs'

type FallbackModule = typeof import('./fallback')

const markerName = 'app-update-service-fallback-paused'
const pauseGraceMs = 10 * 60 * 1000
const now = 1_800_000_000_000

const world: { dataDir: string; logs: string[] } = { dataDir: '', logs: [] }

const markerFile = (): string => path.join(world.dataDir, markerName)

describe('service fallback pause for app updates', () => {
  let fallback: FallbackModule

  before(() => {
    mock.module('../utils/dirs', { exports: { dataDir: () => world.dataDir } })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string) => {
          world.logs.push(line)
        }
      }
    })
  })

  /** 暂停标记既在进程内存里也在磁盘上，每个用例都要一份全新的模块实例。 */
  beforeEach(() => {
    world.dataDir = makeTempDir('spk-fallback-')
    world.logs = []
    mock.timers.enable({ apis: ['Date'] })
    mock.timers.setTime(now)
    delete require.cache[require.resolve('./fallback')]
    fallback = require('./fallback')
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it('is not paused without a marker, and waits the normal time for the service', () => {
    assert.equal(fallback.isServiceFallbackPausedForAppUpdate(), false)
    assert.equal(fallback.shouldSkipServiceUnavailableFallback(), false)
    assert.deepEqual(fallback.getServiceFallbackPolicy(), {
      pausedForAppUpdate: false,
      connectionRetryTimeout: 10_000
    })
  })

  it('pausing records the time, skips the fallback and waits longer for the service', async () => {
    await fallback.pauseServiceFallbackForAppUpdate()

    assert.equal(readFileSync(markerFile(), 'utf-8'), String(now))
    assert.equal(fallback.shouldSkipServiceUnavailableFallback(), true)
    assert.deepEqual(fallback.getServiceFallbackPolicy(), {
      pausedForAppUpdate: true,
      connectionRetryTimeout: 60_000
    })
    assert.ok(world.logs.some((line) => line.includes('pause service unavailable fallback')))
  })

  it('a pause set in this process holds until it is cleared, however old its marker gets', async () => {
    await fallback.pauseServiceFallbackForAppUpdate()
    mock.timers.setTime(now + 2 * pauseGraceMs)

    assert.equal(fallback.isServiceFallbackPausedForAppUpdate(), true)
  })

  it('a fresh marker left by a previous run still pauses, up to and including the grace period', () => {
    writeFileSync(markerFile(), String(now - pauseGraceMs))

    assert.equal(fallback.isServiceFallbackPausedForAppUpdate(), true)
    assert.equal(existsSync(markerFile()), true)
  })

  it('an expired marker no longer pauses and is removed', () => {
    writeFileSync(markerFile(), String(now - pauseGraceMs - 1))

    assert.equal(fallback.isServiceFallbackPausedForAppUpdate(), false)
    assert.equal(existsSync(markerFile()), false)
  })

  for (const content of ['not-a-time', 'Infinity']) {
    it(`a marker that is not a finite timestamp (${content}) does not pause and is removed`, () => {
      writeFileSync(markerFile(), content)

      assert.equal(fallback.isServiceFallbackPausedForAppUpdate(), false)
      assert.equal(existsSync(markerFile()), false)
    })
  }

  it('clearing lifts the pause at once and removes the marker', async () => {
    await fallback.pauseServiceFallbackForAppUpdate()

    await fallback.clearAppUpdateServiceFallbackPause()

    assert.equal(fallback.isServiceFallbackPausedForAppUpdate(), false)
    assert.equal(existsSync(markerFile()), false)
  })

  it('clearing never throws, even when the marker cannot be removed', async () => {
    await fallback.pauseServiceFallbackForAppUpdate()
    rmSync(markerFile())
    mkdirSync(markerFile())

    await fallback.clearAppUpdateServiceFallbackPause()

    assert.equal(fallback.isServiceFallbackPausedForAppUpdate(), false)
  })
})
