import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import { buildSparkleAgyProviderDocument } from './sparkleAgyOrderCore'
import type { AgyNodeProbeRecord } from './sparkleAgyProviderCore'
import {
  HOUR_MS,
  NODES,
  REGION_PRIORITY,
  cacheOf,
  names,
  proofsOf,
  record,
  rejectionsOf,
  verifiedAt,
  vmess
} from './sparkleAgyProviderFixtures'

describe('buildSparkleAgyProviderDocument', () => {
  it('wraps the ordered node list in a provider document', () => {
    const document = buildSparkleAgyProviderDocument({
      proxies: NODES,
      regionPriority: REGION_PRIORITY,
      proofs: new Map()
    })
    assert.equal(document.proxies.length, 5)
  })

  it('reaches the retained exits', () => {
    const verified = new Map<string, AgyNodeProbeRecord>([
      [computeProxyNodeFingerprint(NODES[1]!), record(true, 640)],
      [computeProxyNodeFingerprint(NODES[2]!), record(true, 480)]
    ])
    const document = buildSparkleAgyProviderDocument({
      proxies: NODES,
      regionPriority: REGION_PRIORITY,
      probeCache: verified,
      proofs: new Map(),
      retain: ['🇯🇵 日本 02']
    })

    assert.deepEqual(names(document.proxies), [
      '美国LA-优化3-GPT',
      '美国LA-优化2-GPT',
      '🇯🇵 日本 02'
    ])
  })

  it('puts the rejection-aware order into the provider document', () => {
    const fastTaiwan = vmess('台湾-快')
    const japan = vmess('日本-A')
    const document = buildSparkleAgyProviderDocument({
      proxies: [fastTaiwan, japan],
      regionPriority: REGION_PRIORITY,
      probeCache: cacheOf([
        [fastTaiwan, verifiedAt(60_000, 100)],
        [japan, verifiedAt(60_000, 300)]
      ]),
      rejections: rejectionsOf([[fastTaiwan, Date.now() - HOUR_MS]]),
      proofs: new Map()
    })

    assert.deepEqual(names(document.proxies), ['日本-A', '台湾-快'])
  })

  it('builds membership from the ledger and the rejection memory together, measured at the current time', () => {
    const tw = vmess('台湾-A')
    const jp = vmess('日本-A')
    const us = vmess('美国-A')
    const document = buildSparkleAgyProviderDocument({
      proxies: [tw, jp, us],
      regionPriority: REGION_PRIORITY,
      rejections: rejectionsOf([[tw, Date.now() - 60_000]]),
      proofs: proofsOf([
        [tw, Date.now() - HOUR_MS],
        [jp, Date.now() - 2 * HOUR_MS]
      ])
    })

    assert.deepEqual(names(document.proxies), ['日本-A', '台湾-A'])
  })
})
