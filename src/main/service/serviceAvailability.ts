// [INPUT] fallback::shouldSkipServiceUnavailableFallback (POS: service 不可用时的回退策略) ·
//         serviceAvailabilityMonitorCore::createServiceAvailabilityMonitor (POS: 「服务可能不可用」的取证流程) ·
//         serviceProbe::probeServiceApi (POS: 对 sparkle-service 的一次存活探测) ·
//         utils/delay::delay · utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] setServiceUnavailableFallbackHandler · scheduleServiceUnavailableFallback
// [POS] 「服务可能不可用」的进程级实例：API 失败与事件流断开经 schedule 报告线索，取证确认不可用才调用 core 层登记的处理器
//       （本层不认识内核，也不决定后果）。
import { delay } from '../utils/delay'
import { appendAppLog } from '../utils/log'
import { shouldSkipServiceUnavailableFallback } from './fallback'
import { createServiceAvailabilityMonitor } from './serviceAvailabilityMonitorCore'
import { probeServiceApi } from './serviceProbe'

const monitor = createServiceAvailabilityMonitor({
  probe: () => probeServiceApi(),
  now: () => Date.now(),
  delay,
  log: appendAppLog,
  shouldSkip: shouldSkipServiceUnavailableFallback
})

export const setServiceUnavailableFallbackHandler = monitor.setHandler
export const scheduleServiceUnavailableFallback = monitor.schedule
