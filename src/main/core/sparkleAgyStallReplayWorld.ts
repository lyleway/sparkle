// [INPUT] sparkleAgyEvidenceFixtures::glogStamp (POS: agy 生产证据测试的日志夹具) · sparkleAgyStallCore::judgeAgyStall (POS: 出口卡死的判据)
// [OUTPUT] StallReplay · TLS_STALL_16_03 · TLS_STALL_15_06 · TLS_STALL_15_21 · ISOLATED_BLIP_13_44 · HEALTHY_DAY_SECONDS · replayTimes · judgeReplayAt · firstStalledSecond · generationAttemptRecord · backgroundPollRecord · dialTimeoutRecord · connectionResetRecord · oauthWrappedRecord · playLogRecord · aicodeDeadlineRecord · dnsFailureRecord
// [POS] 出口卡死回放用的真实时间线与日志记录形状（脱敏：只留时间偏移、端点与错误文案，没有任何会话内容）。
// 时间线取自 2026-12-03 两个真实 agy 会话的日志，把每条传输失败记录的时刻按「不同的秒」去重后，写成相对第一条的秒数偏移；
// 记录形状取自同一份日志里对应的行；回放器把时间线逐秒喂给判据。仅供测试使用。

import { glogStamp } from './sparkleAgyEvidenceFixtures'
import { judgeAgyStall, type AgyStallJudgement } from './sparkleAgyStallCore'

export interface StallReplay {
  /** 回放的来由，失败信息里用它定位是哪一段真实故障。 */
  name: string
  /** 每个不同的失败秒相对第一条失败记录的偏移（秒），升序。 */
  offsetsSec: readonly number[]
}

/** 16:03:07 起：日本 02（hysteria2）上 TLS 握手超时，一个生成请求被 agy 重试 9 次（共 234 秒）后才报「网络问题」。 */
export const TLS_STALL_16_03: StallReplay = {
  name: '16:03 TLS 握手超时（生成请求重试 9 次）',
  offsetsSec: [0, 1, 15, 33, 44, 53, 63, 86, 89, 99, 118, 128, 146, 157, 167, 197, 207, 235, 245]
}

/** 15:06:21 起：同一个出口上更早的一次卡死，持续约 7 分钟。 */
export const TLS_STALL_15_06: StallReplay = {
  name: '15:06 TLS 握手超时',
  offsetsSec: [
    0, 14, 22, 24, 30, 40, 57, 82, 91, 101, 122, 132, 143, 156, 166, 186, 196, 202, 203, 220, 230,
    262, 312, 322, 372, 373, 382, 432, 442
  ]
}

/** 15:21:56 起：只有后台轮询在失败（此刻没有进行中的生成请求），记录稀疏。 */
export const TLS_STALL_15_21: StallReplay = {
  name: '15:21 仅后台轮询失败',
  offsetsSec: [0, 55, 65, 69]
}

/** 13:44 的一次孤立抖动：健康出口上也会有，不是卡死。 */
export const ISOLATED_BLIP_13_44: StallReplay = { name: '13:44 孤立抖动', offsetsSec: [0] }

/**
 * 12 月 2 日一整天（从 0 点起算的秒）里，同一类传输失败记录只零星出现的 6 个时刻：
 * 08:31:50、10:32:50、16:28:50、17:03:55、17:04:00、20:11:56。出口那天没有任何问题，判定不能被它们吓到。
 */
export const HEALTHY_DAY_SECONDS: readonly number[] = [
  8 * 3600 + 31 * 60 + 50,
  10 * 3600 + 32 * 60 + 50,
  16 * 3600 + 28 * 60 + 50,
  17 * 3600 + 3 * 60 + 55,
  17 * 3600 + 4 * 60,
  20 * 3600 + 11 * 60 + 56
]

/** 回放里每条失败记录的绝对时刻（毫秒）。 */
export function replayTimes(replay: StallReplay, onsetMs: number): number[] {
  return replay.offsetsSec.map((offset) => onsetMs + offset * 1000)
}

/** 判据只看相对时间，回放的起点取哪一刻结果都一样。 */
const REPLAY_ONSET_MS = new Date(2026, 11, 3, 17, 0).getTime()

/** 把真实时间线逐秒回放：第 `second` 秒时，日志里只有这一刻之前的记录。 */
export function judgeReplayAt(
  replay: StallReplay,
  second: number,
  pinAgeMs = 20 * 60_000
): AgyStallJudgement {
  const nowMs = REPLAY_ONSET_MS + second * 1000
  return judgeAgyStall({
    stalls: replayTimes(replay, REPLAY_ONSET_MS).filter((time) => time <= nowMs),
    nowMs,
    pinSinceMs: REPLAY_ONSET_MS - pinAgeMs
  })
}

/** 第一个判定为卡死的秒；回放结束前一直没判定就是 null。 */
export function firstStalledSecond(replay: StallReplay): number | null {
  const last = replay.offsetsSec[replay.offsetsSec.length - 1]
  for (let second = 0; second <= last; second++) {
    if (judgeReplayAt(replay, second).stalled) {
      return second
    }
  }
  return null
}

/** 生成请求的一次重试失败（真实形状：第一个失败的请求会连带写出好几层日志）。 */
export const generationAttemptRecord = (ms: number): string =>
  `I${glogStamp(ms)}   97757 run.go:308] Run: attempt 1 failed (request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": net/http: TLS handshake timeout), retrying in 4s`

/** 后台轮询失败：同一次失败会被缓存层、错误上报与额度管理各写一条（同一秒三条）。 */
export const backgroundPollRecord = (ms: number): string =>
  [
    `W${glogStamp(ms)}  132938 cache.go:269] Cache(retrieveUserQuotaSummary): Singleflight refresh failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary": net/http: TLS handshake timeout`,
    `E${glogStamp(ms)}  132938 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary": net/http: TLS handshake timeout`,
    `W${glogStamp(ms)}     276 quota_manager.go:81] Failed to retrieve user quota summary: failed to retrieve user quota summary: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary": net/http: TLS handshake timeout`
  ].join('\n')

/** 拨号超时（出口完全不转发）。 */
export const dialTimeoutRecord = (ms: number): string =>
  `W${glogStamp(ms)}     320 cache.go:201] Failed to refresh cache in background: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": dial tcp 142.250.76.138:443: i/o timeout`

/** 连接被对端断开。 */
export const connectionResetRecord = (ms: number): string =>
  `E${glogStamp(ms)}     320 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels": read tcp 198.18.0.1:60001->142.250.76.138:443: read: connection reset by peer`

/** 令牌端点超时被包在 cloudcode-pa 的请求错误里：失败发生在 oauth2（走 `🔍 Google`，不经过 agy 出口），不算出口的证据。 */
export const oauthWrappedRecord = (ms: number): string =>
  `W${glogStamp(ms)}     320 cache.go:201] Failed to refresh cache in background: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": Post "https://oauth2.googleapis.com/token": context deadline exceeded`

/** play.googleapis.com 的日志上报也走 `🔍 Google`，不经过 agy 出口。 */
export const playLogRecord = (ms: number): string =>
  `E${glogStamp(ms)}      67 client.go:148] Post "https://play.googleapis.com/log": net/http: TLS handshake timeout`

/** aicode 的配置拉取超时：健康出口上同样会出现（CCPA 兜底），不是出口坏了。 */
export const aicodeDeadlineRecord = (ms: number): string =>
  `W${glogStamp(ms)}     320 aicode_fallback.go:117] AICode request for fetch_config failed (failed to make AI Code FetchConfig request: Get "https://aicode.googleapis.com/v1alpha:fetchConfig": context deadline exceeded); falling back to CCPA`

/** 域名解析失败：DNS 的问题，换出口救不了。 */
export const dnsFailureRecord = (ms: number): string =>
  `W${glogStamp(ms)}     320 cache.go:201] Failed to refresh cache in background: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": dial tcp: lookup daily-cloudcode-pa.googleapis.com: no such host`
