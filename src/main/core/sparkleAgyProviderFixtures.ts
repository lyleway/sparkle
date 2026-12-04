// [INPUT] sparkleAgyProviderCore::AgyNodeProbeRecord/AgyProxyRecord/agyProxyName (POS: agy provider 与分组配置) · sparkleAgyReputation::AGY_REJECTION_MEMORY_MS (POS: agy 节点被拒记忆) · proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹)
// [OUTPUT] NODES · REGION_PRIORITY · record · names · vmess · cacheOf · HOUR_MS · REJECTION_NOW · rejectionsOf · proofsOf · verifiedAt · rejectedAt
// [POS] agy provider 排序类测试共用的节点夹具与小工具，含被拒记忆、实战台账类测试共用的「此刻」与记录构造。仅供测试使用。

import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import {
  agyProxyName,
  type AgyNodeProbeRecord,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import { AGY_REJECTION_MEMORY_MS } from './sparkleAgyReputation'

export const NODES: AgyProxyRecord[] = [
  { name: '新加坡-优化2-GPT', type: 'vmess', server: 'sg.a.example', port: 16618 },
  { name: '美国LA-优化2-GPT', type: 'vmess', server: 'us.a.example', port: 16648 },
  { name: '美国LA-优化3-GPT', type: 'vmess', server: 'us.b.example', port: 16648 },
  { name: '🇯🇵 日本 02', type: 'vless', server: 'jp.example', port: 443 },
  { name: '🇭🇰 香港 01', type: 'vmess', server: 'hk.example', port: 443 },
  { name: '🇹🇼 台湾 01', type: 'anytls', server: 'tw.tls.example', port: 27005 }
]

export const REGION_PRIORITY = ['台湾', '日本', '韩国', '新加坡', '美国']

export function record(usable: boolean, rttMs: number): AgyNodeProbeRecord {
  return { usable, rttMs, checkedAt: 1000 }
}

export function names(proxies: readonly AgyProxyRecord[]): string[] {
  return proxies.map((proxy) => String(proxy.name))
}

export function vmess(name: string): AgyProxyRecord {
  return { name, type: 'vmess', server: `${name}.example`, port: 443 }
}

export function cacheOf(
  entries: Array<[AgyProxyRecord, AgyNodeProbeRecord]>
): Map<string, AgyNodeProbeRecord> {
  return new Map(entries.map(([proxy, probe]) => [computeProxyNodeFingerprint(proxy), probe]))
}

export const HOUR_MS = 60 * 60 * 1000

/** 被拒记忆类测试共用的「此刻」：远大于记忆期，往回减时间不会得到负数。 */
export const REJECTION_NOW = 10 * AGY_REJECTION_MEMORY_MS

/** 被拒记忆的内存形态：节点名 → 判定时间。 */
export function rejectionsOf(entries: Array<[AgyProxyRecord, number]>): Map<string, number> {
  return new Map(entries.map(([proxy, at]) => [agyProxyName(proxy), at]))
}

/** 实战台账的内存形态（与被拒记忆同构）：节点名 → 最近一次被真实请求放行的时间。 */
export const proofsOf = rejectionsOf

/** 探测缓存里「通过」的一条记录：`ageMs` 之前（相对 `REJECTION_NOW`）验证的。 */
export function verifiedAt(ageMs: number, rttMs = 100): AgyNodeProbeRecord {
  return { usable: true, rttMs, checkedAt: REJECTION_NOW - ageMs }
}

/** 探测缓存里「明确不可用」的一条记录：`ageMs` 之前（相对 `REJECTION_NOW`）判定的。 */
export function rejectedAt(ageMs: number): AgyNodeProbeRecord {
  return { usable: false, rttMs: 100, checkedAt: REJECTION_NOW - ageMs }
}
