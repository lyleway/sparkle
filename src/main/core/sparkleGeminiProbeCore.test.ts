import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  evaluateGeminiHtmlEligibility,
  isGeminiCountryCodeEligible,
  lookupGeminiRegionRecord,
  resolveGeminiBlockedNodeNames,
  resolveGeminiBlockedSince,
  type GeminiRegionProbeRecord
} from './sparkleGeminiProbeCore'

describe('sparkleGeminiProbeCore', () => {
  it('accepts supported Gemini country codes and rejects blocked or unknown codes', () => {
    assert.equal(isGeminiCountryCodeEligible('TW'), true)
    assert.equal(isGeminiCountryCodeEligible('JP'), true)
    assert.equal(isGeminiCountryCodeEligible('SG'), true)
    assert.equal(isGeminiCountryCodeEligible('US'), true)
    assert.equal(isGeminiCountryCodeEligible('CA'), true)
    assert.equal(isGeminiCountryCodeEligible('KR'), true)

    assert.equal(isGeminiCountryCodeEligible('ZZ'), false)
    assert.equal(isGeminiCountryCodeEligible('CN'), false)
    assert.equal(isGeminiCountryCodeEligible('HK'), false)
    assert.equal(isGeminiCountryCodeEligible('MO'), false)
    assert.equal(isGeminiCountryCodeEligible('RU'), false)
    assert.equal(isGeminiCountryCodeEligible('BY'), false)
    assert.equal(isGeminiCountryCodeEligible(''), false)
  })

  it('returns settled=false when vXmutd marker has not arrived in the stream yet', () => {
    const partial = '<!doctype html><html><head><script>window.WIZ_global_data={"OewCAd":"1"'
    const res = evaluateGeminiHtmlEligibility(partial)
    assert.deepEqual(res, { settled: false, eligible: false })
  })

  it('evaluates eligible=true when vXmutd reports a supported region like TW or JP', () => {
    const twHtml =
      'window.WIZ_global_data={"TSDtV":"%.@.]","vXmutd":"%.@.\\"TW\\",\\"ZZ\\",\\"aBzGBQ\\\\u003d\\\\u003d\\"]"};'
    assert.deepEqual(evaluateGeminiHtmlEligibility(twHtml), {
      settled: true,
      eligible: true,
      countryCode: 'TW'
    })

    const jpHtml =
      'window.WIZ_global_data={"vXmutd":"%.@.\\"JP\\",\\"ZZ\\",\\"JAfNwJ2dwsCLJzSHT5MDSA\\\\u003d\\\\u003d\\"]"};'
    assert.deepEqual(evaluateGeminiHtmlEligibility(jpHtml), {
      settled: true,
      eligible: true,
      countryCode: 'JP'
    })
  })

  it('evaluates eligible=false when vXmutd reports ZZ (sent-to-CN) or HK', () => {
    const zzHtml =
      'window.WIZ_global_data={"vXmutd":"%.@.\\"ZZ\\",\\"ZZ\\",\\"JACJAgAAAAAgACj//rAnnQ\\\\u003d\\\\u003d\\"]"};'
    assert.deepEqual(evaluateGeminiHtmlEligibility(zzHtml), {
      settled: true,
      eligible: false,
      countryCode: 'ZZ'
    })

    const hkHtml =
      'window.WIZ_global_data={"vXmutd":"%.@.\\"HK\\",\\"ZZ\\",\\"abc\\\\u003d\\\\u003d\\"]"};'
    assert.deepEqual(evaluateGeminiHtmlEligibility(hkHtml), {
      settled: true,
      eligible: false,
      countryCode: 'HK'
    })
  })

  it('evaluates eligible=false immediately if google.cn OneGoogleBar or LQaXg blocked module is present', () => {
    const cnOgbHtml = '<a href="https://www.google.cn/intl/zh-CN/about/products">Google</a>'
    assert.deepEqual(evaluateGeminiHtmlEligibility(cnOgbHtml), {
      settled: true,
      eligible: false,
      countryCode: 'CN'
    })

    const blockedModHtml =
      '<link rel="preload" href="https://www.gstatic.com/_/mss/boq-bard-web/_/js/k=boq-bard-web.BardChatUi.zh_CN.1/dti=1/m=LQaXg">'
    assert.deepEqual(evaluateGeminiHtmlEligibility(blockedModHtml), {
      settled: true,
      eligible: false,
      countryCode: 'CN'
    })
  })

  it('resolves blocked node names from cache by fingerprint or node name', () => {
    const proxies = [
      {
        name: '🇸🇬 日本 V0 | 移动优化、新开机 | 2x',
        type: 'trojan',
        server: '172.104.110.31',
        port: 26160
      },
      {
        name: '🇯🇵 日本 I3 | AI、Netflix(JP)、SVIP | 3x',
        type: 'trojan',
        server: '211.90.241.37',
        port: 48131
      },
      {
        name: '🇰🇷 韩国 I1 | IEPL、ChatGPT、动态IP | 3x',
        type: 'trojan',
        server: '27.44.143.224',
        port: 28600
      }
    ]
    const cache = new Map<string, GeminiRegionProbeRecord>([
      [
        '🇸🇬 日本 V0 | 移动优化、新开机 | 2x|trojan|172.104.110.31|26160',
        { eligible: false, countryCode: 'ZZ', checkedAt: 1000 }
      ],
      [
        '🇯🇵 日本 I3 | AI、Netflix(JP)、SVIP | 3x|trojan|211.90.241.37|48131',
        { eligible: true, countryCode: 'JP', checkedAt: 1000 }
      ],
      [
        '🇰🇷 韩国 I1 | IEPL、ChatGPT、动态IP | 3x',
        { eligible: false, countryCode: 'ZZ', checkedAt: 1000 }
      ]
    ])

    const blocked = resolveGeminiBlockedNodeNames(proxies, cache)
    assert.deepEqual(
      [...blocked],
      ['🇸🇬 日本 V0 | 移动优化、新开机 | 2x', '🇰🇷 韩国 I1 | IEPL、ChatGPT、动态IP | 3x']
    )
  })
})

describe('sparkleGeminiProbeCore lookupGeminiRegionRecord', () => {
  const byFingerprint: GeminiRegionProbeRecord = { eligible: true, countryCode: 'JP', checkedAt: 1 }
  const byName: GeminiRegionProbeRecord = { eligible: false, countryCode: 'ZZ', checkedAt: 2 }

  it('prefers the fingerprint record over the plain-name record', () => {
    const cache = new Map([
      ['日本 01|ss|jp.example.com|443', byFingerprint],
      ['日本 01', byName]
    ])

    assert.equal(
      lookupGeminiRegionRecord(cache, '日本 01', '日本 01|ss|jp.example.com|443'),
      byFingerprint
    )
  })

  it('falls back to the plain name when the fingerprint has no record or is unknown', () => {
    const cache = new Map([['日本 01', byName]])

    assert.equal(
      lookupGeminiRegionRecord(cache, '日本 01', '日本 01|ss|moved.example.com|443'),
      byName
    )
    assert.equal(lookupGeminiRegionRecord(cache, '日本 01'), byName)
  })

  it('finds nothing for a node nobody has judged', () => {
    assert.equal(
      lookupGeminiRegionRecord(new Map(), '日本 01', '日本 01|ss|jp.example.com|443'),
      undefined
    )
  })
})

describe('sparkleGeminiProbeCore resolveGeminiBlockedSince', () => {
  const node = (name: string, server = `${name}.example.com`): Record<string, unknown> => ({
    name,
    type: 'ss',
    server,
    port: 443
  })
  const blockedAt = (checkedAt: number): GeminiRegionProbeRecord => ({
    eligible: false,
    countryCode: 'ZZ',
    checkedAt
  })

  it('maps each blocked node to the time it was judged, by fingerprint or plain name', () => {
    const cache = new Map<string, GeminiRegionProbeRecord>([
      ['日本-A|ss|日本-A.example.com|443', blockedAt(1000)],
      ['日本-B', blockedAt(2000)]
    ])

    const blocked = resolveGeminiBlockedSince([node('日本-A'), node('日本-B')], cache)

    assert.deepEqual(Object.fromEntries(blocked), { '日本-A': 1000, '日本-B': 2000 })
  })

  it('keeps recognising the line by its plain name after the entry host rotated', () => {
    const cache = new Map([['日本-A', blockedAt(1000)]])

    const blocked = resolveGeminiBlockedSince([node('日本-A', 'rotated.example.com')], cache)

    assert.deepEqual(Object.fromEntries(blocked), { '日本-A': 1000 })
  })

  it('leaves out eligible nodes, unjudged nodes and nodes without a name', () => {
    const cache = new Map<string, GeminiRegionProbeRecord>([
      ['台湾-A', { eligible: true, countryCode: 'TW', checkedAt: 1000 }]
    ])

    const blocked = resolveGeminiBlockedSince(
      [node('台湾-A'), node('台湾-B'), { type: 'ss', server: 'x', port: 1 }, node('  ')],
      cache
    )

    assert.equal(blocked.size, 0)
  })

  it('is empty without a cache', () => {
    assert.equal(resolveGeminiBlockedSince([node('日本-A')]).size, 0)
    assert.equal(resolveGeminiBlockedSince([node('日本-A')], new Map()).size, 0)
  })

  it('yields the same nodes as resolveGeminiBlockedNodeNames', () => {
    const cache = new Map([['日本-A', blockedAt(1000)]])
    const proxies = [node('日本-A'), node('台湾-A')]

    assert.deepEqual(
      [...resolveGeminiBlockedSince(proxies, cache).keys()],
      [...resolveGeminiBlockedNodeNames(proxies, cache)]
    )
  })
})
