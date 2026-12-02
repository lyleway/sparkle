import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import { AGY_PROBE_METHOD } from './sparkleAgyProbeMethod'
import { AGY_REJECTION_MEMORY_MS } from './sparkleAgyReputation'
import { useAgyStateRig } from './sparkleAgyStateRig'

const NOW = 1_700_000_000_000
const HOUR_MS = 60 * 60 * 1000
const LATER = NOW - HOUR_MS

/** 订阅里的真实线路：机场刷新订阅时「优化」线路的入口域名会轮换，名字不变。 */
const japan = { name: '日本-优化2', type: 'VMess', server: 'yu18y.xiaoyan.io', port: 443 }

describe('sparkleAgyState rejection memory', () => {
  const rig = useAgyStateRig()

  const writeState = (document: Record<string, unknown>): void =>
    writeFileSync(
      rig.stateFile(),
      JSON.stringify({ probeMethod: AGY_PROBE_METHOD, ...document }),
      'utf8'
    )
  const readStateFile = (): Record<string, unknown> =>
    JSON.parse(readFileSync(rig.stateFile(), 'utf8'))
  const rejectionsRead = async (nowMs = NOW): Promise<Array<[string, number]>> => [
    ...(await rig.store.openAgyState(nowMs)).state.rejections
  ]

  describe('stored by node name', () => {
    it('remembers a rejection for 24 hours, exclusive of the 24th', async () => {
      writeState({
        rejections: {
          justRejected: NOW,
          insideMemory: NOW - AGY_REJECTION_MEMORY_MS + 1,
          outsideMemory: NOW - AGY_REJECTION_MEMORY_MS
        }
      })

      assert.deepEqual((await rejectionsRead()).map(([name]) => name).sort(), [
        'insideMemory',
        'justRejected'
      ])
    })

    it('counts a time from the future as now, so the record still expires on schedule', async () => {
      writeState({ rejections: { skewed: NOW + 5 * AGY_REJECTION_MEMORY_MS } })
      const handle = await rig.store.openAgyState(NOW)
      assert.deepEqual([...handle.state.rejections], [['skewed', NOW]])

      handle.state.emptyRounds = 1
      await handle.commit()

      assert.deepEqual(await rejectionsRead(NOW + AGY_REJECTION_MEMORY_MS - 1), [['skewed', NOW]])
      assert.deepEqual(await rejectionsRead(NOW + AGY_REJECTION_MEMORY_MS), [])
    })

    it('keeps a file that already uses this field as it is', async () => {
      writeState({ rejections: { 'node-a': LATER } })
      const before = readFileSync(rig.stateFile(), 'utf8')

      await (await rig.store.openAgyState(NOW)).commit()

      assert.equal(readFileSync(rig.stateFile(), 'utf8'), before)
    })
  })

  describe('a field the format does not define, keyed by node fingerprint', () => {
    const withFingerprintField = (): void =>
      writeState({
        flags: { [computeProxyNodeFingerprint(japan)]: LATER },
        rejections: { 'node-a': LATER }
      })

    it('is not read: the memory comes from the node-name field only', async () => {
      withFingerprintField()

      assert.deepEqual(await rejectionsRead(), [['node-a', LATER]])
    })

    it('is gone from the file after its next write', async () => {
      withFingerprintField()
      const handle = await rig.store.openAgyState(NOW)

      handle.state.emptyRounds = 1
      await handle.commit()

      const written = readStateFile()
      assert.equal('flags' in written, false)
      assert.deepEqual(written.rejections, { 'node-a': LATER })
    })
  })
})
