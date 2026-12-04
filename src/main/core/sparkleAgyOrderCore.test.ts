import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import { orderAgyProxies, orderAgyRepairProxies } from './sparkleAgyOrderCore'
import type { AgyNodeProbeRecord, AgyProxyRecord } from './sparkleAgyProviderCore'
import {
  HOUR_MS,
  NODES,
  REGION_PRIORITY,
  REJECTION_NOW as NOW,
  cacheOf,
  names,
  proofsOf,
  record,
  rejectedAt,
  rejectionsOf,
  verifiedAt,
  vmess
} from './sparkleAgyProviderFixtures'
import { AGY_PROOF_MEMORY_MS } from './sparkleAgyReputation'

describe('orderAgyProxies', () => {
  it('keeps only verified-usable nodes once the probe cache has a verdict', () => {
    const cache = new Map<string, AgyNodeProbeRecord>([
      [computeProxyNodeFingerprint(NODES[0]!), record(false, 120)],
      [computeProxyNodeFingerprint(NODES[1]!), record(true, 640)],
      [computeProxyNodeFingerprint(NODES[2]!), record(true, 480)],
      [computeProxyNodeFingerprint(NODES[3]!), record(false, 90)]
    ])

    assert.deepEqual(names(orderAgyProxies(NODES, REGION_PRIORITY, cache)), [
      '美国LA-优化3-GPT',
      '美国LA-优化2-GPT'
    ])
  })

  it('cold start keeps every non-HK candidate (provider must never be empty)', () => {
    assert.deepEqual(names(orderAgyProxies(NODES, REGION_PRIORITY)), [
      '🇹🇼 台湾 01',
      '🇯🇵 日本 02',
      '新加坡-优化2-GPT',
      '美国LA-优化2-GPT',
      '美国LA-优化3-GPT'
    ])
  })

  it('orders by region priority then by measured rtt inside the region', () => {
    const cache = new Map<string, AgyNodeProbeRecord>([
      [computeProxyNodeFingerprint(NODES[0]!), record(true, 300)],
      [computeProxyNodeFingerprint(NODES[1]!), record(true, 900)],
      [computeProxyNodeFingerprint(NODES[2]!), record(true, 500)],
      [computeProxyNodeFingerprint(NODES[3]!), record(true, 700)]
    ])

    assert.deepEqual(names(orderAgyProxies(NODES, REGION_PRIORITY, cache)), [
      '🇯🇵 日本 02',
      '新加坡-优化2-GPT',
      '美国LA-优化3-GPT',
      '美国LA-优化2-GPT'
    ])
  })

  it('keeps a lone eligible node, cold or verified', () => {
    const lone = vmess('日本-A')

    assert.deepEqual(names(orderAgyProxies([lone], REGION_PRIORITY)), ['日本-A'])
    assert.deepEqual(
      names(orderAgyProxies([lone], REGION_PRIORITY, cacheOf([[lone, record(true, 100)]]))),
      ['日本-A']
    )
  })

  it('returns nothing when no node is eligible', () => {
    assert.deepEqual(orderAgyProxies([NODES[4]!], REGION_PRIORITY), [])
  })

  it('appends nodes of unlisted regions after every listed region, verified or not', () => {
    const jp = vmess('日本-A')
    const de = vmess('德国-A')
    const verified = cacheOf([
      [jp, record(true, 500)],
      [de, record(true, 100)]
    ])

    assert.deepEqual(names(orderAgyProxies([de, jp], REGION_PRIORITY)), ['日本-A', '德国-A'])
    assert.deepEqual(names(orderAgyProxies([de, jp], REGION_PRIORITY, verified)), [
      '日本-A',
      '德国-A'
    ])
  })

  it('keeps subscription order inside a region while every node is confirmed unusable', () => {
    const slow = vmess('日本-A')
    const fast = vmess('日本-B')
    const cache = cacheOf([
      [slow, record(false, 900)],
      [fast, record(false, 100)]
    ])

    assert.deepEqual(names(orderAgyProxies([slow, fast], REGION_PRIORITY, cache)), [
      '日本-A',
      '日本-B'
    ])
  })

  it('narrows the fallback pool to a single node that is not confirmed unusable', () => {
    const rejected = vmess('日本-A')
    const untested = vmess('日本-B')

    assert.deepEqual(
      names(
        orderAgyProxies(
          [rejected, untested],
          REGION_PRIORITY,
          cacheOf([[rejected, record(false, 90)]])
        )
      ),
      ['日本-B']
    )
  })

  it('falls back to the whole pool when every node is confirmed unusable', () => {
    const cache = new Map<string, AgyNodeProbeRecord>(
      NODES.map((node) => [computeProxyNodeFingerprint(node), record(false, 100)])
    )

    const result = names(orderAgyProxies(NODES, REGION_PRIORITY, cache))
    assert.equal(result.length, 5)
    assert.ok(!result.includes('🇭🇰 香港 01'))
    assert.ok(result.includes('🇹🇼 台湾 01'))
  })
})

describe('orderAgyProxies with the proven ledger', () => {
  const tw = vmess('台湾-A')
  const twSecond = vmess('台湾-B')
  const jp = vmess('日本-A')
  const us = vmess('美国-A')
  const order = (
    proxies: readonly AgyProxyRecord[],
    options: {
      cache?: Map<string, AgyNodeProbeRecord>
      proofs?: Map<string, number>
      rejections?: Map<string, number>
      retain?: readonly string[]
    } = {}
  ): string[] =>
    names(
      orderAgyProxies(
        proxies,
        REGION_PRIORITY,
        options.cache,
        options.rejections,
        NOW,
        options.retain,
        options.proofs
      )
    )

  it('keeps a node proven only by the ledger in the provider after its cache record is gone', () => {
    assert.deepEqual(order([tw, jp, us], { proofs: proofsOf([[tw, NOW - HOUR_MS]]) }), ['台湾-A'])
  })

  it('lets sampled evidence outrank ledger-only proof, and ledger-only proof outrank none, across regions', () => {
    const cache = cacheOf([[jp, verifiedAt(60_000, 900)]])
    const proofs = proofsOf([[tw, NOW - HOUR_MS]])

    assert.deepEqual(order([tw, jp, us], { cache, proofs, retain: ['美国-A'] }), [
      '日本-A',
      '台湾-A',
      '美国-A'
    ])
  })

  it('orders ledger-only nodes by region first, then by the most recent proof', () => {
    const proofs = proofsOf([
      [jp, NOW - HOUR_MS],
      [tw, NOW - 5 * HOUR_MS],
      [twSecond, NOW - HOUR_MS]
    ])

    assert.deepEqual(order([jp, tw, twSecond], { proofs }), ['台湾-B', '台湾-A', '日本-A'])
  })

  it('forgets a proof exactly at the memory limit and keeps it one millisecond before', () => {
    assert.deepEqual(order([tw, jp, us], { proofs: proofsOf([[tw, NOW - AGY_PROOF_MEMORY_MS]]) }), [
      '台湾-A',
      '日本-A',
      '美国-A'
    ])
    assert.deepEqual(
      order([tw, jp, us], { proofs: proofsOf([[tw, NOW - AGY_PROOF_MEMORY_MS + 1]]) }),
      ['台湾-A']
    )
  })

  it('treats a cache verdict of unusable that is newer than the proof as overturning it', () => {
    const cache = cacheOf([[tw, rejectedAt(HOUR_MS)]])
    const proofs = proofsOf([
      [tw, NOW - 3 * HOUR_MS],
      [jp, NOW - HOUR_MS]
    ])

    assert.deepEqual(order([tw, jp], { cache, proofs }), ['日本-A'])
  })

  it('keeps a proof that is newer than an older unusable cache verdict', () => {
    const cache = cacheOf([[tw, rejectedAt(3 * HOUR_MS)]])
    const proofs = proofsOf([
      [tw, NOW - HOUR_MS],
      [jp, NOW - HOUR_MS]
    ])

    assert.deepEqual(order([tw, jp], { cache, proofs }), ['台湾-A', '日本-A'])
  })

  it('never empties the provider when every proof is overturned', () => {
    const cache = cacheOf([
      [tw, rejectedAt(HOUR_MS)],
      [jp, rejectedAt(HOUR_MS)]
    ])
    const proofs = proofsOf([
      [tw, NOW - 3 * HOUR_MS],
      [jp, NOW - 3 * HOUR_MS]
    ])

    assert.deepEqual(order([tw, jp], { cache, proofs }), ['台湾-A', '日本-A'])
  })

  it('sinks a proven node behind clean ones while it is remembered as rejected', () => {
    const proofs = proofsOf([
      [tw, NOW - HOUR_MS],
      [jp, NOW - HOUR_MS]
    ])
    const rejections = rejectionsOf([[tw, NOW - 60_000]])

    assert.deepEqual(order([tw, jp], { proofs, rejections }), ['日本-A', '台湾-A'])
  })
})

describe('orderAgyProxies retaining exits the verified pool would drop', () => {
  const verifiedUs = new Map<string, AgyNodeProbeRecord>([
    [computeProxyNodeFingerprint(NODES[1]!), record(true, 640)],
    [computeProxyNodeFingerprint(NODES[2]!), record(true, 480)]
  ])
  const retaining = (retain: readonly string[]): string[] =>
    names(orderAgyProxies(NODES, REGION_PRIORITY, verifiedUs, undefined, Date.now(), retain))

  it('adds an unverified exit back into the pool behind the verified nodes, so a lost selection lands on a verified one', () => {
    assert.deepEqual(retaining(['新加坡-优化2-GPT']), [
      '美国LA-优化3-GPT',
      '美国LA-优化2-GPT',
      '新加坡-优化2-GPT'
    ])
  })

  it('does not duplicate an exit that is already verified', () => {
    assert.deepEqual(retaining(['美国LA-优化2-GPT']), ['美国LA-优化3-GPT', '美国LA-优化2-GPT'])
  })

  it('ignores names the subscription no longer has and nodes that can never be an agy exit', () => {
    assert.deepEqual(retaining(['已下线节点', '🇭🇰 香港 01']), [
      '美国LA-优化3-GPT',
      '美国LA-优化2-GPT'
    ])
  })

  it('keeps the pool as it is when nothing is retained', () => {
    assert.deepEqual(retaining([]), names(orderAgyProxies(NODES, REGION_PRIORITY, verifiedUs)))
  })
})

describe('orderAgyRepairProxies with the proven ledger', () => {
  const rank = (
    proxies: readonly AgyProxyRecord[],
    options: {
      cache?: Map<string, AgyNodeProbeRecord>
      proofs?: Map<string, number>
      rejections?: Map<string, number>
      attempted?: Map<string, number>
    } = {}
  ): string[] =>
    names(
      orderAgyRepairProxies(
        proxies,
        REGION_PRIORITY,
        options.cache,
        10,
        NOW,
        options.attempted,
        options.rejections,
        options.proofs
      )
    )

  it('tries sampled-fresh, then sampled-older, then ledger-only, then untested nodes inside a region', () => {
    const untested = vmess('台湾-无')
    const ledgerOnly = vmess('台湾-账')
    const older = vmess('台湾-旧')
    const fresh = vmess('台湾-新')
    const cache = cacheOf([
      [older, verifiedAt(2 * HOUR_MS)],
      [fresh, verifiedAt(10 * 60_000)]
    ])
    const proofs = proofsOf([[ledgerOnly, NOW - HOUR_MS]])

    assert.deepEqual(rank([untested, ledgerOnly, older, fresh], { cache, proofs }), [
      '台湾-新',
      '台湾-旧',
      '台湾-账',
      '台湾-无'
    ])
  })

  it('still lets the region priority decide before the ledger does', () => {
    const untestedTaiwan = vmess('台湾-A')
    const provenJapan = vmess('日本-A')

    assert.deepEqual(
      rank([provenJapan, untestedTaiwan], { proofs: proofsOf([[provenJapan, NOW - HOUR_MS]]) }),
      ['台湾-A', '日本-A']
    )
  })

  it('does not let a proof lift a node remembered as rejected above clean ones', () => {
    const proven = vmess('台湾-A')
    const untested = vmess('日本-A')

    assert.deepEqual(
      rank([proven, untested], {
        proofs: proofsOf([[proven, NOW - HOUR_MS]]),
        rejections: rejectionsOf([[proven, NOW - 60_000]])
      }),
      ['日本-A', '台湾-A']
    )
  })

  it('moves a recently attempted proven node behind untried ones of its region', () => {
    const proven = vmess('台湾-A')
    const untried = vmess('台湾-B')
    const attempted = new Map([[computeProxyNodeFingerprint(proven), NOW - 60_000]])

    assert.deepEqual(
      rank([proven, untried], { proofs: proofsOf([[proven, NOW - HOUR_MS]]), attempted }),
      ['台湾-B', '台湾-A']
    )
  })
})
