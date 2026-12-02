import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint, proxyNodeName } from './proxyNodeFingerprintCore'
import { AGY_PROBE_METHOD } from './sparkleAgyProbeMethod'
import { AGY_REJECTION_MEMORY_MS } from './sparkleAgyReputation'
import { useAgyStateRig } from './sparkleAgyStateRig'

const NOW = 1_700_000_000_000
const HOUR_MS = 60 * 60 * 1000
const EARLIER = NOW - 5 * HOUR_MS
const LATER = NOW - HOUR_MS

/** 订阅里的真实线路：机场刷新订阅时「优化」线路的入口域名会轮换，名字不变。 */
const japan = { name: '日本-优化2', type: 'VMess', server: 'yu18y.xiaoyan.io', port: 443 }
const japanRotated = { ...japan, server: 'oxaouf.v2.cdn-source.com' }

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

  describe('read from the field the previous release wrote: keyed by node fingerprint', () => {
    it('restores the node name from the fingerprint', async () => {
      writeState({ flags: { [computeProxyNodeFingerprint(japan)]: LATER } })

      assert.deepEqual(await rejectionsRead(), [['日本-优化2', LATER]])
    })

    it('restores every shape of node the subscription can carry', async () => {
      const nodes = [
        { name: '🇯🇵 日本 01', type: 'vless', server: 'jp.example', port: 443 },
        { name: 'HK | 01', type: 'ss', server: 'hk.example', port: 8388 },
        { name: 'a|b|c|d|e', type: 'anytls', server: 'x.example', port: 27005 },
        { name: ' padded ', type: 'trojan', server: '2001:db8::1', port: 443 },
        { name: 'ranged', type: 'hysteria2', server: 'r.example', ports: '20000-30000' },
        { name: 'portless', type: 'vmess', server: 'p.example' }
      ]
      writeState({
        flags: Object.fromEntries(nodes.map((node) => [computeProxyNodeFingerprint(node), LATER]))
      })

      assert.deepEqual(
        (await rejectionsRead()).map(([name]) => name).sort(),
        nodes.map(proxyNodeName).sort()
      )
    })

    it('files the entries of one line under one name, at the latest judgement', async () => {
      const [oldEntry, newEntry] = [japan, japanRotated].map(computeProxyNodeFingerprint)

      writeState({ flags: { [oldEntry]: EARLIER, [newEntry]: LATER } })
      assert.deepEqual(await rejectionsRead(), [['日本-优化2', LATER]])

      writeState({ flags: { [newEntry]: LATER, [oldEntry]: EARLIER } })
      assert.deepEqual(await rejectionsRead(), [['日本-优化2', LATER]])
    })

    it('takes the more recent time when both fields know the node', async () => {
      const fingerprint = computeProxyNodeFingerprint(japan)

      writeState({ rejections: { '日本-优化2': EARLIER }, flags: { [fingerprint]: LATER } })
      assert.deepEqual(await rejectionsRead(), [['日本-优化2', LATER]])

      writeState({ rejections: { '日本-优化2': LATER }, flags: { [fingerprint]: EARLIER } })
      assert.deepEqual(await rejectionsRead(), [['日本-优化2', LATER]])
    })

    it('has no node to name for a key that is not a fingerprint', async () => {
      writeState({
        flags: { node: LATER, 'a|b': LATER, 'a|b|c': LATER, '|vmess|s|1': LATER, '': LATER }
      })

      assert.deepEqual(await rejectionsRead(), [])
    })

    it('applies the same 24 hours and drops what is not a time', async () => {
      writeState({
        flags: {
          'fresh|vmess|s|1': NOW - AGY_REJECTION_MEMORY_MS + 1,
          'stale|vmess|s|1': NOW - AGY_REJECTION_MEMORY_MS,
          'text|vmess|s|1': 'yesterday',
          'none|vmess|s|1': null
        }
      })

      assert.deepEqual(await rejectionsRead(), [['fresh', NOW - AGY_REJECTION_MEMORY_MS + 1]])
    })

    it('counts a time from the future as now', async () => {
      writeState({ flags: { 'skewed|vmess|s|1': NOW + 5 * AGY_REJECTION_MEMORY_MS } })

      assert.deepEqual(await rejectionsRead(), [['skewed', NOW]])
    })

    it('ignores the field when it is not a map', async () => {
      writeState({ flags: ['not', 'a', 'map'] })

      assert.deepEqual(await rejectionsRead(), [])
    })

    it('is rewritten by the first commit into the current field, and then left alone', async () => {
      writeState({ flags: { [computeProxyNodeFingerprint(japan)]: LATER } })

      const handle = await rig.store.openAgyState(NOW)
      await handle.commit()

      const written = readStateFile()
      assert.deepEqual(written.rejections, { '日本-优化2': LATER })
      assert.equal('flags' in written, false)
      assert.deepEqual(await rejectionsRead(), [['日本-优化2', LATER]])

      rmSync(rig.stateFile())
      await handle.commit()
      assert.equal(existsSync(rig.stateFile()), false, 'nothing is left to rewrite')
    })
  })
})
