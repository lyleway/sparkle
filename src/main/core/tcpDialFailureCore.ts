// [INPUT] 内核 warning 告警（`ControllerLog.payload`）· 调用方注入的时钟（毫秒）
// [OUTPUT] LOCAL_NETWORK_GRACE_MS · isLocalNetworkFailure · isLocalIpv4NetworkDown · ParsedTcpDialLine · ParsedTcpDialTarget · parseTcpDialTarget · parseTcpDialLine · parseTcpDialFailureGroup · isNonNodeDialFailure · createTcpDialFailureWatch · TcpDialFailureWatch · TCP_DIAL_FAILURE_MEMORY
// [POS] 内核逐连接「TCP 拨号失败」告警的纯解析、本机 IPv4 断网判定与按组观察（无 I/O）：mihomo 对每条拨号失败的连接打一条
// `[TCP] dial <出口组> (match <规则>) <来源> --> <目标> error: <原因>`，组名是规则指向的出口组。
// agy 与 gemini 两个专用组靠它得知「真实流量正在这个出口上失败」；Cursor 实时守卫与离线稳定度台账共用其中的
// `parseTcpDialTarget`、`LOCAL_NETWORK_GRACE_MS` 与 `isLocalIpv4NetworkDown`，确保两层对同一条告警口径完全一致。
// 告警文案是外部契约：升级或切换内核后，`pnpm run verify:failover` 会在真实内核上复核这条解析。

/** 错误体用 `[\s\S]*` 跨行捕获：mihomo 合并多条拨号错误时会以真实换行拼接（如 `context deadline exceeded\ncontext deadline exceeded`）。 */
const DIAL_BODY = /^\[TCP\] dial (.+?) --> (\S+?) error: ([\s\S]*)$/
const SOURCE_TAIL = /\s(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]):\d+(?:\(.*\))?$/
const HOST_WITH_PORT = /^(\[[0-9a-fA-F:]+\]|[^:\s]+):\d+$/
const MATCH_CLAUSE = ' (match '
/** 兼容省略 `--> <host>:<port>` 的简化 `(match …) … error:` 告警格式（带必填 `(match `，不会发生空格截断）；错误体同样允许跨行。 */
const MATCH_ERROR_FALLBACK = /^\[TCP\] dial (.+?) \(match .+?\).*? error: ([\s\S]*)$/
const LOCAL_NETWORK_FAILURE_PATTERN = /network is unreachable|no route to host|network is down/i
/** 仅匹配目标地址为 IPv6 或私网/局域网 IPv4 的拨号失败（纯 IPv4 环境下拨 IPv6 入口或离线局域网主机 `no route to host` 不代表整机断网）；双栈 `[::]:port->公网IPv4:port` 仍视为本机 IPv4 断网。 */
const NON_GLOBAL_IPV4_DIAL_DESTINATION =
  /(?:dial (?:tcp|udp)\d* |->)(?:\[[0-9a-fA-F:]+\]:\d+|(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d)/i

/** 本机 IPv4 路由中断后的恢复宽限窗（30 秒）：实时守卫与离线台账共用，屏蔽网卡半恢复期滞后 `i/o timeout` 误切与误记账。 */
export const LOCAL_NETWORK_GRACE_MS = 30_000

/** 至多记住最近几条失败的时间：内存与失败规模无关；调用方用 `recentFailures` 比较的阈值不得超过它。 */
export const TCP_DIAL_FAILURE_MEMORY = 8

export interface ParsedTcpDialLine {
  readonly group: string
  readonly error: string
}

export interface ParsedTcpDialTarget extends ParsedTcpDialLine {
  /** 从 `--> <目标> error:` 剥离端口后的目标主机名/字面量；简化 `(match …)` 回退格式为 `undefined`。 */
  readonly host?: string
}

/** 是否为本机无路由/网卡断开类错误文本（含 IPv6 与私网局域网目标，仅用于跳过该条告警不记节点故障）。 */
export function isLocalNetworkFailure(text: string): boolean {
  return LOCAL_NETWORK_FAILURE_PATTERN.test(text)
}

/** 是否为针对公网 IPv4 的本机 TCP 断网告警（仅此类告警才开启 30 秒恢复宽限窗）。 */
export function isLocalIpv4NetworkDown(text: string): boolean {
  return (
    text.includes('[TCP] dial ') &&
    isLocalNetworkFailure(text) &&
    !NON_GLOBAL_IPV4_DIAL_DESTINATION.test(text)
  )
}

function stripTargetPort(target: string): string {
  return HOST_WITH_PORT.exec(target)?.[1] ?? target
}

/**
 * 解析 mihomo 逐连接「TCP 拨号失败」告警并保留目标主机名（若告警含 `--> <host>:<port>`）。
 * 完整支持带空格 / 中文 / emoji 的组名与含括号的进程名，拒绝 UDP 与非拨号失败告警。
 */
export function parseTcpDialTarget(payload: string | undefined): ParsedTcpDialTarget | undefined {
  if (!payload || !payload.startsWith('[TCP] dial ')) {
    return undefined
  }
  const dial = DIAL_BODY.exec(payload)
  if (!dial) {
    const fallback = MATCH_ERROR_FALLBACK.exec(payload)
    const group = fallback?.[1].trim()
    return group && fallback ? { group, error: fallback[2] } : undefined
  }
  const source = SOURCE_TAIL.exec(dial[1])
  if (!source) {
    return undefined
  }
  const routed = dial[1].slice(0, source.index)
  const clause = routed.indexOf(MATCH_CLAUSE)
  const group = (clause >= 0 ? routed.slice(0, clause) : routed).trim()
  if (!group) {
    return undefined
  }
  return { group, error: dial[3], host: stripTargetPort(dial[2]) }
}

/** 解析 mihomo 逐连接「TCP 拨号失败」告警的组名与错误原因（不含 `host` 字段，供仅关心组的调用方复用）。 */
export function parseTcpDialLine(payload: string | undefined): ParsedTcpDialLine | undefined {
  const parsed = parseTcpDialTarget(payload)
  return parsed ? { group: parsed.group, error: parsed.error } : undefined
}

/** 一条「TCP 拨号失败」告警所属的出口组；不是这类告警返回 undefined。 */
export function parseTcpDialFailureGroup(log: { payload?: string }): string | undefined {
  return parseTcpDialLine(log.payload)?.group
}

/**
 * 明确属于本机/解析层而非代理节点的拨号失败：本机无路由、DNS 解析失败、调用被取消。
 * 不包含 EOF / connection reset / refused：它们可能是代理节点隧道自身的故障，仍需进入节点复测。
 */
const NON_NODE_DIAL_FAILURE =
  /network is unreachable|no route to host|network is down|dns resolve failed|couldn't find ip|no such host|temporary failure in name resolution|server misbehaving|\bEAI_AGAIN\b|\bENOTFOUND\b|\blookup\s+\S[^\n]*:\s*i\/o timeout|\bcontext cancell?ed\b/i

/** 判断拨号失败错误是否明确不是节点故障；调用方应先判 DNS/本机/取消再判超时（`dns resolve failed: context deadline exceeded` 属于 DNS 失败）。 */
export function isNonNodeDialFailure(error: string | undefined): boolean {
  return typeof error === 'string' && NON_NODE_DIAL_FAILURE.test(error)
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
      const parsed = parseTcpDialLine(log.payload)
      if (!parsed || parsed.group !== groupName || isNonNodeDialFailure(parsed.error)) {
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
