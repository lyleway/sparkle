// [INPUT] serviceAuth::hasServiceAuthKey/getServiceAuthHeaders (POS: SPARKLE-AUTH-V2 请求签名) ·
//         utils/dirs::serviceIpcPath (POS: 应用目录与路径常量) · axios
// [OUTPUT] probeServiceApi · serviceProbeTimeoutMs
// [POS] 对 sparkle-service 本身做一次存活探测：经 unix socket 请求 /test，2xx 才算可用。探的是服务而不是内核控制器，
//       任何失败（超时、断连、非 2xx）都只返回 false，由取证流程决定要不要当真。
import axios from 'axios'
import { serviceIpcPath } from '../utils/dirs'
import { getServiceAuthHeaders, hasServiceAuthKey } from './serviceAuth'

/** 比内核控制器的探测宽松：宁可晚一点确认，也不能把一次卡顿当成服务挂了。 */
export const serviceProbeTimeoutMs = 3_000

export async function probeServiceApi(timeoutMs: number = serviceProbeTimeoutMs): Promise<boolean> {
  try {
    await axios.get('/test', {
      baseURL: 'http://localhost',
      socketPath: serviceIpcPath(),
      headers: hasServiceAuthKey() ? getServiceAuthHeaders('GET', '/test') : undefined,
      timeout: timeoutMs,
      validateStatus: (status) => status >= 200 && status < 300
    })
    return true
  } catch {
    return false
  }
}
