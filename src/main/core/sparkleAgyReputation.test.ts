import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import { agyProxyName, type AgyProxyRecord } from './sparkleAgyProviderCore'
import {
  HOUR_MS,
  REJECTION_NOW as NOW,
  cacheOf,
  names,
  rejectedAt,
  rejectionsOf,
  verifiedAt,
  vmess
} from './sparkleAgyProviderFixtures'
import {
  AGY_REJECTION_MEMORY_MS,
  AGY_STALL_MEMORY_MS,
  activeStalls,
  agyAvoidedAt,
  mergeRejections,
  partitionByReputation,
  recordAgyStall,
  recordAgyVerdict
} from './sparkleAgyReputation'

/** 被拒记忆的写入口：真实请求判定出口「不可用」。 */
function reject(rejections: Map<string, number>, proxy: AgyProxyRecord, nowMs: number): void {
  recordAgyVerdict({ rejections, proofs: new Map() }, proxy, 'unusable', nowMs)
}

/** 机场刷新订阅后同一条线路换了入口域名：名字不变，指纹变了。 */
const rotated = (proxy: AgyProxyRecord): AgyProxyRecord => ({
  ...proxy,
  server: `rotated.${String(proxy.server)}`
})

describe('agyAvoidedAt', () => {
  const node = vmess('台湾-A')
  const name = agyProxyName(node)

  it('has nothing to avoid for a node with no rejection and no cached rejection', () => {
    assert.equal(agyAvoidedAt(node, undefined, undefined, NOW), undefined)
    assert.equal(
      agyAvoidedAt(node, cacheOf([[node, verifiedAt(HOUR_MS)]]), new Map(), NOW),
      undefined
    )
  })

  it('remembers a rejection for 24 hours, exclusive of the 24th', () => {
    const rejectedAgo = (ageMs: number): Map<string, number> => new Map([[name, NOW - ageMs]])

    assert.equal(
      agyAvoidedAt(node, undefined, rejectedAgo(AGY_REJECTION_MEMORY_MS - 1), NOW),
      NOW - AGY_REJECTION_MEMORY_MS + 1
    )
    assert.equal(
      agyAvoidedAt(node, undefined, rejectedAgo(AGY_REJECTION_MEMORY_MS), NOW),
      undefined
    )
  })

  it('lets a passing probe leave the rejection standing', () => {
    const rejections = new Map([[name, NOW - 2 * HOUR_MS]])
    const cache = cacheOf([[node, verifiedAt(60_000)]])

    assert.equal(agyAvoidedAt(node, cache, rejections, NOW), NOW - 2 * HOUR_MS)
  })

  it('takes a cached rejection as an avoidance too', () => {
    const cache = cacheOf([[node, rejectedAt(10 * 60_000)]])

    assert.equal(agyAvoidedAt(node, cache, undefined, NOW), NOW - 10 * 60_000)
  })

  it('uses the more recent of the remembered rejection and the cached one', () => {
    const cache = cacheOf([[node, rejectedAt(10 * 60_000)]])

    assert.equal(
      agyAvoidedAt(node, cache, new Map([[name, NOW - HOUR_MS]]), NOW),
      NOW - 10 * 60_000
    )
    assert.equal(agyAvoidedAt(node, cache, new Map([[name, NOW - 60_000]]), NOW), NOW - 60_000)
  })

  it('keeps remembering a rejected line after the airport rotates its entry host', () => {
    const rejections = new Map([[name, NOW - HOUR_MS]])

    assert.notEqual(computeProxyNodeFingerprint(rotated(node)), computeProxyNodeFingerprint(node))
    assert.equal(agyAvoidedAt(rotated(node), undefined, rejections, NOW), NOW - HOUR_MS)
  })

  it('does not carry a cached verdict over to the rotated entry: that one is per fingerprint', () => {
    const cache = cacheOf([[node, rejectedAt(10 * 60_000)]])

    assert.equal(agyAvoidedAt(rotated(node), cache, undefined, NOW), undefined)
  })

  it('treats a rejection on a different node name as unrelated', () => {
    assert.equal(agyAvoidedAt(node, undefined, new Map([['台湾-B', NOW]]), NOW), undefined)
  })
})

describe('recordAgyVerdict: an unusable verdict feeds the rejection memory', () => {
  const node = vmess('台湾-A')

  it('records the time of the latest judgement', () => {
    const rejections = new Map<string, number>()

    reject(rejections, node, NOW - HOUR_MS)
    reject(rejections, node, NOW)

    assert.deepEqual([...rejections], [['台湾-A', NOW]])
  })

  it('writes the key the readers look up, wherever the node record comes from', () => {
    const rejections = new Map<string, number>()

    reject(rejections, node, NOW)

    assert.equal(agyAvoidedAt(node, undefined, rejections, NOW), NOW)
    assert.equal(agyAvoidedAt(rotated(node), undefined, rejections, NOW), NOW)
  })

  it('files the rotated entry of the same line under the same record', () => {
    const rejections = new Map<string, number>()

    reject(rejections, node, NOW - HOUR_MS)
    reject(rejections, rotated(node), NOW)

    assert.deepEqual([...rejections], [['台湾-A', NOW]])
  })

  it('trims the name the same way the readers do', () => {
    const rejections = new Map<string, number>()

    reject(rejections, { ...node, name: ' 台湾-A ' }, NOW)

    assert.deepEqual([...rejections], [['台湾-A', NOW]])
    assert.equal(agyAvoidedAt(node, undefined, rejections, NOW), NOW)
  })

  it('has nothing to remember for a node without a name', () => {
    const rejections = new Map<string, number>()

    reject(rejections, { ...node, name: '' }, NOW)
    reject(rejections, { ...node, name: '   ' }, NOW)
    reject(rejections, { type: 'vmess', server: 's', port: 1 }, NOW)

    assert.equal(rejections.size, 0)
  })
})

describe('recordAgyStall', () => {
  const node = vmess('台湾-A')

  it('records the time of the latest judgement', () => {
    const stalls = new Map<string, number>()

    recordAgyStall(stalls, node, NOW - HOUR_MS)
    recordAgyStall(stalls, node, NOW)

    assert.deepEqual([...stalls], [['台湾-A', NOW]])
  })

  it('files the node under the same name the rejection memory uses, so the two merge by name', () => {
    const rejections = new Map<string, number>()
    const stalls = new Map<string, number>()

    reject(rejections, node, NOW - HOUR_MS)
    recordAgyStall(stalls, rotated({ ...node, name: ' 台湾-A ' }), NOW)

    assert.deepEqual(Object.fromEntries(mergeRejections(rejections, stalls)), { '台湾-A': NOW })
  })

  it('has nothing to remember for a node without a name', () => {
    const stalls = new Map<string, number>()

    recordAgyStall(stalls, { ...node, name: '   ' }, NOW)
    recordAgyStall(stalls, { type: 'vmess', server: 's', port: 1 }, NOW)

    assert.equal(stalls.size, 0)
  })
})

describe('activeStalls', () => {
  it('keeps a stall for two hours, exclusive of the last millisecond', () => {
    const stalls = new Map([
      ['台湾-A', NOW - AGY_STALL_MEMORY_MS + 1],
      ['台湾-B', NOW - AGY_STALL_MEMORY_MS],
      ['台湾-C', NOW]
    ])

    assert.deepEqual(Object.fromEntries(activeStalls(stalls, NOW)), {
      '台湾-A': NOW - AGY_STALL_MEMORY_MS + 1,
      '台湾-C': NOW
    })
  })

  it('does not touch the memory it reads, which the state still persists until it ages out', () => {
    const stalls = new Map([['台湾-B', NOW - AGY_STALL_MEMORY_MS]])

    activeStalls(stalls, NOW)

    assert.deepEqual([...stalls], [['台湾-B', NOW - AGY_STALL_MEMORY_MS]])
  })

  it('puts a stalled node among the avoided ones until the memory expires, then lets it back', () => {
    const [a, b] = ['台湾-A', '台湾-B'].map(vmess)
    const stalls = new Map([['台湾-A', NOW - AGY_STALL_MEMORY_MS + 1]])
    const view = (nowMs: number): ReadonlyMap<string, number> =>
      mergeRejections(new Map(), activeStalls(stalls, nowMs))

    assert.deepEqual(names(partitionByReputation([a, b], undefined, view(NOW), NOW).avoided), [
      '台湾-A'
    ])
    assert.deepEqual(
      names(partitionByReputation([a, b], undefined, view(NOW + 1), NOW + 1).clean),
      ['台湾-A', '台湾-B']
    )
  })
})

describe('mergeRejections', () => {
  it('keeps the more recent judgement of a node that both sources know', () => {
    const merged = mergeRejections(
      new Map([
        ['台湾-A', NOW - 5 * HOUR_MS],
        ['台湾-B', NOW - HOUR_MS]
      ]),
      new Map([
        ['台湾-A', NOW - HOUR_MS],
        ['台湾-B', NOW - 5 * HOUR_MS]
      ])
    )

    assert.deepEqual(Object.fromEntries(merged), {
      '台湾-A': NOW - HOUR_MS,
      '台湾-B': NOW - HOUR_MS
    })
  })

  it('unions nodes only one source knows', () => {
    const merged = mergeRejections(new Map([['台湾-A', NOW]]), new Map([['日本-A', NOW - HOUR_MS]]))

    assert.deepEqual(Object.fromEntries(merged), { '台湾-A': NOW, '日本-A': NOW - HOUR_MS })
  })

  it('leaves both inputs untouched', () => {
    const rejections = new Map([['台湾-A', NOW - 3 * HOUR_MS]])
    const evidence = new Map([['台湾-A', NOW]])

    mergeRejections(rejections, evidence)

    assert.deepEqual([...rejections], [['台湾-A', NOW - 3 * HOUR_MS]])
    assert.deepEqual([...evidence], [['台湾-A', NOW]])
  })

  it('lets external evidence outlast an expired rejection and expires with its own source', () => {
    const [a, b] = ['台湾-A', '台湾-B'].map(vmess)
    const merged = mergeRejections(
      new Map([['台湾-A', NOW - AGY_REJECTION_MEMORY_MS]]),
      new Map([['台湾-A', NOW - HOUR_MS]])
    )

    assert.deepEqual(names(partitionByReputation([a, b], undefined, merged, NOW).avoided), [
      '台湾-A'
    ])
    assert.deepEqual(names(partitionByReputation([a, b], undefined, new Map(), NOW).clean), [
      '台湾-A',
      '台湾-B'
    ])
  })
})

describe('partitionByReputation', () => {
  it('keeps clean nodes in order and puts the longest-ago judged node first among the avoided', () => {
    const [a, b, c, d, e] = ['台湾-A', '台湾-B', '日本-A', '日本-B', '美国-A'].map(vmess)
    const rejections = rejectionsOf([
      [b, NOW - HOUR_MS],
      [d, NOW - 3 * HOUR_MS],
      [e, NOW - 2 * HOUR_MS]
    ])

    const { clean, avoided } = partitionByReputation([a, b, c, d, e], undefined, rejections, NOW)

    assert.deepEqual(names(clean), ['台湾-A', '日本-A'])
    assert.deepEqual(names(avoided), ['日本-B', '美国-A', '台湾-B'])
  })

  it('keeps the incoming order for nodes judged at the same moment', () => {
    const [a, b, c] = ['台湾-A', '台湾-B', '台湾-C'].map(vmess)
    const rejections = rejectionsOf([
      [c, NOW - HOUR_MS],
      [a, NOW - HOUR_MS],
      [b, NOW - HOUR_MS]
    ])

    assert.deepEqual(names(partitionByReputation([a, b, c], undefined, rejections, NOW).avoided), [
      '台湾-A',
      '台湾-B',
      '台湾-C'
    ])
  })

  it('treats an expired rejection as clean', () => {
    const a = vmess('台湾-A')
    const rejections = rejectionsOf([[a, NOW - AGY_REJECTION_MEMORY_MS]])

    assert.deepEqual(names(partitionByReputation([a], undefined, rejections, NOW).clean), [
      '台湾-A'
    ])
  })
})
