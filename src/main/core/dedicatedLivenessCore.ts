// [INPUT] tcpDialFailureCore::TCP_DIAL_FAILURE_MEMORY/TcpDialFailureWatch (POS: 内核「TCP 拨号失败」告警的纯解析与按组观察) · 调用方注入的时钟（毫秒）
// [OUTPUT] LIVENESS_* · DEGRADED_* · isExitDegraded · createSwitchLimiter · createQuarantine · createLogGate · SwitchLimiter · Quarantine · LogGate
// [POS] agy 与 gemini 两个专用组存活层共用的纯规则（无 I/O）：触发冷却、拨测参数、换出口的限频与旧出口隔离、
// 「出口连得通、真实流量却在大量失败」（降级）的判据、同一结论的日志限速。
// 一场故障里存活层每个冷却期会被触发一次，时长以小时计也不稀奇：限频、隔离与日志限速保证它有边界，
// 不会在一堆不稳的节点间来回拖用户的连接，也不会把日志刷满。

import { TCP_DIAL_FAILURE_MEMORY, type TcpDialFailureWatch } from './tcpDialFailureCore'

/** 拨号失败告警触发存活核实的最短间隔：一场故障每个冷却期只核实一次，不随失败条数放大。 */
export const LIVENESS_COOLDOWN_MS = 30_000
/** 单次拨测的超时：与 provider 体检同量级；连得通的出口 5 秒内一定有响应。 */
export const LIVENESS_PROBE_TIMEOUT_MS = 5_000
/** 候选分批并发拨测的批大小：既不把一串死节点串成「个数 × 超时」，也不一次打满控制器。 */
export const LIVENESS_CONCURRENCY = 4
/** 被换下的出口在这段时间内不再当候选：抖动节点不能刚被换下就又被换回来；固定新出口的保留时长同取它。 */
export const LIVENESS_QUARANTINE_MS = 10 * 60_000
/** 窗口内最多换几次出口：节点接连失效时有边界，不会在一堆不稳的节点间来回拖用户的连接。 */
export const LIVENESS_SWITCH_LIMIT = 3
export const LIVENESS_SWITCH_WINDOW_MS = 30 * 60_000
/** 同一结论的日志最短重复间隔：持续的故障每个冷却期都会得出同一个结论，不能每次都写一行。 */
export const LIVENESS_LOG_INTERVAL_MS = 10 * 60_000

/**
 * 降级判据：窗口内这么多条拨号失败，就说明真实流量在这个出口上大面积失败。
 * 阈值取告警记忆的全部容量：只有最近这么多条全部落在窗口内才成立。按取证快照回放校准：零星失败的核实轮
 * 窗口内至多 1 条，够不着；故障起头会爬升（3～7 条），随后稳定在 8 条，起头后约 90～190 秒判出。
 */
export const DEGRADED_FAILURE_THRESHOLD = TCP_DIAL_FAILURE_MEMORY
export const DEGRADED_WINDOW_MS = 120_000
/**
 * 新出口上岗后的头这段时间里记下的失败不算它的：拨号失败是连接超时才记下的，那些连接是在上一个出口上发起的，
 * 内核的拨号超时以秒计，比这段时间短。
 */
export const DEGRADED_SETTLE_MS = 15_000

/**
 * 出口连得通（单点拨测有响应）而真实流量仍在大量失败：拨测测的是通用地址，测不出对真实目标的选择性故障，
 * 失败的条数才是这类故障的证据。零星失败不算，免得为一次抖动就换出口、断用户的连接。
 * 只数当前出口上岗（`sinceMs`）并站稳（`DEGRADED_SETTLE_MS`）以来的失败：之前的失败属于被换下的出口，
 * 算到新出口头上会把好出口也换掉。
 */
export function isExitDegraded(
  watch: Pick<TcpDialFailureWatch, 'recentFailures'>,
  nowMs: number,
  sinceMs: number
): boolean {
  const windowMs = Math.min(DEGRADED_WINDOW_MS, nowMs - sinceMs - DEGRADED_SETTLE_MS)
  return watch.recentFailures(nowMs, windowMs) >= DEGRADED_FAILURE_THRESHOLD
}

export interface SwitchLimiter {
  /** 窗口内已换的次数没到上限才能再换。 */
  canSwitch: (nowMs: number) => boolean
  /** 记下一次已经发生的切换。 */
  record: (nowMs: number) => void
}

export function createSwitchLimiter(limit: number, windowMs: number): SwitchLimiter {
  let switchedAtMs: number[] = []
  // 时钟回拨时「未来」的记录按已过期处理，否则限频的时长等于回拨幅度。
  const inWindow = (nowMs: number): number[] =>
    switchedAtMs.filter((at) => at <= nowMs && nowMs - at < windowMs)
  return {
    canSwitch: (nowMs) => inWindow(nowMs).length < limit,
    record(nowMs) {
      switchedAtMs = [...inWindow(nowMs), nowMs]
    }
  }
}

export interface Quarantine {
  add: (name: string, nowMs: number) => void
  has: (name: string, nowMs: number) => boolean
}

export function createQuarantine(holdMs: number): Quarantine {
  const addedAtMs = new Map<string, number>()
  const isHeld = (at: number, nowMs: number): boolean => at <= nowMs && nowMs - at < holdMs
  return {
    add(name, nowMs) {
      for (const [held, at] of addedAtMs) {
        if (!isHeld(at, nowMs)) {
          addedAtMs.delete(held)
        }
      }
      addedAtMs.set(name, nowMs)
    },
    has(name, nowMs) {
      const at = addedAtMs.get(name)
      return at !== undefined && isHeld(at, nowMs)
    }
  }
}

export interface LogGate {
  /** 同一个 `key` 在间隔内只放行第一次；放行时记下时间。 */
  allow: (key: string, nowMs: number) => boolean
}

export function createLogGate(intervalMs: number): LogGate {
  const allowedAtMs = new Map<string, number>()
  return {
    allow(key, nowMs) {
      const at = allowedAtMs.get(key)
      // 时钟回拨时「未来」的记录按已过期处理。
      if (at !== undefined && at <= nowMs && nowMs - at < intervalMs) {
        return false
      }
      allowedAtMs.set(key, nowMs)
      return true
    }
  }
}
