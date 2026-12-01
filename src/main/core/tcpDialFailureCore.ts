// [INPUT] 内核 warning 告警（`ControllerLog.payload`）· 调用方注入的时钟（毫秒）
// [OUTPUT] parseTcpDialFailureGroup · createTcpDialFailureWatch · TcpDialFailureWatch · TCP_DIAL_FAILURE_MEMORY
// [POS] 内核逐连接「TCP 拨号失败」告警的纯解析与按组观察（无 I/O）：mihomo 对每条拨号失败的连接打一条
// `[TCP] dial <出口组> (match <规则>) <来源> --> <目标> error: <原因>`，组名是规则指向的出口组。
// agy 与 gemini 两个专用组靠它得知「真实流量正在这个出口上失败」，再去核实出口是失联还是降级——
// 内核对 fallback / url-test 组只在失败密集时补一次体检，体检测的是组的测试地址，通过了就什么也不改；
// select 组（agy）连这个信号都没有。
// 告警文案是外部契约：升级或切换内核后，`pnpm run verify:failover` 会在真实内核上复核这条解析。

const TCP_DIAL_FAILURE = /^\[TCP\] dial (.+?) \(match /

/** 至多记住最近几条失败的时间：内存与失败规模无关；调用方用 `recentFailures` 比较的阈值不得超过它。 */
export const TCP_DIAL_FAILURE_MEMORY = 8

/** 一条「TCP 拨号失败」告警所属的出口组；不是这类告警返回 undefined。 */
export function parseTcpDialFailureGroup(log: { payload?: string }): string | undefined {
  return TCP_DIAL_FAILURE.exec(log.payload ?? '')?.[1]
}

export interface TcpDialFailureWatch {
  /**
   * 喂入一条内核告警。属于本组的拨号失败且距上次触发已过冷却返回 true，调用方该去核实出口还活着没有；
   * 冷却内的失败只计入近期失败数、不再触发，所以一场持续的故障每个冷却期只触发一次。
   */
  observe: (log: { payload?: string }, nowMs: number) => boolean
  /**
   * `windowMs` 内本组的拨号失败条数（至多 `TCP_DIAL_FAILURE_MEMORY`）：
   * 「有真实流量在失败」的旁证，用来推翻「用过就是好的」之类的推断；单点拨测通过而失败仍这么密集时，
   * 才是出口降级的判据（见 dedicatedLivenessCore::isExitDegraded），零星几条不说明出口损坏。
   */
  recentFailures: (nowMs: number, windowMs: number) => number
}

export function createTcpDialFailureWatch(
  groupName: string,
  cooldownMs: number
): TcpDialFailureWatch {
  const failedAtMs: number[] = []
  let lastTriggeredAtMs: number | undefined

  return {
    observe(log, nowMs) {
      if (parseTcpDialFailureGroup(log) !== groupName) {
        return false
      }
      failedAtMs.push(nowMs)
      if (failedAtMs.length > TCP_DIAL_FAILURE_MEMORY) {
        failedAtMs.shift()
      }
      // 时钟回拨时上次触发在「未来」，按冷却已过处理，否则静默时长等于回拨幅度。
      const coolingDown =
        lastTriggeredAtMs !== undefined &&
        nowMs >= lastTriggeredAtMs &&
        nowMs - lastTriggeredAtMs < cooldownMs
      if (coolingDown) {
        return false
      }
      lastTriggeredAtMs = nowMs
      return true
    },
    recentFailures(nowMs, windowMs) {
      return failedAtMs.filter((at) => nowMs - at <= windowMs).length
    }
  }
}
