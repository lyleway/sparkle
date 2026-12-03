// [INPUT] sparkleAgyProbeWorld::CliOutcome (POS: sparkleAgyProbe 行为测试的共享状态与夹具数据)
// [OUTPUT] STALLED_EXIT_PROBE_LOG · STALLED_EXIT_MODEL_REJECTED
// [POS] 探测落在卡死出口上的 CLI 日志与结局夹具：出口能连得通，握手却一直超时，CLI 拿不到模型目录，
// 最后以「invalid model selection」收场——这句文案与探测手段失效（探针失明）时的一模一样，区别只在日志里有没有出口的传输失败。
// 日志是 2026-12-03 17:55 在 `日本 02`（hysteria2）卡死时探测留下的真实摘录（邮箱与登录细节略去）。仅供测试使用。

import type { CliOutcome } from './sparkleAgyProbeWorld'

/** 出口卡死时一次探测的 CLI 日志：生成请求没发出去之前，模型目录与资格检查都死在 cloudcode-pa 的 TLS 握手上。 */
export const STALLED_EXIT_PROBE_LOG = [
  'I1203 17:55:29.081820       1 printmode.go:410] Print mode: not authenticated, trying silent auth',
  'W1203 17:55:39.127154      47 cache.go:269] Cache(loadCodeAssistResponse): Singleflight refresh failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": net/http: TLS handshake timeout',
  'E1203 17:55:39.127625       1 server.go:762] failed to get model config: failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": net/http: TLS handshake timeout',
  'W1203 17:55:39.127930       1 model_config_manager.go:85] Failed to resolve model flag "": --effort is not supported for the current model',
  'I1203 17:55:39.130598       1 printmode.go:412] Print mode: silent auth succeeded',
  'E1203 17:55:43.640801      72 client.go:148] Post "https://play.googleapis.com/log": net/http: TLS handshake timeout',
  'W1203 17:56:26.371372     278 server_oauth.go:108] Eligibility check unavailable after 4 attempts; not blocking the session: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": net/http: TLS handshake timeout',
  'E1203 17:56:26.380827       1 printmode.go:311] Print mode: invalid model selection (--model "" --effort "low"): --effort is not supported for the current model'
].join('\n')

/** 卡死的出口上，CLI 什么都没打印，只在日志里留下上面那句：退出码 1。 */
export const STALLED_EXIT_MODEL_REJECTED: CliOutcome = {
  kind: 'chunks',
  chunks: [],
  code: 1,
  log: STALLED_EXIT_PROBE_LOG
}
