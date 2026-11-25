// [INPUT] MihomoConfig（完整运行时配置对象）
// [OUTPUT] fingerprintRuntimeConfig · decideRuntimeConfigReload: 磁盘配置与运行内核对齐的纯决策
// [POS] 运行时配置对齐决策层。内核只有整配置重载才会采用新的规则、分组、DNS、TUN、端口与 provider 定义，
//       provider 热刷新只替换节点文件；本层对整份规范化配置取指纹，判断「磁盘上刚生成的配置」是否已被运行内核采用，不含任何 IO。

import { createHash } from 'node:crypto'

export type RuntimeConfigReloadReason =
  | 'config-changed'
  | 'live-rule-count-mismatch'
  | 'unverified-live-config'

export interface RuntimeConfigSyncFacts {
  diskFingerprint: string
  diskRuleCount: number
  /** 已确认运行内核采用的持久化配置指纹；尚未建立验证基线时为 undefined。 */
  appliedFingerprint: string | undefined
  /** 内核当前规则数；读取失败为 undefined。 */
  liveRuleCount: number | undefined
}

/** 递归规范化值：对象键按字典序排列、忽略 undefined 属性，消除键序差异导致的误判。 */
function canonicalizeConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeConfigValue(item)))
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry !== undefined) {
        sorted[key] = canonicalizeConfigValue(entry)
      }
    }
    return sorted
  }
  return value === undefined ? null : value
}

/** 对整份运行时配置生成确定性指纹，任何内核配置段变化（含 dns / hosts / rules / groups / providers）都会改变指纹。 */
export function fingerprintRuntimeConfig(
  config: Partial<MihomoConfig> | Record<string, unknown>
): string {
  return createHash('sha1')
    .update(JSON.stringify(canonicalizeConfigValue(config)))
    .digest('hex')
}

/**
 * 需要整配置重载时返回原因，否则返回 null。
 * - 已记录的配置指纹与磁盘不同：无论本进程内变更还是跨进程重启，内核仍停留在旧配置；
 * - 内核规则数与磁盘不符：内核被外部重启或与磁盘存在明显差异；
 * - 控制器可达但尚无已验证指纹基线：首次运行或缺少基线时重载一次并建立基线，避免服务模式常驻旧核遗留陈旧 DNS/规则。
 */
export function decideRuntimeConfigReload(
  facts: RuntimeConfigSyncFacts
): RuntimeConfigReloadReason | null {
  if (
    facts.appliedFingerprint !== undefined &&
    facts.appliedFingerprint !== facts.diskFingerprint
  ) {
    return 'config-changed'
  }
  if (facts.liveRuleCount === undefined) {
    return null
  }
  if (facts.liveRuleCount !== facts.diskRuleCount) {
    return 'live-rule-count-mismatch'
  }
  if (facts.appliedFingerprint === undefined) {
    return 'unverified-live-config'
  }
  return null
}
