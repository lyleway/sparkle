// [INPUT] sparkleGeminiProviderCore::buildSparkleGeminiProviderDocument/geminiHeadUpgradeAvailable/orderGeminiProxies/GEMINI_POOL_MAX_SIZE (POS: gemini provider 与分组配置) ·
//         sparkleGeminiProviderFixtures::STABLE/cacheOf/namesOf/node/stabilityOf (POS: gemini provider 排序类测试共用的节点、稳定度台账与地区缓存夹具)
// [OUTPUT] gemini 专用组首选地区排序与队首升级判定的行为断言
// [POS] 首选地区（日本）的合格节点整体排在其它节点之前，且发生在容量截断之前（否则其它地区的稳定节点会占满名额）；
// 首选地区没有合格节点时，结果与不指定首选地区时完全一致；队首升到更好的档位才值得重载。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { GeminiRegionProbeCache } from './sparkleGeminiProbeCore'
import {
  buildSparkleGeminiProviderDocument,
  geminiHeadUpgradeAvailable,
  GEMINI_POOL_MAX_SIZE,
  orderGeminiProxies,
  type GeminiProxyRecord,
  type GeminiStabilityView
} from './sparkleGeminiProviderCore'
import { STABLE, cacheOf, namesOf, node, stabilityOf } from './sparkleGeminiProviderFixtures'

describe('sparkleGeminiProviderCore preferred region', () => {
  const taiwan = node('台湾 01', 'tw.example.com')
  const japan = node('日本 01', 'jp.example.com')
  const japanSlow = node('日本 02', 'jp2.example.com')
  const korea = node('韩国 01', 'kr.example.com')
  const priority = ['台湾', '日本', '韩国']
  const eligible = (...proxies: GeminiProxyRecord[]): GeminiRegionProbeCache =>
    cacheOf(proxies.map((proxy) => ({ proxy, eligible: true, countryCode: 'XX' })))
  const order = (
    proxies: GeminiProxyRecord[],
    regionCache: GeminiRegionProbeCache,
    options: { delays?: Map<string, number>; stability?: GeminiStabilityView } = {}
  ): string[] =>
    namesOf(
      orderGeminiProxies(proxies, priority, regionCache, options.delays, options.stability, '日本')
    )

  it('puts the preferred region ahead of every other region and of proven nodes', () => {
    assert.deepEqual(
      order([taiwan, korea, japan], eligible(taiwan, korea, japan), {
        stability: stabilityOf([['台湾 01', STABLE]])
      }),
      ['日本 01', '台湾 01', '韩国 01']
    )
  })

  it('keeps ordering each part by stability tier, then delay', () => {
    const delays = new Map([
      ['日本 01', 200],
      ['日本 02', 50],
      ['台湾 01', 90],
      ['韩国 01', 30]
    ])
    const cache = eligible(taiwan, japan, japanSlow, korea)

    assert.deepEqual(order([taiwan, japan, japanSlow, korea], cache, { delays }), [
      '日本 02',
      '日本 01',
      '台湾 01',
      '韩国 01'
    ])
    assert.deepEqual(
      order([taiwan, japan, japanSlow, korea], cache, {
        delays,
        stability: stabilityOf([
          ['日本 01', STABLE],
          ['韩国 01', STABLE]
        ])
      }),
      ['日本 01', '日本 02', '韩国 01', '台湾 01']
    )
  })

  it('keeps the preferred region inside the capped pool even when proven nodes would fill it', () => {
    const proven = Array.from({ length: GEMINI_POOL_MAX_SIZE }, (_, index) =>
      node(`台湾 ${String(index + 1).padStart(2, '0')}`, `tw${index}.example.com`)
    )

    const ordered = order([...proven, japan], eligible(...proven, japan), {
      stability: stabilityOf(proven.map((proxy) => [String(proxy.name), STABLE]))
    })

    assert.equal(ordered.length, GEMINI_POOL_MAX_SIZE)
    assert.deepEqual(ordered.slice(0, 2), ['日本 01', '台湾 01'])
    assert.ok(!ordered.includes(String(proven[GEMINI_POOL_MAX_SIZE - 1].name)))
  })

  it('never lets a node the region probe blocked in, however preferred it is', () => {
    const cache = cacheOf([
      { proxy: japan, eligible: false, countryCode: 'ZZ' },
      { proxy: taiwan, eligible: true, countryCode: 'TW' }
    ])

    assert.deepEqual(order([japan, taiwan], cache), ['台湾 01'])
  })

  it('changes nothing when the preferred region has no verified node', () => {
    const cache = cacheOf([
      { proxy: japan, eligible: false, countryCode: 'ZZ' },
      { proxy: taiwan, eligible: true, countryCode: 'TW' },
      { proxy: korea, eligible: true, countryCode: 'KR' }
    ])
    const delays = new Map([
      ['台湾 01', 100],
      ['韩国 01', 40]
    ])
    const stability = stabilityOf([['韩国 01', STABLE]])

    assert.deepEqual(
      order([korea, taiwan, japan], cache, { delays, stability }),
      namesOf(orderGeminiProxies([korea, taiwan, japan], priority, cache, delays, stability))
    )
  })

  it('carries the preferred region through the provider document', () => {
    const doc = buildSparkleGeminiProviderDocument({
      proxies: [taiwan, japan],
      regionPriority: priority,
      regionCache: eligible(taiwan, japan),
      preferredRegion: '日本'
    })

    assert.deepEqual(namesOf(doc.proxies), ['日本 01', '台湾 01'])
  })

  it('upgrades the head into the preferred region, which outranks stability', () => {
    const stable = (name: string): boolean => name.endsWith('稳')
    const preferred = (name: string): boolean => name.startsWith('日')
    const upgrade = (previous: string[], next: string[]): boolean =>
      geminiHeadUpgradeAvailable(previous, next, stable, preferred)

    assert.equal(upgrade(['台湾', '日本'], ['日本', '台湾']), true)
    assert.equal(upgrade(['台湾稳', '日本'], ['日本', '台湾稳']), true, 'even from a stable head')
    assert.equal(upgrade(['日本', '日本稳'], ['日本稳', '日本']), true, 'stable within the region')
    assert.equal(upgrade(['日本', '日本二'], ['日本二', '日本']), false, 'same tier is jitter')
    assert.equal(
      upgrade(['日本稳', '台湾稳'], ['台湾稳', '日本稳']),
      false,
      'never leaves the region'
    )
    assert.equal(upgrade(['台湾', '美国'], ['美国', '台湾']), false)
  })
})
