// [INPUT] 当前订阅节点 · agy（daily-cloudcode-pa）真实请求探测缓存 ·
//         cursorProxyGroup::AGY_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         proxyNodeFingerprintCore::computeProxyNodeFingerprint/proxyNodeName (POS: 节点指纹) ·
//         regionPriority::isBlockedRegionNodeName (POS: 地区优先级与地区匹配)
// [OUTPUT] AGY_NODE_PROVIDER_ID · AGY_NODE_PROVIDER_FILENAME · AGY_LOCATION_REJECTION · classifyAgyProbeResponse · AgyProxyRecord · AgyNodeProbeRecord · AgyNodeProbeCache · AgyProbeVerdict · AgyProxyGroupShape · agyProxyName · isEligibleAgyNode · collectEligibleAgyProxies · buildAgyProbeSnapshot · buildAgyGroupConfig
// [POS] `🎯 agy 专用` 的专属 provider：只收录通过了真实 agy 请求的节点——请求经出口到达了 Google 且没被拒绝地区
// （HTTP 200，或生成请求被限流 429：要找的是能访问的节点，链路通了就够，不要求模型真的可用）。
// 本模块定义「真实请求的判定」与节点的基础事实（类型、判定、候选资格、分组配置）；谁进池、谁排前面见 sparkleAgyOrderCore。
// 为什么不能复用 gemini.google.com 探测：cloudcode-pa 的地域校验发生在认证之后，无凭证请求
// 只会拿到 401，无法区分「地区被拒」与「未认证」；只有让官方 agy CLI 真的发一次请求才能判定。

import { AGY_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { computeProxyNodeFingerprint, proxyNodeName } from './proxyNodeFingerprintCore'
import { isBlockedRegionNodeName } from './regionPriority'

export const AGY_NODE_PROVIDER_ID = 'sparkle-agy' as const
export const AGY_NODE_PROVIDER_FILENAME = 'sparkle-agy-proxies.yaml' as const

export type AgyProxyRecord = Record<string, unknown>

export interface AgyNodeProbeRecord {
  /** 真实 agy 请求到达了 Google 且没被拒绝地区（200，或生成请求被限流 429）才是 true；Google 明确拒绝了出口地区（见 `AGY_LOCATION_REJECTION`）为 false。 */
  usable: boolean
  /** 探测往返耗时，用于同一地区段内排序。 */
  rttMs: number
  checkedAt: number
}

export type AgyNodeProbeCache = ReadonlyMap<string, AgyNodeProbeRecord>

/**
 * 真实 agy 请求的判定结果：
 * - `usable`：请求经节点到达了 cloudcode-pa 且没被拒绝地区——HTTP 200，或生成请求被限流（429：链路通了，只是账号没有额度）；
 * - `unusable`：Google 明确拒绝了这个出口的地区（见 `AGY_LOCATION_REJECTION`）；
 * - `unknown`：超时、其它 4xx 与服务端错误，不足以给节点定性；
 * - `fatal`：请求目标本身有问题（404 / 405：路由或模型不存在），继续测其他节点没有意义。
 */
export type AgyProbeVerdict = 'usable' | 'unusable' | 'unknown' | 'fatal'

/**
 * Google 拒绝出口地区的两种文案：
 * - 生成请求：400 `User location is not supported for the API use`；
 * - aicode：403 reason `LOCATION_NOT_ELIGIBLE`（`Detected location: CN`），同一出口上的生成请求常常仍返回 200。
 * 探测请求（sparkleAgyCli）与判定（classifyAgyProbeResponse）共用这一条，两处认的是同一组文案。
 */
export const AGY_LOCATION_REJECTION = /location is not supported|LOCATION_NOT_ELIGIBLE/i

/** 429 算可用：限流说明请求已经到达 Google，而探测要找的只是能访问的节点，不要求模型真的可用。 */
export function classifyAgyProbeResponse(status: number, body: string): AgyProbeVerdict {
  if (status === 200 || status === 429) {
    return 'usable'
  }
  if (status === 400 && AGY_LOCATION_REJECTION.test(body)) {
    return 'unusable'
  }
  if (status === 404 || status === 405) {
    return 'fatal'
  }
  return 'unknown'
}

export interface AgyProxyGroupShape {
  name: string
  type: string
  proxies?: string[]
  use?: string[]
}

/** 节点名：订阅里的名字去掉首尾空白；没有名字时为空串。 */
export function agyProxyName(proxy: AgyProxyRecord): string {
  return proxyNodeName(proxy)
}

/** 单个节点是否可能进 agy 池：命名有效、非香港（香港不在 Antigravity 地区可用表内）。 */
export function isEligibleAgyNode(proxy: AgyProxyRecord): boolean {
  const name = agyProxyName(proxy)
  if (!name) {
    return false
  }
  return !isBlockedRegionNodeName(name)
}

/**
 * 候选池：去重 + 剔除香港
 * （香港不在 Antigravity 的地区可用表内，进池只会白白浪费一次探测）。
 */
export function collectEligibleAgyProxies(proxies: readonly AgyProxyRecord[]): AgyProxyRecord[] {
  const seen = new Set<string>()
  const eligible: AgyProxyRecord[] = []
  for (const proxy of proxies) {
    if (!isEligibleAgyNode(proxy)) {
      continue
    }
    const name = agyProxyName(proxy)
    if (seen.has(name)) {
      continue
    }
    seen.add(name)
    eligible.push(proxy)
  }
  return eligible
}

export function buildAgyProbeSnapshot(
  proxies: readonly AgyProxyRecord[],
  probeCache: AgyNodeProbeCache | undefined
): Record<string, { rttMs: number; checkedAt: number }> {
  const snapshot: Record<string, { rttMs: number; checkedAt: number }> = {}
  for (const proxy of proxies) {
    const name = agyProxyName(proxy)
    const record = probeCache?.get(computeProxyNodeFingerprint(proxy))
    if (name && record?.usable === true) {
      snapshot[name] = { rttMs: record.rttMs, checkedAt: record.checkedAt }
    }
  }
  return snapshot
}

/**
 * `🎯 agy 专用` 用 select（不是 fallback/url-test）：agy 的失败多是应用层 400（地区被拒），
 * mihomo 的探活（gemini.google.com / 204）看不见它，自动降级只会把流量甩到下一个同样被拒的节点，
 * 因此出口保持确定、粘住不动。换出口只由 Sparkle 决定：真实 agy 请求判定地区被拒（巡检），
 * 或内核告警显示出口连不通、且换到的节点实测连得通（sparkleAgyLiveness）。
 */
export function buildAgyGroupConfig(
  leafNames: readonly string[],
  profileId: string | undefined
): AgyProxyGroupShape | null {
  if (profileId) {
    // 没有叶子节点时 provider 文件不会被写出；此时建组会让 mihomo 引用不存在的 provider。
    if (leafNames.length === 0) {
      return null
    }
    return {
      name: AGY_DEDICATED_GROUP_NAME,
      type: 'select',
      use: [AGY_NODE_PROVIDER_ID]
    }
  }

  const members = leafNames
    .map((name) => name.trim())
    .filter((name) => name && !isBlockedRegionNodeName(name))
  if (members.length === 0) {
    return null
  }
  return {
    name: AGY_DEDICATED_GROUP_NAME,
    type: 'select',
    proxies: members
  }
}
