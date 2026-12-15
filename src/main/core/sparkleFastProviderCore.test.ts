import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildSparkleFastProviderDocument,
  listFlatAutoSelectProxyNames,
  orderProxiesByLatency
} from './sparkleFastProviderCore'

const NODES = [
  { name: '🇹🇼 台湾 01', type: 'anytls' },
  { name: '🇹🇼 台湾 02', type: 'hysteria2' },
  { name: '🇹🇼 台湾 03', type: 'trojan' },
  { name: '🇯🇵 日本 01', type: 'anytls' },
  { name: '🇯🇵 日本 02', type: 'hysteria2' },
  { name: '🇯🇵 日本 03', type: 'trojan' },
  { name: 'KR-VPS-Reality', type: 'vless' }
]

describe('sparkleFastProviderCore', () => {
  it('keeps subscription order when no node has delay data', () => {
    const ordered = orderProxiesByLatency([...NODES])
    assert.deepEqual(
      ordered.map((proxy) => proxy.name),
      NODES.map((node) => node.name)
    )
  })

  it('keeps every protocol, anytls included, in subscription order', () => {
    const { proxies } = buildSparkleFastProviderDocument({
      proxies: [...NODES]
    })
    const names = proxies.map((proxy) => proxy.name)
    assert.equal(names.includes('🇯🇵 日本 01'), true)
    assert.equal(names.includes('🇯🇵 日本 02'), true)
    assert.equal(names.includes('🇹🇼 台湾 01'), true)
    assert.equal(names.includes('🇹🇼 台湾 02'), true)
    assert.deepEqual(listFlatAutoSelectProxyNames([...NODES]), names)
  })

  it('keeps anytls nodes regardless of type spelling', () => {
    const { proxies } = buildSparkleFastProviderDocument({
      proxies: [
        { name: 'A', type: 'AnyTLS' },
        { name: 'B', type: ' anytls ' },
        { name: 'C', type: 'hysteria2' }
      ]
    })
    assert.deepEqual(
      proxies.map((proxy) => proxy.name),
      ['A', 'B', 'C']
    )
  })

  it('excludes Hong Kong nodes', () => {
    const { proxies } = buildSparkleFastProviderDocument({
      proxies: [
        { name: '🇭🇰 香港 01', type: 'trojan' },
        { name: '🇯🇵 日本 01', type: 'trojan' }
      ]
    })
    assert.deepEqual(
      proxies.map((proxy) => proxy.name),
      ['🇯🇵 日本 01']
    )
  })

  it('keeps a lone anytls node instead of yielding an empty member list', () => {
    const { proxies } = buildSparkleFastProviderDocument({
      proxies: [{ name: 'A', type: 'anytls' }]
    })
    assert.deepEqual(
      proxies.map((proxy) => proxy.name),
      ['A']
    )
  })

  it('sorts sampled nodes by latency globally, keeping unsampled nodes last in subscription order', () => {
    const delays = new Map([
      ['🇯🇵 日本 03', 90],
      ['🇯🇵 日本 02', 40],
      ['🇹🇼 台湾 03', 30]
    ])
    const ordered = orderProxiesByLatency([...NODES], {
      delayMs: delays
    })
    assert.deepEqual(
      ordered.map((proxy) => proxy.name),
      [
        '🇹🇼 台湾 03',
        '🇯🇵 日本 02',
        '🇯🇵 日本 03',
        '🇹🇼 台湾 01',
        '🇹🇼 台湾 02',
        '🇯🇵 日本 01',
        'KR-VPS-Reality'
      ]
    )
  })

  it('keeps source order between nodes whose delays are equal', () => {
    const delays = new Map([
      ['🇹🇼 台湾 01', 50],
      ['🇹🇼 台湾 02', 50],
      ['🇹🇼 台湾 03', 20]
    ])
    const ordered = orderProxiesByLatency([...NODES], { delayMs: delays })
    assert.deepEqual(
      ordered.slice(0, 3).map((proxy) => proxy.name),
      ['🇹🇼 台湾 03', '🇹🇼 台湾 01', '🇹🇼 台湾 02']
    )
  })

  it('keeps subscription order when the delay map is empty', () => {
    const ordered = orderProxiesByLatency([...NODES], { delayMs: new Map() })
    assert.deepEqual(
      ordered.slice(0, 2).map((proxy) => proxy.name),
      ['🇹🇼 台湾 01', '🇹🇼 台湾 02']
    )
  })

  it('excludes nodes confirmed as Gemini region-blocked while falling back if all are blocked', () => {
    const blocked = new Set(['🇯🇵 日本 02', '🇹🇼 台湾 02'])
    const { proxies } = buildSparkleFastProviderDocument({
      proxies: [...NODES],
      blockedNodeNames: blocked
    })
    assert.deepEqual(
      proxies.map((proxy) => proxy.name),
      ['🇹🇼 台湾 01', '🇹🇼 台湾 03', '🇯🇵 日本 01', '🇯🇵 日本 03', 'KR-VPS-Reality']
    )

    const allBlocked = new Set([
      '🇯🇵 日本 01',
      '🇯🇵 日本 02',
      '🇯🇵 日本 03',
      '🇹🇼 台湾 01',
      '🇹🇼 台湾 02',
      '🇹🇼 台湾 03',
      'KR-VPS-Reality'
    ])
    const fallback = orderProxiesByLatency([...NODES], {
      blockedNodeNames: allBlocked
    })
    assert.equal(fallback.length, 7)
  })

  describe('sunk nodes', () => {
    const names = (proxies: Array<{ name?: unknown }>): string[] =>
      proxies.map((proxy) => String(proxy.name))

    it('moves them to the very end, keeping the order of everything else and of the sunk ones', () => {
      const ordered = orderProxiesByLatency([...NODES], {
        sunkNodeNames: new Set(['🇯🇵 日本 01', '🇹🇼 台湾 02'])
      })

      assert.deepEqual(names(ordered), [
        '🇹🇼 台湾 01',
        '🇹🇼 台湾 03',
        '🇯🇵 日本 02',
        '🇯🇵 日本 03',
        'KR-VPS-Reality',
        '🇹🇼 台湾 02',
        '🇯🇵 日本 01'
      ])
    })

    it('sinks after latency ordering, even below the nodes that have no delay sample', () => {
      const ordered = orderProxiesByLatency([...NODES], {
        delayMs: new Map([
          ['🇯🇵 日本 03', 90],
          ['🇯🇵 日本 02', 40],
          ['🇹🇼 台湾 03', 30]
        ]),
        sunkNodeNames: new Set(['🇹🇼 台湾 03'])
      })

      assert.deepEqual(names(ordered), [
        '🇯🇵 日本 02',
        '🇯🇵 日本 03',
        '🇹🇼 台湾 01',
        '🇹🇼 台湾 02',
        '🇯🇵 日本 01',
        'KR-VPS-Reality',
        '🇹🇼 台湾 03'
      ])
    })

    it('keeps every node, in the usual order, when all of them are sunk', () => {
      const usual = names(orderProxiesByLatency([...NODES]))

      const ordered = orderProxiesByLatency([...NODES], {
        sunkNodeNames: new Set(usual)
      })

      assert.deepEqual(names(ordered), usual)
    })

    it('does not resurrect a blocked node, and sinks the others as usual', () => {
      const ordered = orderProxiesByLatency([...NODES], {
        blockedNodeNames: new Set(['🇯🇵 日本 02']),
        sunkNodeNames: new Set(['🇯🇵 日本 02', '🇹🇼 台湾 01'])
      })

      assert.deepEqual(names(ordered), [
        '🇹🇼 台湾 02',
        '🇹🇼 台湾 03',
        '🇯🇵 日本 01',
        '🇯🇵 日本 03',
        'KR-VPS-Reality',
        '🇹🇼 台湾 01'
      ])
    })

    it('ignores sunk names that are not in the subscription', () => {
      const usual = orderProxiesByLatency([...NODES])

      const ordered = orderProxiesByLatency([...NODES], {
        sunkNodeNames: new Set(['no-such-node'])
      })

      assert.deepEqual(names(ordered), names(usual))
    })

    it('is honoured when building the provider document', () => {
      const { proxies } = buildSparkleFastProviderDocument({
        proxies: [...NODES],
        sunkNodeNames: new Set(['🇯🇵 日本 01'])
      })

      assert.equal(names(proxies)[0], '🇹🇼 台湾 01')
      assert.equal(names(proxies).at(-1), '🇯🇵 日本 01')
    })
  })
})
