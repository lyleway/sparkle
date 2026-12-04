import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AGY_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import {
  AGY_NODE_PROVIDER_ID,
  buildAgyGroupConfig,
  buildAgyProbeSnapshot,
  collectEligibleAgyProxies,
  isEligibleAgyNode,
  type AgyNodeProbeRecord
} from './sparkleAgyProviderCore'
import { NODES, names, record } from './sparkleAgyProviderFixtures'

describe('isEligibleAgyNode', () => {
  it('accepts named nodes of any protocol and rejects nameless and Hong Kong nodes', () => {
    assert.equal(isEligibleAgyNode(NODES[0]!), true)
    assert.equal(isEligibleAgyNode({ type: 'vmess', server: 'a.example', port: 1 }), false)
    assert.equal(isEligibleAgyNode({ name: '  ', type: 'vmess' }), false)
    assert.equal(isEligibleAgyNode(NODES[5]!), true)
    assert.equal(isEligibleAgyNode(NODES[4]!), false)
  })
})

describe('collectEligibleAgyProxies', () => {
  it('drops Hong Kong nodes and duplicate names, keeping every protocol', () => {
    const result = collectEligibleAgyProxies([
      ...NODES,
      { name: '美国LA-优化2-GPT', type: 'vmess', server: 'duplicate.example', port: 1 },
      { name: '  ', type: 'vmess', server: 'blank.example', port: 2 }
    ])
    assert.deepEqual(names(result), [
      '新加坡-优化2-GPT',
      '美国LA-优化2-GPT',
      '美国LA-优化3-GPT',
      '🇯🇵 日本 02',
      '🇹🇼 台湾 01'
    ])
  })
})

describe('buildAgyProbeSnapshot', () => {
  it('exposes only usable nodes with rtt and checkedAt for the proxy page', () => {
    const cache = new Map<string, AgyNodeProbeRecord>([
      [computeProxyNodeFingerprint(NODES[0]!), record(true, 3200)],
      [computeProxyNodeFingerprint(NODES[1]!), record(false, 900)],
      [computeProxyNodeFingerprint(NODES[3]!), { usable: true, rttMs: 4100, checkedAt: 2000 }]
    ])

    assert.deepEqual(buildAgyProbeSnapshot(NODES, cache), {
      '新加坡-优化2-GPT': { rttMs: 3200, checkedAt: 1000 },
      '🇯🇵 日本 02': { rttMs: 4100, checkedAt: 2000 }
    })
  })

  it('returns no samples when the cache is empty or missing', () => {
    assert.deepEqual(buildAgyProbeSnapshot(NODES, undefined), {})
    assert.deepEqual(buildAgyProbeSnapshot(NODES, new Map()), {})
  })
})

describe('buildAgyGroupConfig', () => {
  it('uses the sparkle-agy provider as a select group in provider mode', () => {
    assert.deepEqual(buildAgyGroupConfig(['任何节点'], 'profile-1'), {
      name: AGY_DEDICATED_GROUP_NAME,
      type: 'select',
      use: [AGY_NODE_PROVIDER_ID]
    })
  })

  it('falls back to flat leaf names without a provider profile', () => {
    const group = buildAgyGroupConfig(['🇯🇵 日本 02', '🇭🇰 香港 01', '  '], undefined)
    assert.deepEqual(group, {
      name: AGY_DEDICATED_GROUP_NAME,
      type: 'select',
      proxies: ['🇯🇵 日本 02']
    })
  })

  it('returns null when no eligible leaf exists', () => {
    assert.equal(buildAgyGroupConfig(['🇭🇰 香港 01'], undefined), null)
  })

  it('returns null in provider mode when the profile has no leaf at all', () => {
    assert.equal(buildAgyGroupConfig([], 'profile-1'), null)
  })
})
