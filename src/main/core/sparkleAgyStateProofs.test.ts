import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { AGY_PROBE_METHOD } from './sparkleAgyProbeMethod'
import { AGY_PROOF_MEMORY_MS, AGY_STALL_MEMORY_MS } from './sparkleAgyReputation'
import { useAgyStateRig } from './sparkleAgyStateRig'

const NOW = 1_700_000_000_000
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

describe('sparkleAgyState: the proof ledger', () => {
  const rig = useAgyStateRig()
  const { stateFile } = rig

  const writeState = (document: Record<string, unknown>): void =>
    writeFileSync(
      stateFile(),
      JSON.stringify({ probeMethod: AGY_PROBE_METHOD, ...document }),
      'utf8'
    )

  describe('persistence', () => {
    it('forgets a proof once it is older than the proof memory, and counts one from the future as now', async () => {
      writeState({
        proofs: {
          fresh: NOW - 1,
          insideMemory: NOW - AGY_PROOF_MEMORY_MS + 1,
          outsideMemory: NOW - AGY_PROOF_MEMORY_MS,
          skewed: NOW + 5 * HOUR_MS,
          text: 'yesterday',
          missing: null
        }
      })

      const { state } = await rig.store.openAgyState(NOW)

      assert.deepEqual(Object.fromEntries(state.proofs), {
        fresh: NOW - 1,
        insideMemory: NOW - AGY_PROOF_MEMORY_MS + 1,
        skewed: NOW
      })
    })

    it('carries a proof to the next process, and a revocation too', async () => {
      const first = await rig.store.openAgyState(NOW)
      first.state.proofs.set('node-a', NOW - HOUR_MS)
      first.state.proofs.set('node-b', NOW - 2 * HOUR_MS)
      await first.commit()

      const second = await rig.store.openAgyState(NOW + MINUTE_MS)
      assert.deepEqual([...second.state.proofs], [...first.state.proofs])

      second.state.proofs.delete('node-a')
      await second.commit()

      const third = await rig.store.openAgyState(NOW + 2 * MINUTE_MS)
      assert.deepEqual([...third.state.proofs], [['node-b', NOW - 2 * HOUR_MS]])
      assert.deepEqual(JSON.parse(readFileSync(stateFile(), 'utf8')).proofs, {
        'node-b': NOW - 2 * HOUR_MS
      })
    })

    it('commits a refreshed proof, so the next process sees the newer time', async () => {
      writeState({ proofs: { 'node-a': NOW - HOUR_MS } })
      const handle = await rig.store.openAgyState(NOW)

      handle.state.proofs.set('node-a', NOW)
      await handle.commit()

      assert.deepEqual(JSON.parse(readFileSync(stateFile(), 'utf8')).proofs, { 'node-a': NOW })
    })
  })

  describe('loadAgyProviderMemory', () => {
    const STATE = {
      pin: { name: 'node-a', sinceMs: NOW - HOUR_MS, tentative: true },
      proofs: { 'node-b': NOW - 2 * HOUR_MS },
      rejections: { 'node-c': NOW - 3 * HOUR_MS },
      stalls: {
        'node-d': NOW - 20 * MINUTE_MS,
        'node-e': NOW - AGY_STALL_MEMORY_MS
      }
    }

    it('hands the provider the ledger, the exit to retain and the rejections with the live stalls merged in', async () => {
      writeState(STATE)

      const memory = await rig.store.loadAgyProviderMemory(NOW)

      assert.deepEqual(memory.retain, ['node-a'])
      assert.deepEqual(Object.fromEntries(memory.proofs), { 'node-b': NOW - 2 * HOUR_MS })
      assert.deepEqual(Object.fromEntries(memory.rejections), {
        'node-c': NOW - 3 * HOUR_MS,
        'node-d': NOW - 20 * MINUTE_MS
      })
    })

    it('reads without writing anything', async () => {
      writeState(STATE)
      const written = readFileSync(stateFile(), 'utf8')

      await rig.store.loadAgyProviderMemory(NOW)

      assert.equal(readFileSync(stateFile(), 'utf8'), written)
    })

    it('has no proofs to hand over when the file comes from another probe method', async () => {
      writeState({ ...STATE, probeMethod: 'another' })

      const memory = await rig.store.loadAgyProviderMemory(NOW)

      assert.equal(memory.proofs.size, 0)
      assert.deepEqual(Object.fromEntries(memory.rejections), {
        'node-c': NOW - 3 * HOUR_MS,
        'node-d': NOW - 20 * MINUTE_MS
      })
    })

    it('is empty when there is no state file', async () => {
      const memory = await rig.store.loadAgyProviderMemory(NOW)

      assert.deepEqual(memory.retain, [])
      assert.equal(memory.proofs.size, 0)
      assert.equal(memory.rejections.size, 0)
    })
  })
})
