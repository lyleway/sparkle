import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { AGY_PROBE_METHOD } from './sparkleAgyProbeMethod'
import { AGY_STALL_MEMORY_MS } from './sparkleAgyReputation'
import type * as AgyState from './sparkleAgyState'
import { useAgyStateRig } from './sparkleAgyStateRig'

const NOW = 1_700_000_000_000
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

describe('sparkleAgyState', () => {
  const rig = useAgyStateRig()
  const { stateFile } = rig

  it('starts from a healthy, empty state when there is no state file', async () => {
    const { state } = await rig.store.openAgyState(NOW)

    assert.deepEqual(state, {
      pin: null,
      lastPinCheckMs: 0,
      lastUpgradeScanMs: 0,
      tentativeRetryAtMs: 0,
      phase: 'healthy',
      emptyRounds: 0,
      repairSkipUntilMs: 0,
      pinUnknownStreak: 0,
      attempts: new Map(),
      rejections: new Map(),
      proofs: new Map(),
      stalls: new Map(),
      evidenceRepairs: []
    })
  })

  it('starts from the default state when the file is corrupt or not an object', async () => {
    for (const content of ['', '{"phase":', 'null', '[1,2]', '"healthy"', '42']) {
      writeFileSync(stateFile(), content, 'utf8')

      const { state } = await rig.store.openAgyState(NOW)

      assert.equal(state.phase, 'healthy', content)
      assert.equal(state.emptyRounds, 0, content)
      assert.equal(state.attempts.size, 0, content)
    }
  })

  it('restores what the previous process committed', async () => {
    const first = await rig.store.openAgyState(NOW)
    first.state.phase = 'exhausted'
    first.state.emptyRounds = 2
    first.state.repairSkipUntilMs = NOW + 30 * MINUTE_MS
    first.state.pinUnknownStreak = 1
    first.state.attempts.set('node-a', NOW - 5 * MINUTE_MS)
    first.state.rejections.set('node-b', NOW - 3 * HOUR_MS)
    first.state.proofs.set('node-e', NOW - 2 * HOUR_MS)
    first.state.stalls.set('node-d', NOW - 20 * MINUTE_MS)
    first.state.pin = { name: 'node-a', sinceMs: NOW - 20 * MINUTE_MS }
    first.state.lastPinCheckMs = NOW - 10 * MINUTE_MS
    first.state.lastUpgradeScanMs = NOW - 2 * HOUR_MS
    first.state.tentativeRetryAtMs = NOW + MINUTE_MS
    first.state.evidenceRepairs = [NOW - 30 * MINUTE_MS]
    await first.commit()

    const second = await rig.store.openAgyState(NOW + MINUTE_MS)

    assert.deepEqual(second.state, first.state)
  })

  it('falls back field by field, keeping the valid ones', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({
        probeMethod: AGY_PROBE_METHOD,
        phase: 'bogus',
        emptyRounds: -1,
        repairSkipUntilMs: 'soon',
        pinUnknownStreak: 3,
        attempts: { good: NOW - MINUTE_MS, text: 'yesterday', missing: null },
        rejections: ['not', 'a', 'map'],
        proofs: 42,
        stalls: 'unknown',
        pin: { name: '', sinceMs: NOW },
        lastPinCheckMs: -5,
        lastUpgradeScanMs: 'yesterday',
        tentativeRetryAtMs: 'soon',
        evidenceRepairs: [NOW - MINUTE_MS, 'recently', null, Number.NaN]
      }),
      'utf8'
    )

    const { state } = await rig.store.openAgyState(NOW)

    assert.equal(state.phase, 'healthy')
    assert.equal(state.emptyRounds, 0)
    assert.equal(state.repairSkipUntilMs, 0)
    assert.equal(state.pinUnknownStreak, 3)
    assert.deepEqual([...state.attempts], [['good', NOW - MINUTE_MS]])
    assert.equal(state.rejections.size, 0)
    assert.equal(state.proofs.size, 0)
    assert.equal(state.stalls.size, 0)
    assert.equal(state.pin, null)
    assert.equal(state.lastPinCheckMs, 0)
    assert.equal(state.lastUpgradeScanMs, 0)
    assert.equal(state.tentativeRetryAtMs, 0)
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

      assert.equal((await rig.store.openAgyState(NOW)).state.pin, null, JSON.stringify(pin))
    }
  })

  it('forgets evidence repairs once they leave the rate-limit window', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({ evidenceRepairs: [NOW - HOUR_MS, NOW - HOUR_MS + 1, NOW] }),
      'utf8'
    )

    const { state } = await rig.store.openAgyState(NOW)

    assert.deepEqual(state.evidenceRepairs, [NOW - HOUR_MS + 1, NOW])
  })

  it('drops attempts older than the retention window and keeps the rest', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({
        probeMethod: AGY_PROBE_METHOD,
        attempts: {
          fresh: NOW - 1,
          insideWindow: NOW - HOUR_MS + 1,
          outsideWindow: NOW - HOUR_MS
        }
      }),
      'utf8'
    )

    const { state } = await rig.store.openAgyState(NOW)

    assert.deepEqual([...state.attempts.keys()].sort(), ['fresh', 'insideWindow'])
  })

  it('counts an attempt time from the future as now, so it still ages out', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({ probeMethod: AGY_PROBE_METHOD, attempts: { skewed: NOW + 5 * HOUR_MS } }),
      'utf8'
    )

    const { state } = await rig.store.openAgyState(NOW)

    assert.deepEqual([...state.attempts], [['skewed', NOW]])
  })

  it('forgets a stall once it is older than the stall memory, and counts one from the future as now', async () => {
    writeFileSync(
      stateFile(),
      JSON.stringify({
        stalls: {
          fresh: NOW - 1,
          insideMemory: NOW - AGY_STALL_MEMORY_MS + 1,
          outsideMemory: NOW - AGY_STALL_MEMORY_MS,
          skewed: NOW + 5 * HOUR_MS
        }
      }),
      'utf8'
    )

    const { state } = await rig.store.openAgyState(NOW)

    assert.deepEqual(Object.fromEntries(state.stalls), {
      fresh: NOW - 1,
      insideMemory: NOW - AGY_STALL_MEMORY_MS + 1,
      skewed: NOW
    })
  })

  it('clears the repair backoff, the unknown streak and a pending retry together', async () => {
    const { state } = await rig.store.openAgyState(NOW)
    state.emptyRounds = 3
    state.repairSkipUntilMs = NOW + HOUR_MS
    state.pinUnknownStreak = 1
    state.tentativeRetryAtMs = NOW + MINUTE_MS

    rig.store.clearAgyRepairBackoff(state)

    assert.equal(state.emptyRounds, 0)
    assert.equal(state.repairSkipUntilMs, 0)
    assert.equal(state.pinUnknownStreak, 0)
    assert.equal(state.tentativeRetryAtMs, 0)
  })

  it('writes nothing when nothing changed, and only once per change', async () => {
    const handle = await rig.store.openAgyState(NOW)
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
    const handle = await rig.store.openAgyState(NOW)
    handle.state.phase = 'repairing'
    rmSync(rig.dataDir, { recursive: true, force: true })

    await assert.rejects(handle.commit())

    mkdirSync(rig.dataDir, { recursive: true })
    await handle.commit()
    assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).phase, 'repairing')
  })

  describe('a pin adopted before any real agy request verified it', () => {
    const adopt = async (): Promise<AgyState.AgyStateHandle> => {
      const handle = await rig.store.openAgyState(NOW)
      handle.state.pin = { name: 'node-a', sinceMs: NOW }
      rig.store.markAgyPinTentative(handle.state)
      return handle
    }

    it('is remembered as unverified across processes', async () => {
      await (await adopt()).commit()

      const { state } = await rig.store.openAgyState(NOW)

      assert.deepEqual(state.pin, { name: 'node-a', sinceMs: NOW, tentative: true })
    })

    it('trusts the stored flag only when it is exactly true', async () => {
      for (const tentative of ['yes', 1, false, null, [true]]) {
        writeFileSync(
          stateFile(),
          JSON.stringify({ pin: { name: 'node-a', sinceMs: NOW, tentative } }),
          'utf8'
        )

        const { state } = await rig.store.openAgyState(NOW)

        assert.deepEqual(state.pin, { name: 'node-a', sinceMs: NOW }, JSON.stringify(tentative))
      }
    })

    it('is confirmed once a real request gave a verdict, and the flag leaves the file', async () => {
      const handle = await adopt()
      await handle.commit()

      rig.store.confirmAgyPin(handle.state)
      await handle.commit()

      assert.deepEqual(JSON.parse(readFileSync(stateFile(), 'utf8')).pin, {
        name: 'node-a',
        sinceMs: NOW
      })
    })

    it('has nothing to mark or confirm while no pin is tracked', async () => {
      const { state } = await rig.store.openAgyState(NOW)

      rig.store.markAgyPinTentative(state)
      rig.store.confirmAgyPin(state)

      assert.equal(state.pin, null)
    })

    it('is the only exit the provider has to retain', async () => {
      const { state } = await rig.store.openAgyState(NOW)
      assert.deepEqual(rig.store.retainedExitNames(state), [])

      state.pin = { name: 'node-a', sinceMs: NOW }
      assert.deepEqual(rig.store.retainedExitNames(state), [], 'a verified or ordinary pin')

      rig.store.markAgyPinTentative(state)
      assert.deepEqual(rig.store.retainedExitNames(state), ['node-a'])

      rig.store.confirmAgyPin(state)
      assert.deepEqual(rig.store.retainedExitNames(state), [])
    })

    it('is what the provider pipeline reads back from disk, without writing anything', async () => {
      assert.deepEqual((await rig.store.loadAgyProviderMemory(NOW)).retain, [])

      await (await adopt()).commit()
      const written = readFileSync(stateFile(), 'utf8')

      assert.deepEqual((await rig.store.loadAgyProviderMemory(NOW)).retain, ['node-a'])
      assert.equal(readFileSync(stateFile(), 'utf8'), written)
    })
  })

  describe('the probe method behind the derived state', () => {
    /** 旧手段留下的状态：退避、超时累计、复测时间与「已试」都带着旧手段的结论。 */
    const BEHIND_AN_OLD_PROBE = {
      pin: { name: 'node-a', sinceMs: NOW - HOUR_MS },
      lastPinCheckMs: NOW - MINUTE_MS,
      lastUpgradeScanMs: NOW - 2 * MINUTE_MS,
      tentativeRetryAtMs: NOW + MINUTE_MS,
      phase: 'exhausted',
      emptyRounds: 4,
      repairSkipUntilMs: NOW + 90 * MINUTE_MS,
      pinUnknownStreak: 2,
      attempts: { 'node-b': NOW - MINUTE_MS },
      rejections: { 'node-c': NOW - MINUTE_MS },
      proofs: { 'node-e': NOW - MINUTE_MS },
      stalls: { 'node-d': NOW - MINUTE_MS },
      evidenceRepairs: [NOW - MINUTE_MS]
    }

    const writeStateFile = (document: Record<string, unknown>): void =>
      writeFileSync(stateFile(), JSON.stringify(document), 'utf8')

    for (const [name, probeMethod] of [
      ['another method', { probeMethod: '--model gemini-3.8-flash-low' }],
      ['no method at all', {}]
    ] as const) {
      it(`forgets what a probe of ${name} concluded, so the current probe re-checks at once`, async () => {
        writeStateFile({ ...BEHIND_AN_OLD_PROBE, ...probeMethod })

        const { state } = await rig.store.openAgyState(NOW)

        assert.equal(state.lastPinCheckMs, 0)
        assert.equal(state.tentativeRetryAtMs, 0)
        assert.equal(state.phase, 'healthy')
        assert.equal(state.emptyRounds, 0)
        assert.equal(state.repairSkipUntilMs, 0)
        assert.equal(state.pinUnknownStreak, 0)
        assert.equal(state.attempts.size, 0)
        assert.equal(state.proofs.size, 0)
      })

      it(`keeps what does not depend on the probe when the file comes from ${name}`, async () => {
        writeStateFile({ ...BEHIND_AN_OLD_PROBE, ...probeMethod })

        const { state } = await rig.store.openAgyState(NOW)

        assert.deepEqual(state.pin, { name: 'node-a', sinceMs: NOW - HOUR_MS })
        assert.equal(state.lastUpgradeScanMs, NOW - 2 * MINUTE_MS)
        assert.deepEqual([...state.rejections], [['node-c', NOW - MINUTE_MS]])
        assert.deepEqual([...state.stalls], [['node-d', NOW - MINUTE_MS]])
        assert.deepEqual(state.evidenceRepairs, [NOW - MINUTE_MS])
      })
    }

    it('keeps everything when the file was written by the current probe', async () => {
      writeStateFile({ ...BEHIND_AN_OLD_PROBE, probeMethod: AGY_PROBE_METHOD })

      const { state } = await rig.store.openAgyState(NOW)

      assert.equal(state.lastPinCheckMs, NOW - MINUTE_MS)
      assert.equal(state.tentativeRetryAtMs, NOW + MINUTE_MS)
      assert.equal(state.phase, 'exhausted')
      assert.equal(state.emptyRounds, 4)
      assert.equal(state.repairSkipUntilMs, NOW + 90 * MINUTE_MS)
      assert.equal(state.pinUnknownStreak, 2)
      assert.deepEqual([...state.attempts], [['node-b', NOW - MINUTE_MS]])
      assert.deepEqual([...state.proofs], [['node-e', NOW - MINUTE_MS]])
    })

    it('writes the reset back on the first commit, so the next read does not reset it again', async () => {
      writeStateFile({ ...BEHIND_AN_OLD_PROBE, probeMethod: 'old' })

      const first = await rig.store.openAgyState(NOW)
      await first.commit()
      const second = await rig.store.openAgyState(NOW)
      second.state.lastPinCheckMs = NOW
      await second.commit()
      const third = await rig.store.openAgyState(NOW)

      assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).probeMethod, AGY_PROBE_METHOD)
      assert.equal(third.state.lastPinCheckMs, NOW, 'a recorded check must not be forgotten again')
      assert.equal(third.state.emptyRounds, 0)
    })

    it('does not write a file only to stamp the method when there was none', async () => {
      const handle = await rig.store.openAgyState(NOW)
      await handle.commit()

      assert.equal(existsSync(stateFile()), false)
    })
  })
})
