// [INPUT] （无：纯函数，不依赖其他仓库模块）
// [OUTPUT] serviceUnavailableEvidenceRule · emptyServiceProbeEvidence · recordServiceProbe ·
//          isServiceUnavailabilityConfirmed · serviceProbeSpanMs · ServiceUnavailableEvidenceRule · ServiceProbeEvidence
// [POS] 「服务确实不可用」的证据规则（纯函数）：单次探测失败可能只是瞬时抖动，只有连续多次失败且持续足够久才算确认；
//       任何一次成功都清零，不同时间段的失败不会累加。

export interface ServiceUnavailableEvidenceRule {
  /** 当前这一轮至少要有多少次连续失败的探测。 */
  minConsecutiveFailures: number
  /** 这一轮从第一次失败到最近一次失败至少要持续多久（毫秒）。 */
  minSpanMs: number
}

export const serviceUnavailableEvidenceRule: ServiceUnavailableEvidenceRule = {
  minConsecutiveFailures: 3,
  minSpanMs: 10_000
}

export interface ServiceProbeEvidence {
  consecutiveFailures: number
  firstFailureAt: number | null
  lastFailureAt: number | null
}

export const emptyServiceProbeEvidence: ServiceProbeEvidence = {
  consecutiveFailures: 0,
  firstFailureAt: null,
  lastFailureAt: null
}

export function recordServiceProbe(
  evidence: ServiceProbeEvidence,
  ok: boolean,
  at: number
): ServiceProbeEvidence {
  if (ok) return emptyServiceProbeEvidence

  return {
    consecutiveFailures: evidence.consecutiveFailures + 1,
    firstFailureAt: evidence.firstFailureAt ?? at,
    lastFailureAt: at
  }
}

/** 这一轮失败从第一次到最近一次跨过的毫秒数；还没有失败时为 0。 */
export function serviceProbeSpanMs(evidence: ServiceProbeEvidence): number {
  if (evidence.firstFailureAt === null || evidence.lastFailureAt === null) return 0
  return evidence.lastFailureAt - evidence.firstFailureAt
}

export function isServiceUnavailabilityConfirmed(
  evidence: ServiceProbeEvidence,
  rule: ServiceUnavailableEvidenceRule = serviceUnavailableEvidenceRule
): boolean {
  if (evidence.consecutiveFailures === 0) return false

  return (
    evidence.consecutiveFailures >= rule.minConsecutiveFailures &&
    serviceProbeSpanMs(evidence) >= rule.minSpanMs
  )
}
