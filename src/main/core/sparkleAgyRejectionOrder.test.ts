import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import {
  buildSparkleAgyProviderDocument,
  orderAgyProxies,
  orderAgyRepairProxies
} from './sparkleAgyOrderCore'
import {
  HOUR_MS,
  REGION_PRIORITY,
  REJECTION_NOW as NOW,
  cacheOf,
  names,
  rejectedAt,
  rejectionsOf,
  verifiedAt,
  vmess
} from './sparkleAgyProviderFixtures'
import { AGY_REJECTION_MEMORY_MS } from './sparkleAgyReputation'

describe('orderAgyRepairProxies with rejections', () => {
  const tw = vmess('台湾-A')
  const twSecond = vmess('台湾-B')
  const jp = vmess('日本-A')
  const us = vmess('美国-A')
  const pool = [tw, twSecond, jp, us]

  it('moves a rejected top-region node behind every clean node', () => {
    const rejections = rejectionsOf([[tw, NOW - HOUR_MS]])

    assert.deepEqual(
      names(
        orderAgyRepairProxies(pool, REGION_PRIORITY, undefined, 10, NOW, undefined, rejections)
      ),
      ['台湾-B', '日本-A', '美国-A', '台湾-A']
    )
  })

  it('tries the longest-ago rejected node first once the clean ones are used up', () => {
    const rejections = rejectionsOf([
      [tw, NOW - HOUR_MS],
      [jp, NOW - 5 * HOUR_MS]
    ])

    assert.deepEqual(
      names(
        orderAgyRepairProxies(pool, REGION_PRIORITY, undefined, 10, NOW, undefined, rejections)
      ),
      ['台湾-B', '美国-A', '日本-A', '台湾-A']
    )
  })

  it('does not let a recent attempt lift a rejected node above clean ones', () => {
    const rejections = rejectionsOf([[tw, NOW - HOUR_MS]])
    const attempted = new Map([[computeProxyNodeFingerprint(twSecond), NOW - 60_000]])

    assert.deepEqual(
      names(
        orderAgyRepairProxies(pool, REGION_PRIORITY, undefined, 10, NOW, attempted, rejections)
      ),
      ['日本-A', '美国-A', '台湾-B', '台湾-A']
    )
  })

  it('forgets a rejection after 24 hours', () => {
    const rejections = rejectionsOf([[tw, NOW - AGY_REJECTION_MEMORY_MS]])

    assert.deepEqual(
      names(
        orderAgyRepairProxies(pool, REGION_PRIORITY, undefined, 10, NOW, undefined, rejections)
      ),
      ['台湾-A', '台湾-B', '日本-A', '美国-A']
    )
  })

  it('ranks the avoided nodes of both sources on one timeline', () => {
    const cache = cacheOf([[tw, rejectedAt(10 * 60_000)]])
    const rejections = rejectionsOf([[jp, NOW - HOUR_MS]])

    assert.deepEqual(
      names(orderAgyRepairProxies(pool, REGION_PRIORITY, cache, 10, NOW, undefined, rejections)),
      ['台湾-B', '美国-A', '日本-A', '台湾-A']
    )
  })

  it('keeps rejected nodes inside the probe limit only after the clean ones', () => {
    const rejections = rejectionsOf([[tw, NOW - HOUR_MS]])

    assert.deepEqual(
      names(orderAgyRepairProxies(pool, REGION_PRIORITY, undefined, 2, NOW, undefined, rejections)),
      ['台湾-B', '日本-A']
    )
  })
})

describe('orderAgyProxies with rejections', () => {
  const fastTaiwan = vmess('台湾-快')
  const slowTaiwan = vmess('台湾-慢')
  const japan = vmess('日本-A')

  it('demotes a rejected verified node even when it is the fastest in the top region', () => {
    const cache = cacheOf([
      [fastTaiwan, verifiedAt(60_000, 100)],
      [slowTaiwan, verifiedAt(60_000, 900)],
      [japan, verifiedAt(60_000, 300)]
    ])
    const rejections = rejectionsOf([[fastTaiwan, NOW - HOUR_MS]])

    assert.deepEqual(
      names(
        orderAgyProxies([fastTaiwan, slowTaiwan, japan], REGION_PRIORITY, cache, rejections, NOW)
      ),
      ['台湾-慢', '日本-A', '台湾-快']
    )
  })

  it('keeps a rejected node a member of the provider, only last', () => {
    const cache = cacheOf([[fastTaiwan, verifiedAt(60_000)]])
    const rejections = rejectionsOf([[fastTaiwan, NOW - HOUR_MS]])

    assert.deepEqual(
      names(orderAgyProxies([fastTaiwan], REGION_PRIORITY, cache, rejections, NOW)),
      ['台湾-快']
    )
  })

  it('orders an all-rejected pool by the longest-ago judgement', () => {
    const cache = cacheOf([
      [fastTaiwan, verifiedAt(60_000, 100)],
      [japan, verifiedAt(60_000, 100)]
    ])
    const rejections = rejectionsOf([
      [fastTaiwan, NOW - HOUR_MS],
      [japan, NOW - 6 * HOUR_MS]
    ])

    assert.deepEqual(
      names(orderAgyProxies([fastTaiwan, japan], REGION_PRIORITY, cache, rejections, NOW)),
      ['日本-A', '台湾-快']
    )
  })

  it('leaves the region order alone when every node is confirmed unusable and none is remembered', () => {
    const cache = cacheOf([
      [japan, rejectedAt(20 * 60_000)],
      [fastTaiwan, rejectedAt(5 * 60_000)]
    ])

    assert.deepEqual(
      names(orderAgyProxies([japan, fastTaiwan], REGION_PRIORITY, cache, new Map(), NOW)),
      ['台湾-快', '日本-A']
    )
  })

  it('puts the rejection-aware order into the provider document', () => {
    const cache = cacheOf([
      [fastTaiwan, verifiedAt(60_000, 100)],
      [japan, verifiedAt(60_000, 300)]
    ])
    const rejections = rejectionsOf([[fastTaiwan, Date.now() - HOUR_MS]])

    const document = buildSparkleAgyProviderDocument({
      proxies: [fastTaiwan, japan],
      regionPriority: REGION_PRIORITY,
      probeCache: cache,
      rejections,
      proofs: new Map()
    })

    assert.deepEqual(names(document.proxies), ['日本-A', '台湾-快'])
  })
})
