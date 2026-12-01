import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import type * as AgyState from './sparkleAgyState'

const NOW = 1_700_000_000_000
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

describe('sparkleAgyState', () => {
  let root = ''
  let dataDir = ''
  let store: typeof AgyState
  const stateFile = (): string => path.join(dataDir, 'sparkle-agy-state.json')

  before(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sparkle-agy-state-'))
    mock.module('../utils/dirs', { exports: { dataDir: () => dataDir } })
    store = require('./sparkleAgyState') as typeof AgyState
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    dataDir = path.join(root, 'data')
    rmSync(dataDir, { recursive: true, force: true })
    mkdirSync(dataDir, { recursive: true })
  })

  it('starts from a healthy, empty state when there is no state file', async () => {
    const { state } = await store.openAgyState(NOW)

    assert.deepEqual(state, {
      pin: null,
      lastPinCheckMs: 0,
      lastUpgradeScanMs: 0,
      phase: 'healthy',
      emptyRounds: 0,
      repairSkipUntilMs: 0,
      pinUnknownStreak: 0,
      attempts: new Map(),
      flags: new Map(),
      evidenceRepairs: []
    })
  })

  it('starts from the default state when the file is corrupt or not an object', async () => {
    for (const content of ['', '{"phase":', 'null', '[1,2]', '"healthy"', '42']) {
      writeFileSync(stateFile(), content, 'utf8')

      const { state } = await store.openAgyState(NOW)

      assert.equal(state.phase, 'healthy', content)
      assert.equal(state.emptyRounds, 0, content)
      assert.equal(state.attempts.size, 0, content)
    }
  })

  it('restores what the previous process committed', async () => {
    const first = await store.openAgyState(NOW)
    first.state.phase = 'exhausted'
    first.state.emptyRounds = 2
    first.state.repairSkipUntilMs = NOW + 30 * MINUTE_MS
    first.state.pinUnknownStreak = 1
    first.state.attempts.set('node-a', NOW - 5 * MINUTE_MS)
    first.state.flags.set('node-b', NOW - 3 * HOUR_MS)
    first.state.pin = { name: 'node-a', sinceMs: NOW - 20 * MINUTE_MS }
    first.state.lastPinCheckMs = NOW - 10 * MINUTE_MS
    first.state.lastUpgradeScanMs = NOW - 2 * HOUR_MS
    first.state.evidenceRepairs = [NOW - 30 * MINUTE_MS]
    await first.commit()

    const second = await store.openAgyState(NOW + MINUTE_MS)

    assert.deepEqual(second.state, first.state)
  })

  it('falls back field by field, keeping the valid ones', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({
        phase: 'bogus',
        emptyRounds: -1,
        repairSkipUntilMs: 'soon',
        pinUnknownStreak: 3,
        attempts: { good: NOW - MINUTE_MS, text: 'yesterday', missing: null },
        flags: ['not', 'a', 'map'],
        pin: { name: '', sinceMs: NOW },
        lastPinCheckMs: -5,
        lastUpgradeScanMs: 'yesterday',
        evidenceRepairs: [NOW - MINUTE_MS, 'recently', null, Number.NaN]
      }),
      'utf8'
    )

    const { state } = await store.openAgyState(NOW)

    assert.equal(state.phase, 'healthy')
    assert.equal(state.emptyRounds, 0)
    assert.equal(state.repairSkipUntilMs, 0)
    assert.equal(state.pinUnknownStreak, 3)
    assert.deepEqual([...state.attempts], [['good', NOW - MINUTE_MS]])
    assert.equal(state.flags.size, 0)
    assert.equal(state.pin, null)
    assert.equal(state.lastPinCheckMs, 0)
    assert.equal(state.lastUpgradeScanMs, 0)
    assert.deepEqual(state.evidenceRepairs, [NOW - MINUTE_MS])
  })

  it('rejects a pin that lacks a name or a numeric tenure start', async () => {
    for (const pin of [
      null,
      'node',
      { name: 'node' },
      { sinceMs: NOW },
      { name: 1, sinceMs: NOW }
    ]) {
      writeFileSync(stateFile(), JSON.stringify({ pin }), 'utf8')

      assert.equal((await store.openAgyState(NOW)).state.pin, null, JSON.stringify(pin))
    }
  })

  it('forgets evidence repairs once they leave the rate-limit window', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({ evidenceRepairs: [NOW - HOUR_MS, NOW - HOUR_MS + 1, NOW] }),
      'utf8'
    )

    const { state } = await store.openAgyState(NOW)

    assert.deepEqual(state.evidenceRepairs, [NOW - HOUR_MS + 1, NOW])
  })

  it('drops attempts older than the retention window and keeps the rest', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({
        attempts: {
          fresh: NOW - 1,
          insideWindow: NOW - HOUR_MS + 1,
          outsideWindow: NOW - HOUR_MS
        }
      }),
      'utf8'
    )

    const { state } = await store.openAgyState(NOW)

    assert.deepEqual([...state.attempts.keys()].sort(), ['fresh', 'insideWindow'])
  })

  it('forgets flags after 24 hours and remembers them before that', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({
        flags: {
          justFlagged: NOW,
          insideMemory: NOW - 24 * HOUR_MS + 1,
          outsideMemory: NOW - 24 * HOUR_MS
        }
      }),
      'utf8'
    )

    const { state } = await store.openAgyState(NOW)

    assert.deepEqual([...state.flags.keys()].sort(), ['insideMemory', 'justFlagged'])
  })

  it('writes nothing when nothing changed, and only once per change', async () => {
    const handle = await store.openAgyState(NOW)
    await handle.commit()
    assert.equal(existsSync(stateFile()), false)

    handle.state.emptyRounds = 1
    await handle.commit()
    assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).emptyRounds, 1)

    rmSync(stateFile())
    await handle.commit()
    assert.equal(existsSync(stateFile()), false)
  })

  it('reports a failed write and retries it on the next commit', async () => {
    const handle = await store.openAgyState(NOW)
    handle.state.phase = 'repairing'
    rmSync(dataDir, { recursive: true, force: true })

    await assert.rejects(handle.commit())

    mkdirSync(dataDir, { recursive: true })
    await handle.commit()
    assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).phase, 'repairing')
  })

  describe('a pin adopted before any real agy request verified it', () => {
    const adopt = async (): Promise<AgyState.AgyStateHandle> => {
      const handle = await store.openAgyState(NOW)
      handle.state.pin = { name: 'node-a', sinceMs: NOW }
      store.markAgyPinTentative(handle.state)
      return handle
    }

    it('is remembered as unverified across processes', async () => {
      await (await adopt()).commit()

      const { state } = await store.openAgyState(NOW)

      assert.deepEqual(state.pin, { name: 'node-a', sinceMs: NOW, tentative: true })
    })

    it('trusts the stored flag only when it is exactly true', async () => {
      for (const tentative of ['yes', 1, false, null, [true]]) {
        writeFileSync(
          stateFile(),
          JSON.stringify({ pin: { name: 'node-a', sinceMs: NOW, tentative } }),
          'utf8'
        )

        const { state } = await store.openAgyState(NOW)

        assert.deepEqual(state.pin, { name: 'node-a', sinceMs: NOW }, JSON.stringify(tentative))
      }
    })

    it('is confirmed once a real request gave a verdict, and the flag leaves the file', async () => {
      const handle = await adopt()
      await handle.commit()

      store.confirmAgyPin(handle.state)
      await handle.commit()

      assert.deepEqual(JSON.parse(readFileSync(stateFile(), 'utf8')).pin, {
        name: 'node-a',
        sinceMs: NOW
      })
    })

    it('has nothing to mark or confirm while no pin is tracked', async () => {
      const { state } = await store.openAgyState(NOW)

      store.markAgyPinTentative(state)
      store.confirmAgyPin(state)

      assert.equal(state.pin, null)
    })

    it('is the only exit the provider has to retain', async () => {
      const { state } = await store.openAgyState(NOW)
      assert.deepEqual(store.retainedExitNames(state), [])

      state.pin = { name: 'node-a', sinceMs: NOW }
      assert.deepEqual(store.retainedExitNames(state), [], 'a verified or ordinary pin')

      store.markAgyPinTentative(state)
      assert.deepEqual(store.retainedExitNames(state), ['node-a'])

      store.confirmAgyPin(state)
      assert.deepEqual(store.retainedExitNames(state), [])
    })

    it('is what the provider pipeline reads back from disk, without writing anything', async () => {
      assert.deepEqual(await store.loadAgyRetainedExits(), [])

      await (await adopt()).commit()
      const written = readFileSync(stateFile(), 'utf8')

      assert.deepEqual(await store.loadAgyRetainedExits(), ['node-a'])
      assert.equal(readFileSync(stateFile(), 'utf8'), written)
    })
  })
})
