// [INPUT] serviceUnavailableEvidenceCore::emptyServiceProbeEvidence/recordServiceProbe/isServiceUnavailabilityConfirmed/serviceProbeSpanMs (POS: 「服务确实不可用」的证据规则)
// [OUTPUT] createServiceAvailabilityMonitor · serviceAvailabilityTiming · ServiceAvailabilityMonitor ·
//          ServiceAvailabilityDeps · ServiceUnavailableReport · ServiceUnavailableHandler
// [POS] 「服务可能不可用」的取证流程（依赖全部注入，无副作用）：API 失败或事件流断开只是线索，不是结论——先去抖，再按固定节奏
//       反复探测，直到证据规则确认不可用才通知处理器；中途任何一次探测成功就收工；同一时刻最多一轮取证。

import {
  emptyServiceProbeEvidence,
  isServiceUnavailabilityConfirmed,
  recordServiceProbe,
  serviceProbeSpanMs
} from './serviceUnavailableEvidenceCore'

export const serviceAvailabilityTiming = {
  /** 线索出现后先等一会儿：重启、唤醒这类瞬时抖动大多在这段时间内恢复。 */
  triggerDebounceMs: 2_000,
  /** 相邻两次探测的间隔，三次连续失败至少要跨 10 秒。 */
  probeIntervalMs: 5_000
} as const

export interface ServiceUnavailableReport {
  /** 引发这一轮取证的第一条线索。 */
  trigger: unknown
  /** 确认时已连续失败的探测次数。 */
  probes: number
  /** 从第一次到最近一次失败探测经过的毫秒数。 */
  elapsedMs: number
}

export type ServiceUnavailableHandler = (report: ServiceUnavailableReport) => Promise<void>

export interface ServiceAvailabilityDeps {
  /** 探测服务本身是否可用（不是内核控制器）；返回 false 表示这一次没探通。 */
  probe(): Promise<boolean>
  now(): number
  delay(ms: number): Promise<void>
  log(line: string): Promise<void>
  /** App 更新期间服务会被替换，这段时间的失败不算故障。 */
  shouldSkip(): boolean
}

export interface ServiceAvailabilityMonitor {
  setHandler(handler: ServiceUnavailableHandler): void
  /** 报告一条「服务可能不可用」的线索；已有一轮取证在进行时直接忽略。 */
  schedule(trigger: unknown): void
}

export function createServiceAvailabilityMonitor(
  deps: ServiceAvailabilityDeps
): ServiceAvailabilityMonitor {
  let handler: ServiceUnavailableHandler | null = null
  let investigation: Promise<void> | null = null

  async function investigate(trigger: unknown): Promise<void> {
    await deps.delay(serviceAvailabilityTiming.triggerDebounceMs)

    let evidence = emptyServiceProbeEvidence
    while (!deps.shouldSkip()) {
      const previousFailures = evidence.consecutiveFailures
      const ok = await deps.probe().catch(() => false)
      evidence = recordServiceProbe(evidence, ok, deps.now())

      if (ok) {
        if (previousFailures > 0) {
          await deps.log(
            `[Service]: service reachable again after ${previousFailures} failed probe(s), no fallback\n`
          )
        }
        return
      }

      if (isServiceUnavailabilityConfirmed(evidence)) {
        await report({
          trigger,
          probes: evidence.consecutiveFailures,
          elapsedMs: serviceProbeSpanMs(evidence)
        })
        return
      }

      await deps.delay(serviceAvailabilityTiming.probeIntervalMs)
    }
  }

  async function report(confirmed: ServiceUnavailableReport): Promise<void> {
    if (!handler) {
      await deps.log('[Service]: service unavailable fallback handler is not registered\n')
      return
    }

    await handler(confirmed).catch((error) =>
      deps.log(`[Service]: service unavailable fallback failed, ${error}\n`)
    )
  }

  function schedule(trigger: unknown): void {
    if (investigation || deps.shouldSkip()) return

    investigation = investigate(trigger)
      .catch((error) =>
        deps.log(`[Service]: service availability check failed, ${error}\n`).catch(() => undefined)
      )
      .finally(() => {
        investigation = null
      })
  }

  return {
    setHandler: (next) => {
      handler = next
    },
    schedule
  }
}
