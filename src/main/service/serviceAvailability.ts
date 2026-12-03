// [INPUT] fallback::shouldSkipServiceUnavailableFallback (POS: service 不可用时的回退策略) ·
//         serviceAuth::hasServiceAuthKey/getServiceAuthHeaders (POS: SPARKLE-AUTH-V2 请求签名) ·
//         utils/dirs::serviceIpcPath (POS: 应用目录与路径常量) · utils/log::appendAppLog (POS: 应用日志与内核日志) · axios
// [OUTPUT] setServiceUnavailableFallbackHandler · scheduleServiceUnavailableFallback
// [POS] 「服务可能不可用」的触发与探测：API 调用失败或事件流断开时排一个延后的探测，探测确认不可用才调用已登记的处理器。
//       处理器由 core 层登记（本层不认识内核，也不决定后果），同一时刻最多一个排队或在途。
import axios from 'axios'
import { serviceIpcPath } from '../utils/dirs'
import { appendAppLog } from '../utils/log'
import { shouldSkipServiceUnavailableFallback } from './fallback'
import { getServiceAuthHeaders, hasServiceAuthKey } from './serviceAuth'

let serviceUnavailableFallbackHandler: ((reason: unknown) => Promise<void>) | null = null
let serviceUnavailableFallbackTimer: NodeJS.Timeout | null = null
let serviceUnavailableFallbackPromise: Promise<void> | null = null
const serviceUnavailableFallbackDelay = 2000

export function setServiceUnavailableFallbackHandler(
  handler: (reason: unknown) => Promise<void>
): void {
  serviceUnavailableFallbackHandler = handler
}

export function scheduleServiceUnavailableFallback(reason: unknown): void {
  if (shouldSkipServiceUnavailableFallback()) return
  if (serviceUnavailableFallbackTimer || serviceUnavailableFallbackPromise) return

  serviceUnavailableFallbackTimer = setTimeout(() => {
    serviceUnavailableFallbackTimer = null
    serviceUnavailableFallbackPromise = runServiceUnavailableFallback(reason).finally(() => {
      serviceUnavailableFallbackPromise = null
    })
  }, serviceUnavailableFallbackDelay)
}

async function runServiceUnavailableFallback(reason: unknown): Promise<void> {
  if (shouldSkipServiceUnavailableFallback()) return
  if (await isServiceUsable()) return

  if (!serviceUnavailableFallbackHandler) {
    await appendAppLog(`[Service]: service unavailable fallback handler is not registered\n`)
    return
  }

  await serviceUnavailableFallbackHandler(reason).catch((error) =>
    appendAppLog(`[Service]: service unavailable fallback failed, ${error}\n`)
  )
}

async function isServiceUsable(): Promise<boolean> {
  try {
    await axios.get('/test', {
      baseURL: 'http://localhost',
      socketPath: serviceIpcPath(),
      headers: hasServiceAuthKey() ? getServiceAuthHeaders('GET', '/test') : undefined,
      timeout: 1000,
      validateStatus: (status) => status >= 200 && status < 300
    })
    return true
  } catch {
    return false
  }
}
