// [INPUT] serviceFallbackPolicyCore::ServiceFallbackInput (POS: 「service 不可用时能否改回非服务模式」的政策)
// [OUTPUT] describeServiceFallbackTrigger · formatServiceFallbackDecisionLog · ServiceFallbackDecisionEntry
// [POS] 「服务不可用后怎么办」的决策日志（纯函数）：一行记录结论、依据（触发线索、探测证据）与环境（系统、服务安装状态），
//       事后只凭日志就能判断这次回退或拒绝是否合理；线索文本单行、定长上限，不含任何鉴权信息。
import type { ServiceFallbackInput } from './serviceFallbackPolicyCore'

const maxTriggerLength = 160

export interface ServiceFallbackDecisionEntry {
  decision: 'fallback' | 'refuse'
  /** 拒绝的原因；放行时没有。 */
  reason?: string
  /** async：服务不可用触发层的处理器；start-core：启动内核时发现服务连不上。 */
  source: 'async' | 'start-core'
  trigger: unknown
  /** 取证的探测次数与跨度；start-core 路径没有这类证据。 */
  probes?: number
  elapsedMs?: number
  /** 上一条同类拒绝日志之后又被静默跳过的次数。 */
  suppressed?: number
  environment: ServiceFallbackInput
}

export function describeServiceFallbackTrigger(trigger: unknown): string {
  const text = (trigger instanceof Error ? trigger.message : String(trigger))
    .replace(/\s+/g, ' ')
    .replace(/"/g, "'")
    .trim()
  return text.length > maxTriggerLength ? `${text.slice(0, maxTriggerLength)}…` : text
}

export function formatServiceFallbackDecisionLog(entry: ServiceFallbackDecisionEntry): string {
  const { platform, osRelease, installState } = entry.environment
  const major = Number.parseInt(osRelease, 10)

  return [
    '[ServiceFallback]:',
    `decision=${entry.decision}`,
    ...(entry.reason ? [`reason=${entry.reason}`] : []),
    `source=${entry.source}`,
    `trigger="${describeServiceFallbackTrigger(entry.trigger)}"`,
    `probes=${entry.probes ?? '-'}`,
    `elapsed_ms=${entry.elapsedMs ?? '-'}`,
    `install_state=${installState}`,
    `os=${platform}-${Number.isNaN(major) ? '?' : major}`,
    ...(entry.suppressed ? [`suppressed=${entry.suppressed}`] : [])
  ]
    .join(' ')
    .concat('\n')
}
