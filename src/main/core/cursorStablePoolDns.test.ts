import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import {
  clearPoolDnsCacheForTest,
  extractPublicIpsFromDnsResponse,
  getCachedResolvedServerIps,
  isIpLiteral,
  isPublicRoutableIp,
  normalizeServerHost,
  resolvePoolServerDomainsWithQuery
} from './cursorStablePoolDnsCore'

describe('cursorStablePoolDnsCore', () => {
  it('recognizes IPv4 and IPv6 literals and normalizes brackets/case', () => {
    assert.equal(normalizeServerHost(' [2001:DB8::1] '), '2001:db8::1')
    assert.equal(isIpLiteral('203.0.113.10'), true)
    assert.equal(isIpLiteral('[2001:db8:1::2]'), true)
    assert.equal(isIpLiteral('edge01.example.com'), false)
    assert.equal(isIpLiteral('999.0.0.1'), false)
  })

  it('accepts public IPs and rejects TUN fake-ip (198.18.0.0/15) and private/reserved ranges', () => {
    assert.equal(isPublicRoutableIp('203.0.113.42'), true)
    assert.equal(isPublicRoutableIp('8.8.8.8'), true)
    assert.equal(isPublicRoutableIp('2606:4700:4700::1111'), true)

    for (const blocked of [
      '198.18.0.1',
      '198.18.12.34',
      '198.19.255.254',
      '127.0.0.1',
      '10.0.0.1',
      '100.64.0.1',
      '169.254.1.1',
      '172.16.0.1',
      '192.168.1.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12::1',
      'ff02::1'
    ]) {
      assert.equal(isPublicRoutableIp(blocked), false, blocked)
    }
  })

  it('extracts sorted unique public A/AAAA records while skipping CNAME and fake-ip answers', () => {
    const ips = extractPublicIpsFromDnsResponse({
      Status: 0,
      Answer: [
        { type: 5, data: 'alias.example.net.' },
        { type: 1, data: '198.18.0.55' },
        { type: 1, data: '203.0.113.20' },
        { type: 1, data: '198.51.100.9' },
        { type: 1, data: '203.0.113.20' },
        { type: 28, data: 'fe80::1' },
        { type: 28, data: '2606:4700:4700::1111' }
      ]
    })
    assert.deepEqual(ips, ['198.51.100.9', '203.0.113.20', '2606:4700:4700::1111'])
    assert.deepEqual(extractPublicIpsFromDnsResponse({ Status: 3, Answer: [] }), [])
    assert.deepEqual(extractPublicIpsFromDnsResponse(null), [])
  })
})

describe('resolvePoolServerDomains', () => {
  beforeEach(() => {
    clearPoolDnsCacheForTest()
  })

  it('resolves hostnames to /24 or /48 domains, skips IP literals, caches hits, and falls back to AAAA', async () => {
    const calls: string[] = []
    let nowMs = 1_700_000_000_000
    const query = async (host: string, type: 'A' | 'AAAA'): Promise<string[]> => {
      calls.push(`${host}:${type}`)
      if (host === 'tw02.example.com' && type === 'A') return ['203.0.113.10']
      if (host === 'jp02.example.com' && type === 'A') return ['203.0.113.99']
      if (host === 'v6.example.com' && type === 'A') return []
      if (host === 'v6.example.com' && type === 'AAAA') return ['2606:4700:1234:abcd::1']
      return []
    }

    const first = await resolvePoolServerDomainsWithQuery(
      ['TW02.example.com', 'jp02.example.com', 'v6.example.com', 'dead.example.com', '1.1.1.1'],
      query,
      nowMs
    )
    assert.deepEqual(first.get('tw02.example.com'), ['203.0.113.0/24'])
    assert.deepEqual(first.get('jp02.example.com'), ['203.0.113.0/24'])
    assert.deepEqual(first.get('v6.example.com'), ['v6:2606:4700:1234'])
    assert.equal(first.has('dead.example.com'), false)
    assert.equal(first.has('1.1.1.1'), false)
    assert.equal(
      calls.some((call) => call.startsWith('1.1.1.1:')),
      false
    )

    // 命中缓存不再发查询
    const callsBefore = calls.length
    nowMs += 60_000
    const second = await resolvePoolServerDomainsWithQuery(
      ['tw02.example.com', 'dead.example.com'],
      query,
      nowMs
    )
    assert.deepEqual(second.get('tw02.example.com'), ['203.0.113.0/24'])
    assert.equal(calls.length, callsBefore)
    assert.deepEqual(getCachedResolvedServerIps('TW02.example.com', nowMs), ['203.0.113.10'])
    assert.deepEqual(getCachedResolvedServerIps('1.1.1.1', nowMs), [])
    assert.deepEqual(getCachedResolvedServerIps('uncached.example.com', nowMs), [])
  })
})
