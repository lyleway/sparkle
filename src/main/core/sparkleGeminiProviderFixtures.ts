// [INPUT] proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) ·
//         sparkleGeminiProbeCore::GeminiRegionProbeCache/GeminiRegionProbeRecord (POS: Gemini 地区判定纯函数) ·
//         sparkleGeminiProviderCore::GeminiProxyRecord/GeminiStabilityView (POS: gemini provider 与分组配置) ·
//         sparkleGeminiStabilityCore::GeminiStabilityEntry/STABLE_MIN_SAMPLES (POS: Gemini 节点稳定度台账的纯规则)
// [OUTPUT] NOW · STABLE · node · stabilityOf · cacheOf · namesOf
// [POS] gemini provider 排序类测试共用的节点、稳定度台账与地区缓存夹具。仅供测试使用。

import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import type { GeminiRegionProbeCache, GeminiRegionProbeRecord } from './sparkleGeminiProbeCore'
import type { GeminiProxyRecord, GeminiStabilityView } from './sparkleGeminiProviderCore'
import { STABLE_MIN_SAMPLES, type GeminiStabilityEntry } from './sparkleGeminiStabilityCore'

export const NOW = 1_700_000_000_000
export const STABLE: GeminiStabilityEntry = { samples: STABLE_MIN_SAMPLES }

export function node(name: string, server = 'example.com'): GeminiProxyRecord {
  return { name, type: 'vless', server, port: 443 }
}

export function stabilityOf(
  entries: Array<[name: string, entry: GeminiStabilityEntry]>
): GeminiStabilityView {
  return { ledger: new Map(entries), nowMs: NOW }
}

export function cacheOf(
  entries: Array<{ proxy: GeminiProxyRecord; eligible: boolean; countryCode: string }>
): GeminiRegionProbeCache {
  const map = new Map<string, GeminiRegionProbeRecord>()
  for (const entry of entries) {
    map.set(computeProxyNodeFingerprint(entry.proxy), {
      eligible: entry.eligible,
      countryCode: entry.countryCode,
      checkedAt: Date.now()
    })
  }
  return map
}

export const namesOf = (proxies: readonly GeminiProxyRecord[]): string[] =>
  proxies.map((proxy) => String(proxy.name))
