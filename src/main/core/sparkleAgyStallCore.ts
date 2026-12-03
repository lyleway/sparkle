// [INPUT] 官方 agy CLI 的运行日志文本（glog 格式）· 当前时间 · pin 上任时间 ·
//         sparkleAgyEvidenceCore::AGY_EVIDENCE_CLOCK_SKEW_MS/AGY_EVIDENCE_GRACE_MS/AGY_EVIDENCE_WINDOW_MS/parseGlogLineTime/AgyProductionJudgement (POS: agy 出口生产证据)
// [OUTPUT] AGY_STALL_WINDOW_MS · AGY_STALL_MIN_EVENTS · AGY_STALL_MIN_SPAN_MS · AGY_STALL_FRESH_MS · extractAgyStalls · hasAgyExitTransportFailure · judgeAgyStall · discountHealthyByStalls · AgyStallJudgement
// [POS] agy 出口「卡死」的生产证据（纯函数，无 I/O）：出口能连得通、拨号也不失败，真实请求却在握手 / 传输阶段一直失败——
// 对通用地址的探测和内核的拨号告警都看不见它，唯一的证据是用户真实请求自己在日志里留下的传输失败。
// 只认「请求落在 agy 出口所承载的接口（cloudcode-pa / aicode）上，错误是传输层的」这一种记录：令牌端点与日志上报走 `🔍 Google`、
// DNS 失败换出口也救不了、aicode 的配置拉取超时在健康出口上是常态，这些都不是出口的证据。
// 判定与被拒证据一样是无状态的（只看最近一个窗口），不依赖进程内记忆。规则的每个数字都用真实会话的日志校准过：
// 健康的一天只有零星几条（≥4 个不同的秒落在 3 分钟里、跨度 ≥30 秒的组合从未在健康时段出现），真实卡死则在失败持续约 30 秒后就满足。
// 日志文案是官方 CLI 与 Go net/http 的外部契约（在 1.5.22 / 1.5.23 上核对过）；契约变了只会读不到证据，退化为原有的探测路径，不会误判。

import {
  AGY_EVIDENCE_CLOCK_SKEW_MS,
  AGY_EVIDENCE_GRACE_MS,
  AGY_EVIDENCE_WINDOW_MS,
  parseGlogLineTime,
  type AgyProductionJudgement
} from './sparkleAgyEvidenceCore'

/** 判定卡死只看最近这段：卡死是进行时，更早的失败属于已经过去的状态。 */
export const AGY_STALL_WINDOW_MS = 3 * 60_000
/** 窗口内至少这么多个不同的秒出现失败：一次失败会被缓存层、错误上报、额度管理各写一条（同一秒好几条），按秒去重才是独立事件数。 */
export const AGY_STALL_MIN_EVENTS = 4
/** 失败至少持续这么久：瞬时抖动一两秒就过去，真正的卡死会一直持续到 agy 的重试预算用完。 */
export const AGY_STALL_MIN_SPAN_MS = 30_000
/** 最后一次失败距今不超过这么久，才说明还在卡：已经停了就不必为一场过去的故障换出口。 */
export const AGY_STALL_FRESH_MS = 90_000

/** 请求落在 agy 出口承载的接口上：被请求的 URL 就在错误文案之前，包在别的请求错误里的（令牌刷新失败）不匹配。 */
const EXIT_REQUEST = String.raw`(?:Post|Get|Put|Delete|Head|Patch) "https://[^"/]*(?:cloudcode-pa|aicode)[^"]*"`
/** 传输层的失败：TLS 握手超时、连接被断、拨号 / 读写超时、读到 EOF。HTTP 状态与上下文超时不在此列。 */
const TRANSPORT_FAILURE = String.raw`(?:net/http: TLS handshake timeout|(?:unexpected )?EOF(?![A-Za-z])|(?:dial|read|write) tcp \S+ (?:i/o timeout|(?:read|write): (?:connection reset by peer|broken pipe)))`
const STALL_RECORD = new RegExp(`${EXIT_REQUEST}: ${TRANSPORT_FAILURE}`)

/**
 * 日志里每条「请求在出口上传输失败」的记录时间（同一次失败被多层日志重复写下的也各算一条，去重留给判定）。
 * 失败的 URL 与原因写在行头所在的那一行，没有行头的残段（尾部读取截断的半行）不计。
 */
export function extractAgyStalls(text: string, nowMs: number): number[] {
  const stalls: number[] = []
  for (const line of text.split('\n')) {
    // 匹配失败文案比解析行头便宜：先排除绝大多数行，命中的才解析时间。
    if (!STALL_RECORD.test(line)) {
      continue
    }
    const at = parseGlogLineTime(line, nowMs)
    if (at !== null) {
      stalls.push(at)
    }
  }
  return stalls
}

/**
 * 这份日志里有没有「请求在出口上传输失败」的记录（不看时间）。出口卡死时官方 CLI 拿不到模型目录，
 * 会以「invalid model selection」收场，与探测手段失效时的文案一模一样；只有这类记录能把两者分开。
 */
export function hasAgyExitTransportFailure(log: string): boolean {
  return log.split('\n').some((line) => STALL_RECORD.test(line))
}

export interface AgyStallJudgement {
  /** 出口此刻正卡着：见 `judgeAgyStall`。 */
  stalled: boolean
  /** 整个证据窗口内、新 pin 上任宽限期之后，出现过失败的不同秒数：旁证，用来撤回「会话有活动 = 出口健康」。 */
  events: number
}

/** 按秒去重：同一秒里的多条记录是同一次失败，留最早的一条。输入无需有序，结果升序。 */
function distinctSeconds(times: readonly number[]): number[] {
  const firstOfSecond = new Map<number, number>()
  for (const time of times) {
    const second = Math.floor(time / 1000)
    const seen = firstOfSecond.get(second)
    if (seen === undefined || time < seen) {
      firstOfSecond.set(second, time)
    }
  }
  return [...firstOfSecond.values()].sort((a, b) => a - b)
}

/**
 * 出口卡死：最近 `AGY_STALL_WINDOW_MS` 内，至少 `AGY_STALL_MIN_EVENTS` 个不同的秒出现传输失败、
 * 首尾跨度不少于 `AGY_STALL_MIN_SPAN_MS`，且最后一次失败距今不超过 `AGY_STALL_FRESH_MS`（仍在进行）。
 * 新 pin 上任后的宽限期内的记录属于旧出口上在途的请求，不算新 pin 的。
 */
export function judgeAgyStall(input: {
  stalls: readonly number[]
  nowMs: number
  /** 当前 pin 上任的时间。 */
  pinSinceMs: number
}): AgyStallJudgement {
  const { stalls, nowMs, pinSinceMs } = input
  const earliest = Math.max(pinSinceMs + AGY_EVIDENCE_GRACE_MS, nowMs - AGY_EVIDENCE_WINDOW_MS)
  const latest = nowMs + AGY_EVIDENCE_CLOCK_SKEW_MS
  const events = distinctSeconds(stalls.filter((at) => at >= earliest && at <= latest))
  const recent = events.filter((at) => at >= nowMs - AGY_STALL_WINDOW_MS)

  const stalled =
    recent.length >= AGY_STALL_MIN_EVENTS &&
    recent[recent.length - 1] - recent[0] >= AGY_STALL_MIN_SPAN_MS &&
    nowMs - recent[recent.length - 1] <= AGY_STALL_FRESH_MS
  return { stalled, events: events.length }
}

/**
 * 活动不等于成功：出口卡着时会话照样重试、照样写日志，`healthy` 会把这种状态当成没问题，
 * 进而否决复测超时的累计、让卡死的出口一直留在原地。证据窗口内失败的秒数够多就撤回 `healthy`。
 */
export function discountHealthyByStalls(
  judgement: AgyProductionJudgement,
  stallEvents: number
): AgyProductionJudgement {
  return judgement.verdict === 'healthy' && stallEvents >= AGY_STALL_MIN_EVENTS
    ? { ...judgement, verdict: 'unobserved' }
    : judgement
}
