// [INPUT] agy 会话日志文本 · Sparkle 应用日志文本 · 调用方给定的窗口与当前时间（本模块不碰文件系统、进程与时钟）·
//         src/main/core/sparkleAgyStallCore::AGY_STALL_FRESH_MS/extractAgyStalls/judgeAgyStall (POS: agy 出口卡死证据) ·
//         src/main/core/sparkleAgyEvidenceCore::AGY_EVIDENCE_GRACE_MS/AGY_EVIDENCE_WINDOW_MS/parseGlogLineTime (POS: agy 出口生产证据) ·
//         src/main/core/sparkleAgyLogLines::parseGuardWarnLog/parsePinChangeLog/AgyPinChangeLog (POS: agy 出口换节点与守卫告警的日志行) ·
//         src/main/core/sparkleAgyProbeCore::AGY_DUTY_TICK_MS (POS: agy 巡检状态机) ·
//         src/main/core/sparkleAgyLivenessCore::AGY_GUARD_VERIFY_BUDGET_MS/AGY_LIVENESS_CANDIDATE_LIMIT (POS: agy 出口存活守卫的纯规则) ·
//         src/main/core/dedicatedLivenessCore::LIVENESS_CONCURRENCY/LIVENESS_PROBE_TIMEOUT_MS (POS: 专用组存活层共用的纯规则)
// [OUTPUT] AGY_RETRY_BUDGET_MS · STALL_HANDLING_BUDGET_MS · MIN_OBSERVED_REQUESTS · StallEpisode · PinChange · GuardWarning · EpisodeVerdict · EpisodeAssessment · HealthVerdict · collectStalls · countExitRequests · findStallEpisodes · parseSparkleAgyLog · assessEpisodes · formatHealthReport
// [POS] agy 出口卡死的事后验收（纯函数）：从真实会话日志里找出每一段卡死，再到 Sparkle 应用日志里核对它是否在预算内被换掉出口。
// 卡死的判定直接复用生产的规则（`judgeAgyStall`，连同新 pin 上任后的宽限），所以这里看到的卡死就是守卫该看到的卡死。
// 验收标准由 agy 自己的重试预算推出：agy 对一次生成请求连续重试到 234 秒才向用户报「网络问题」，
// 守卫必须在这之前换掉出口——最坏路径是新出口上任的头 60 秒宽限、再等一拍巡检、再走一遍候选拨测、再用真实请求验证候选、再加余量。
// 没换掉就是没达标：结论只有「换掉了」「自己好了」两种算通过，「慢了」「被拦住了」「没人管」都要查根因，而不是再加规则。
// 「没有卡死」只有在这把尺子确实看过 agy 的请求时才算数：agy 没在用、或请求起始行的格式变得认不出，都是「无法判定」，不是通过。
// 反过来它认不出失败本身：请求起始行认得、传输失败的文案变了时，看得到请求却看不出失败，会报通过（升级 agy 后的抽查办法见 ARCHITECTURE.md 第 11 条）。

import { createRequire } from 'node:module'
import type { AgyPinChangeLog } from '../src/main/core/sparkleAgyLogLines'

// scripts/ 是 ESM 包而 src/ 是 CJS 包：具名 import 在运行时取不到导出，故经 CJS require 加载（类型仍取自源码）。
const requireSource = createRequire(import.meta.url)
const { AGY_STALL_FRESH_MS, extractAgyStalls, judgeAgyStall } = requireSource(
  '../src/main/core/sparkleAgyStallCore'
) as typeof import('../src/main/core/sparkleAgyStallCore')
const { AGY_EVIDENCE_GRACE_MS, AGY_EVIDENCE_WINDOW_MS, parseGlogLineTime } = requireSource(
  '../src/main/core/sparkleAgyEvidenceCore'
) as typeof import('../src/main/core/sparkleAgyEvidenceCore')
const { parseGuardWarnLog, parsePinChangeLog } = requireSource(
  '../src/main/core/sparkleAgyLogLines'
) as typeof import('../src/main/core/sparkleAgyLogLines')
const { AGY_DUTY_TICK_MS } = requireSource(
  '../src/main/core/sparkleAgyProbeCore'
) as typeof import('../src/main/core/sparkleAgyProbeCore')
const { AGY_GUARD_VERIFY_BUDGET_MS, AGY_LIVENESS_CANDIDATE_LIMIT } = requireSource(
  '../src/main/core/sparkleAgyLivenessCore'
) as typeof import('../src/main/core/sparkleAgyLivenessCore')
const { LIVENESS_CONCURRENCY, LIVENESS_PROBE_TIMEOUT_MS } = requireSource(
  '../src/main/core/dedicatedLivenessCore'
) as typeof import('../src/main/core/dedicatedLivenessCore')

/** 实测：agy 对一次生成请求连续重试 9 次、共 234 秒之后才向用户报「网络问题」。 */
export const AGY_RETRY_BUDGET_MS = 234_000
const HANDLING_SLACK_MS = 30_000
/**
 * 从卡死刚好能被判出的那一刻起，守卫换掉出口的时限。
 * 这里的「判得出」不知道 pin 何时上任，所以把上任后头一段宽限也算进来；必须小于 agy 的重试预算。
 */
export const STALL_HANDLING_BUDGET_MS =
  AGY_EVIDENCE_GRACE_MS +
  AGY_DUTY_TICK_MS +
  LIVENESS_PROBE_TIMEOUT_MS * Math.ceil(AGY_LIVENESS_CANDIDATE_LIMIT / LIVENESS_CONCURRENCY) +
  AGY_GUARD_VERIFY_BUDGET_MS +
  HANDLING_SLACK_MS

/**
 * 窗口内至少要看到这么多条 agy 在出口上的请求记录，「没有卡死」才有分量。
 * agy 会话在线时每小时有几十条（2026-12-03 实测：38 ~ 70 条 / 小时）；窗口内几乎没有记录，说明 agy 没在用，或日志格式变了认不出。
 */
export const MIN_OBSERVED_REQUESTS = 10

/** 一次让 agy 出口换了节点的动作：守卫换出口（带原因：卡死 / 失联 / 降级）、修复、首选地区升级。 */
export type PinChange = AgyPinChangeLog & { atMs: number }

/** 守卫看到了问题却没能换出口（没有连得通的候选、被限速拦住、订阅中途换了）。 */
export interface GuardWarning {
  atMs: number
  reason: string
}

export interface StallEpisode {
  /** 出口：这一段卡死发生时已知的 pin；日志窗口里没出现过换节点就是未知。 */
  pin: string | undefined
  /** 失败刚好满足卡死判定的那一刻。 */
  detectedMs: number
  /** 这一段里最后一次失败。 */
  lastFailureMs: number
}

/** 窗口内、各会话日志里每一次传输失败的时间（解析与生产一致，`extractAgyStalls`）。 */
export function collectStalls(
  logTexts: readonly string[],
  window: { sinceMs: number; untilMs: number }
): number[] {
  return logTexts
    .flatMap((text) => extractAgyStalls(text, window.untilMs))
    .filter((at) => at >= window.sinceMs && at <= window.untilMs)
}

/** agy 在出口承载的接口上发起一次请求时留下的起始记录；成功与失败的请求都有这一行。 */
const EXIT_REQUEST_START = /http_helpers\.go:\d+\] URL: https:\/\/[^\s/]*(?:cloudcode-pa|aicode)/

/** 窗口内 agy 在出口上发起的请求数：判断「没有卡死」是不是看过之后的结论。 */
export function countExitRequests(
  logTexts: readonly string[],
  window: { sinceMs: number; untilMs: number }
): number {
  let count = 0
  for (const text of logTexts) {
    for (const line of text.split('\n')) {
      if (!EXIT_REQUEST_START.test(line)) {
        continue
      }
      const at = parseGlogLineTime(line, window.untilMs)
      if (at !== null && at >= window.sinceMs && at <= window.untilMs) {
        count += 1
      }
    }
  }
  return count
}

/**
 * 同一个 pin 任期内回放失败记录：每一次失败落下时都问一遍「此刻判得出卡死吗」，连续判得出的归成一段，
 * 两次失败相隔超过新鲜度上限就是两段。规则只看最近一个证据窗口，所以每次只交给它窗口内的记录。
 */
function replayTenure(
  times: readonly number[],
  pin: string | undefined,
  pinSinceMs: number
): StallEpisode[] {
  const episodes: StallEpisode[] = []
  let windowStart = 0
  for (const [index, nowMs] of times.entries()) {
    while (times[windowStart] < nowMs - AGY_EVIDENCE_WINDOW_MS) {
      windowStart += 1
    }
    const judged = judgeAgyStall({
      stalls: times.slice(windowStart, index + 1),
      nowMs,
      pinSinceMs
    })
    if (!judged.stalled) {
      continue
    }
    const current = episodes.at(-1)
    if (current && nowMs - current.lastFailureMs <= AGY_STALL_FRESH_MS) {
      current.lastFailureMs = nowMs
    } else {
      episodes.push({ pin, detectedMs: nowMs, lastFailureMs: nowMs })
    }
  }
  return episodes
}

/**
 * 用生产的规则回放失败记录，找出每一段卡死。出口一换，宽限期之后的失败就属于新出口、单独成段——
 * 与生产一样：旧出口上在途请求的失败不会算到新出口头上，新出口自己也卡死则是另一段。
 */
export function findStallEpisodes(
  stalls: readonly number[],
  changes: readonly PinChange[]
): StallEpisode[] {
  const times = [...new Set(stalls)].sort((a, b) => a - b)
  const tenures: { pin: string | undefined; sinceMs: number }[] = [
    { pin: undefined, sinceMs: Number.NEGATIVE_INFINITY },
    ...[...changes].sort((a, b) => a.atMs - b.atMs).map((c) => ({ pin: c.to, sinceMs: c.atMs }))
  ]
  return tenures.flatMap(({ pin, sinceMs }, index) => {
    const endMs = tenures[index + 1]?.sinceMs ?? Number.POSITIVE_INFINITY
    return replayTenure(
      times.filter((at) => at >= sinceMs && at < endMs),
      pin,
      sinceMs
    )
  })
}

/** 应用日志每一行的时间戳前缀（ISO-UTC）与其后的正文。 */
const TIMESTAMPED_LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/

/** 从应用日志里取出 agy 出口的每一次换节点，以及守卫没能换成的告警（日志行的写与读同源，见 `sparkleAgyLogLines`）。 */
export function parseSparkleAgyLog(text: string): {
  changes: PinChange[]
  warnings: GuardWarning[]
} {
  const changes: PinChange[] = []
  const warnings: GuardWarning[] = []
  for (const line of text.split('\n')) {
    const stamped = TIMESTAMPED_LINE.exec(line)
    if (!stamped) {
      continue
    }
    const atMs = Date.parse(stamped[1])
    const change = parsePinChangeLog(stamped[2])
    if (change) {
      changes.push({ atMs, ...change })
      continue
    }
    const reason = parseGuardWarnLog(stamped[2])
    if (reason !== undefined) {
      warnings.push({ atMs, reason })
    }
  }
  return { changes, warnings }
}

/**
 * - `handled`：预算内换掉了出口；
 * - `self-healed`：没换，但这一段短到连一拍巡检都不够看，自己就好了（agy 的重试早就盖过去了）；
 * - `late`：换了，但超出预算；
 * - `blocked`：守卫看到了却没能换（没有连得通的候选、被限速拦住）；
 * - `unhandled`：没人管。
 */
export type EpisodeVerdict = 'handled' | 'self-healed' | 'late' | 'blocked' | 'unhandled'

export interface EpisodeAssessment {
  episode: StallEpisode
  verdict: EpisodeVerdict
  /** 解决它的那次换节点，`handled` 与 `late` 才有。 */
  change?: PinChange
  /** 从判得出到换掉出口过了多久。 */
  delayMs?: number
  warning?: GuardWarning
}

export function assessEpisodes(
  episodes: readonly StallEpisode[],
  changes: readonly PinChange[],
  warnings: readonly GuardWarning[],
  budgetMs: number = STALL_HANDLING_BUDGET_MS
): EpisodeAssessment[] {
  return episodes.map((episode) => {
    const until = episode.lastFailureMs + budgetMs
    const inWindow = (atMs: number): boolean => atMs >= episode.detectedMs && atMs <= until
    const change = changes.filter((item) => inWindow(item.atMs)).sort((a, b) => a.atMs - b.atMs)[0]
    if (change) {
      const delayMs = change.atMs - episode.detectedMs
      return { episode, verdict: delayMs <= budgetMs ? 'handled' : 'late', change, delayMs }
    }
    const warning = warnings.find((item) => inWindow(item.atMs))
    if (warning) {
      return { episode, verdict: 'blocked', warning }
    }
    const exposedMs = episode.lastFailureMs - episode.detectedMs
    return { episode, verdict: exposedMs < AGY_DUTY_TICK_MS ? 'self-healed' : 'unhandled' }
  })
}

const PASSING: ReadonlySet<EpisodeVerdict> = new Set(['handled', 'self-healed'])

/** 谁换的出口；守卫换的带上原因与采纳依据（依据是 `last-resort` 就是没有任何真实请求背书的落点）。 */
const describeChangeSource = (change: PinChange): string =>
  change.source === 'guard' ? `guard（${change.cause}，${change.basis}）` : change.source

/** 验收结论：`inconclusive` 是尺子没看到足够的请求，说明不了任何事。 */
export type HealthVerdict = 'pass' | 'fail' | 'inconclusive'

/**
 * 验收报告：每一段卡死都是「换掉了」或「自己好了」才算通过；
 * 没有卡死时，窗口内得有足够的请求记录（`MIN_OBSERVED_REQUESTS`），否则是无法判定。
 */
export function formatHealthReport(
  assessments: readonly EpisodeAssessment[],
  window: { sinceMs: number; untilMs: number },
  formatTime: (ms: number) => string,
  observedRequests: number
): { lines: string[]; verdict: HealthVerdict } {
  const lines = [
    `agy 出口卡死验收：${formatTime(window.sinceMs)} → ${formatTime(window.untilMs)}，预算 ${STALL_HANDLING_BUDGET_MS / 1000} 秒（agy 自己放弃重试是 ${AGY_RETRY_BUDGET_MS / 1000} 秒），窗口内 agy 在出口上的请求记录 ${observedRequests} 条`
  ]
  for (const { episode, verdict, change, delayMs, warning } of assessments) {
    const span = `${formatTime(episode.detectedMs)} 判得出，持续到 ${formatTime(episode.lastFailureMs)}`
    const pin = episode.pin ? `（出口 ${episode.pin}）` : ''
    const detail = change
      ? `；${Math.round((delayMs ?? 0) / 1000)} 秒后 ${describeChangeSource(change)} ${change.from} → ${change.to}`
      : warning
        ? `；守卫告警：${warning.reason}`
        : ''
    lines.push(`  [${verdict}] ${span}${pin}${detail}`)
  }
  const failed = assessments.filter((item) => !PASSING.has(item.verdict))
  if (assessments.length > 0) {
    lines.push(
      `共 ${assessments.length} 段卡死，${assessments.length - failed.length} 段通过，${failed.length} 段未达标。`
    )
    const verdict = failed.length === 0 ? 'pass' : 'fail'
    lines.push(verdict === 'pass' ? '验收：通过' : '验收：未通过（查根因，别加规则）')
    return { lines, verdict }
  }
  if (observedRequests < MIN_OBSERVED_REQUESTS) {
    lines.push(
      `窗口内的请求记录不足 ${MIN_OBSERVED_REQUESTS} 条，说明不了有没有卡死：agy 没在用，或日志格式变了认不出。`,
      '验收：无法判定'
    )
    return { lines, verdict: 'inconclusive' }
  }
  lines.push('窗口内没有出现卡死。', '验收：通过')
  return { lines, verdict: 'pass' }
}
