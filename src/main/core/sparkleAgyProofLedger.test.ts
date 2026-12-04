import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import type { AgyProbeVerdict, AgyProxyRecord } from './sparkleAgyProviderCore'
import {
  HOUR_MS,
  REJECTION_NOW as NOW,
  cacheOf,
  rejectedAt,
  verifiedAt,
  vmess
} from './sparkleAgyProviderFixtures'
import {
  AGY_PROOF_MEMORY_MS,
  agyProvenAt,
  recordAgyVerdict,
  type AgyVerdictMemory
} from './sparkleAgyReputation'

/** 机场刷新订阅后同一条线路换了入口域名：名字不变，指纹变了。 */
const rotated = (proxy: AgyProxyRecord): AgyProxyRecord => ({
  ...proxy,
  server: `rotated.${String(proxy.server)}`
})

const emptyMemory = (): AgyVerdictMemory => ({ rejections: new Map(), proofs: new Map() })

const record = (
  memory: AgyVerdictMemory,
  proxy: AgyProxyRecord,
  verdict: AgyProbeVerdict,
  nowMs: number
): void => recordAgyVerdict(memory, proxy, verdict, nowMs)

describe('recordAgyVerdict: the one writer of the proof ledger and the rejection memory', () => {
  const node = vmess('台湾-A')

  it('refreshes the ledger on a usable verdict and leaves the rejection memory alone', () => {
    const memory = emptyMemory()

    record(memory, node, 'usable', NOW - HOUR_MS)
    record(memory, node, 'usable', NOW)

    assert.deepEqual([...memory.proofs], [['台湾-A', NOW]])
    assert.equal(memory.rejections.size, 0)
  })

  it('records the rejection and revokes the proof on an unusable verdict', () => {
    const memory = emptyMemory()
    record(memory, node, 'usable', NOW - HOUR_MS)

    record(memory, node, 'unusable', NOW)

    assert.deepEqual([...memory.rejections], [['台湾-A', NOW]])
    assert.equal(memory.proofs.size, 0)
  })

  it('revokes only the proof of the judged node', () => {
    const memory = emptyMemory()
    record(memory, node, 'usable', NOW - HOUR_MS)
    record(memory, vmess('台湾-B'), 'usable', NOW - HOUR_MS)

    record(memory, node, 'unusable', NOW)

    assert.deepEqual([...memory.proofs], [['台湾-B', NOW - HOUR_MS]])
  })

  it('lets a later usable verdict prove the node again while the rejection keeps standing', () => {
    const memory = emptyMemory()
    record(memory, node, 'unusable', NOW - HOUR_MS)

    record(memory, node, 'usable', NOW)

    assert.deepEqual([...memory.proofs], [['台湾-A', NOW]])
    assert.deepEqual([...memory.rejections], [['台湾-A', NOW - HOUR_MS]])
  })

  it('records nothing on a verdict that says nothing about the exit', () => {
    const memory = emptyMemory()
    record(memory, node, 'usable', NOW - HOUR_MS)

    record(memory, node, 'unknown', NOW)

    assert.deepEqual([...memory.proofs], [['台湾-A', NOW - HOUR_MS]])
    assert.equal(memory.rejections.size, 0)
  })

  it('files the rotated entry and a padded name of the same line under one record', () => {
    const memory = emptyMemory()

    record(memory, node, 'usable', NOW - HOUR_MS)
    record(memory, rotated({ ...node, name: ' 台湾-A ' }), 'usable', NOW)

    assert.deepEqual([...memory.proofs], [['台湾-A', NOW]])
  })

  it('has nothing to remember for a node without a name', () => {
    const memory = emptyMemory()

    record(memory, { ...node, name: '   ' }, 'usable', NOW)
    record(memory, { type: 'vmess', server: 's', port: 1 }, 'unusable', NOW)

    assert.equal(memory.proofs.size, 0)
    assert.equal(memory.rejections.size, 0)
  })
})

describe('agyProvenAt', () => {
  const node = vmess('台湾-A')
  const name = '台湾-A'

  it('has nothing to prove for a node with no ledger entry and no cached verdict', () => {
    assert.equal(agyProvenAt(node, undefined, undefined, NOW), undefined)
    assert.equal(agyProvenAt(node, cacheOf([]), new Map(), NOW), undefined)
  })

  it('remembers a proof for 24 hours, exclusive of the 24th', () => {
    const provenAgo = (ageMs: number): Map<string, number> => new Map([[name, NOW - ageMs]])

    assert.equal(
      agyProvenAt(node, undefined, provenAgo(AGY_PROOF_MEMORY_MS - 1), NOW),
      NOW - AGY_PROOF_MEMORY_MS + 1
    )
    assert.equal(agyProvenAt(node, undefined, provenAgo(AGY_PROOF_MEMORY_MS), NOW), undefined)
  })

  it('takes a cached usable verdict as a proof too', () => {
    const cache = cacheOf([[node, verifiedAt(10 * 60_000)]])

    assert.equal(agyProvenAt(node, cache, undefined, NOW), NOW - 10 * 60_000)
  })

  it('uses the more recent of the ledger entry and the cached verdict', () => {
    const cache = cacheOf([[node, verifiedAt(10 * 60_000)]])

    assert.equal(agyProvenAt(node, cache, new Map([[name, NOW - HOUR_MS]]), NOW), NOW - 10 * 60_000)
    assert.equal(agyProvenAt(node, cache, new Map([[name, NOW - 60_000]]), NOW), NOW - 60_000)
  })

  it('keeps a ledger proof after the airport rotates the entry host, but not a cached verdict', () => {
    const cache = cacheOf([[node, verifiedAt(10 * 60_000)]])

    assert.notEqual(computeProxyNodeFingerprint(rotated(node)), computeProxyNodeFingerprint(node))
    assert.equal(
      agyProvenAt(rotated(node), undefined, new Map([[name, NOW - HOUR_MS]]), NOW),
      NOW - HOUR_MS
    )
    assert.equal(agyProvenAt(rotated(node), cache, undefined, NOW), undefined)
  })

  it('treats a ledger entry of a different node name as unrelated', () => {
    assert.equal(agyProvenAt(node, undefined, new Map([['台湾-B', NOW]]), NOW), undefined)
  })

  it('lets a cached unusable verdict that is not older than the proof overturn it', () => {
    const proofs = new Map([[name, NOW - 3 * HOUR_MS]])

    assert.equal(agyProvenAt(node, cacheOf([[node, rejectedAt(HOUR_MS)]]), proofs, NOW), undefined)
    assert.equal(
      agyProvenAt(node, cacheOf([[node, rejectedAt(3 * HOUR_MS)]]), proofs, NOW),
      undefined
    )
  })

  it('keeps a proof that is newer than a cached unusable verdict', () => {
    const proofs = new Map([[name, NOW - HOUR_MS]])

    assert.equal(
      agyProvenAt(node, cacheOf([[node, rejectedAt(3 * HOUR_MS)]]), proofs, NOW),
      NOW - HOUR_MS
    )
  })

  it('does not let the unusable verdict of a rotated entry overturn the proof of the line', () => {
    const proofs = new Map([[name, NOW - HOUR_MS]])
    const cache = cacheOf([[node, rejectedAt(10 * 60_000)]])

    assert.equal(agyProvenAt(rotated(node), cache, proofs, NOW), NOW - HOUR_MS)
  })
})
