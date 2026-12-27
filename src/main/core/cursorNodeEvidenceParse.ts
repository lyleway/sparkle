// [INPUT] cursorRuleInjection::CURSOR_RULE_HOST_MARKERS (POS: Cursor 路由规则注入) ·
//         tcpDialFailureCore::isNonNodeDialFailure (POS: 明确非节点拨号失败的统一判定)
// [OUTPUT] RouteEvent · FailureEvent · StartupEvent · LocalNetworkDownEvent · ClientDisconnectEvent · PoolPinEvent · PoolEvictionEvent · CursorLogEvent · parseCursorLogLine · parseCursorClientLogLine · parseCursorMoltenLogLine · extractMoltenDaemonLogPaths · parseCursorAppLogLine
// [POS] 节点稳定度台账的日志解析：把四类日志解析成事件——
// ① mihomo 核心日志里的 Cursor 成功路由(info)、拨号失败(warning)、本机 IPv4 路由中断(warning，触发 30 秒本机网络恢复宽限窗)与内核启动行(info，触发 60 秒重启宽限窗)；
// ② Cursor 客户端 `Cursor Agent Host.*.log` 与 Cursor 3.34+ `agent-host-daemon/daemon.log` 里的真实传输断连（`[AGENT_ERROR_DIAGNOSTICS]` 中 `countAsTransportError=true` 或关闭自动重试时的 `decision=THROW RetriableError`，且 `socket_reset` / `stallAborted:true`，兼容本地与 UTC ISO 行头时间戳，排除非 stall 的 `connectCode="Canceled"`、用户取消、配额、本机断网/DNS 与服务端单流关闭/重置）；
// ③ Cursor 3.34+ Molten 引擎 `molten/logs/molten.log*` 中的代理传输断连（`agent.turn.outcome` 且 `outcome=error` + `transport_error=timeout|reset`，严格排除 `http2`、`unreach`、`dns`、`resource_exhausted` 与 `ERR_STREAM_PREMATURE_CLOSE`）及其 `spawned agent-host-daemon` 日志路径提取；
// ④ Sparkle `app-*.log` 里的 `[CursorStablePool]` 钉住起算与强制换出事件（`dial-burst switch`、`degraded switch`、冷却放弃与历史 `confirmed dead`），用于统一并入 Wilson 评分并核算真实在位存活时长。纯函数，不碰 IO。

import { CURSOR_RULE_HOST_MARKERS } from './cursorRuleInjection'
import { isNonNodeDialFailure } from './tcpDialFailureCore'

export interface RouteEvent {
  readonly kind: 'route'
  readonly atMs: number
  readonly group: string
  readonly leaf: string
}

export interface FailureEvent {
  readonly kind: 'failure'
  readonly atMs: number
  readonly group: string
  /** 同一条连接的多次拨号重试会连续打出多行；以「来源地址 > 目标」去重后才是失败的连接数。 */
  readonly connection: string
}

export interface StartupEvent {
  readonly kind: 'startup'
  readonly atMs: number
}

/** 本机 IPv4 路由中断事件：用于触发 30 秒恢复宽限窗，屏蔽网卡半恢复期的滞后超时。 */
export interface LocalNetworkDownEvent {
  readonly kind: 'local-network-down'
  readonly atMs: number
}

/** Cursor 客户端真实传输断连（socket_reset / stallAborted）：用于捕捉拨号成功但数据面静默断流的节点。 */
export interface ClientDisconnectEvent {
  readonly kind: 'client-disconnect'
  readonly atMs: number
  /** 由客户端应用数据目录解析出的所属 Cursor 专用组（可选，缺省回退活跃专用组）。 */
  readonly group?: string
}

/** 稳定池新钉住起算事件：记录节点开始实际在位服务的时间，供后续强换核算真实存活时长。 */
export interface PoolPinEvent {
  readonly kind: 'pool-pin'
  readonly atMs: number
  readonly node: string
  readonly group?: string
  /** 显式切叶改钉（如三组防撞 `rebalanced A -> B`）：即便 `lastRoute` 尚无前值也要启动 60 秒站稳期。 */
  readonly switched?: boolean
}

/** 稳定池强制换出事件（探针确认死亡、冷却放弃或数据面自愈切走），若同步切到新出口则附带 `nextNode`。 */
export interface PoolEvictionEvent {
  readonly kind: 'pool-eviction'
  readonly atMs: number
  readonly node: string
  readonly group?: string
  readonly nextNode?: string
  /** 仅 `pin lost on X, confirmed dead;` 置为 true：若 30 秒内原样重新钉回同一节点且期间未切走，说明是本机断网/清路由误报，账本可撤销。 */
  readonly confirmedDead?: boolean
  /** 仅 `degraded switch`（数据面真实拨号失败或客户端断连触发的切换）置为 true：无条件视为已佐证的真实业务故障强换。 */
  readonly degraded?: boolean
}

export type CursorLogEvent =
  | RouteEvent
  | FailureEvent
  | StartupEvent
  | LocalNetworkDownEvent
  | ClientDisconnectEvent
  | PoolPinEvent
  | PoolEvictionEvent

/** 目标可能是 CNAME 展开后的 `api2.cursor.sh.cdn.cloudflare.net`，所以标记后允许再跟 `.`。 */
const CURSOR_HOST = new RegExp(
  `(?:^|\\.)(?:${CURSOR_RULE_HOST_MARKERS.map((marker) => marker.replaceAll('.', '\\.')).join('|')})(?:\\.|$)`
)

const LOCAL_NETWORK_FAILURE = /network is unreachable|no route to host|network is down/i
/** 仅匹配目标地址为 IPv6 或私网/局域网 IPv4 的拨号失败（纯 IPv4 环境下拨 IPv6 入口或离线局域网主机 `no route to host` 不代表整机断网）；双栈 `[::]:port->公网IPv4:port` 仍视为本机 IPv4 断网。 */
const NON_GLOBAL_IPV4_DIAL_DESTINATION =
  /(?:dial (?:tcp|udp)\d* |->)(?:\[[0-9a-fA-F:]+\]:\d+|(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d)/i
const LOG_TIME_PREFIX = /^time="([^"]+)" /
/** Cursor 客户端日志里的本机无路由/网卡断开/本机 DNS 失败（如 macOS `configd` 崩溃清路由）：非代理节点故障，不计入节点台账。 */
const LOCAL_CLIENT_NETWORK_FAILURE =
  /"code":"(?:EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN)"/i
/** 远端 TLS 对端（Cloudflare / Cursor 服务端）在存活 H2 会话上发出的单流关闭/重置（含滚动排水提前关流）：非代理节点故障，严禁误记。 */
const SERVER_STREAM_RESET_FAILURE =
  /ERR_HTTP2_STREAM_ERROR|NGHTTP2_INTERNAL_ERROR|NGHTTP2_REFUSED_STREAM|ERR_STREAM_PREMATURE_CLOSE/i

/** 内核启动 / 配置初始加载标记：启动后 60 秒宽限窗内的拨号失败属于重启或装包冲击，不记到节点头上。 */
const STARTUP_LINE =
  /^time="([^"]+)" level=info msg="(?:Start initial compatible provider |RESTful API listening at:)/

/** `[TCP] <源>(<进程>) --> <主机>:<端口> match <规则> using <最外层分组>[<节点>]`，进程名与规则里可以有空格和括号。 */
const ROUTE_LINE =
  /^time="([^"]+)" level=info msg="\[TCP\] .* --> ([^\s:]+):\d+ match .* using ([^[]+)\[(.+)\]"$/

/** `[TCP] dial <最外层分组> (match <规则>) <源>(<进程>) --> <主机>:<端口> error: …` */
const FAILURE_LINE =
  /^time="([^"]+)" level=warning msg="\[TCP\] dial (.+?) \(match .*?\) (\d{1,3}(?:\.\d{1,3}){3}:\d+)\(.*\) --> ([^\s:]+):\d+ error: /

export function parseCursorLogLine(line: string): CursorLogEvent | undefined {
  if (
    line.includes('Start initial compatible provider ') ||
    line.includes('RESTful API listening at:')
  ) {
    const startup = STARTUP_LINE.exec(line)
    if (!startup) {
      return undefined
    }
    const atMs = Date.parse(startup[1])
    return Number.isNaN(atMs) ? undefined : { kind: 'startup', atMs }
  }

  if (
    line.includes('level=warning') &&
    line.includes('[TCP] dial ') &&
    LOCAL_NETWORK_FAILURE.test(line)
  ) {
    if (NON_GLOBAL_IPV4_DIAL_DESTINATION.test(line)) {
      return undefined
    }
    const timeMatch = LOG_TIME_PREFIX.exec(line)
    if (!timeMatch) {
      return undefined
    }
    const atMs = Date.parse(timeMatch[1])
    return Number.isNaN(atMs) ? undefined : { kind: 'local-network-down', atMs }
  }

  // 绝大多数行与 Cursor 的 TCP 连接无关，先用廉价子串判断挡掉
  if (!line.includes('cursor') || !line.includes('[TCP]')) {
    return undefined
  }

  if (line.includes('level=info')) {
    const route = ROUTE_LINE.exec(line)
    if (!route) {
      return undefined
    }
    const [, time, host, group, leaf] = route
    const atMs = Date.parse(time)
    return CURSOR_HOST.test(host) && !Number.isNaN(atMs)
      ? { kind: 'route', atMs, group, leaf }
      : undefined
  }

  if (!line.includes('level=warning') || !line.includes('[TCP] dial ')) {
    return undefined
  }
  const failure = FAILURE_LINE.exec(line)
  if (!failure) {
    return undefined
  }
  const [, time, group, source, host] = failure
  const atMs = Date.parse(time)
  if (!CURSOR_HOST.test(host) || Number.isNaN(atMs) || isNonNodeDialFailure(line)) {
    return undefined
  }
  return { kind: 'failure', atMs, group, connection: `${source}>${host}` }
}

/** Cursor 客户端日志行头本地时间戳：`2026-12-14 17:10:54.892 [warning] …` */
const CLIENT_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s/

/** Cursor 3.34+ Molten / `agent-host-daemon` 日志行头 UTC ISO 时间戳：`2026-12-16T08:16:20.705Z …` */
const MOLTEN_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s/
const MOLTEN_DAEMON_LOG_PATH = /spawned agent-host-daemon\b[^\n]*\blog=([^\s]+)/g

function parseClientTimestampMs(line: string): number | undefined {
  const local = CLIENT_TIMESTAMP.exec(line)
  if (local) {
    const atMs = Date.parse(`${local[1]}T${local[2]}`)
    return Number.isNaN(atMs) ? undefined : atMs
  }
  const iso = MOLTEN_TIMESTAMP.exec(line)
  if (!iso) {
    return undefined
  }
  const atMs = Date.parse(iso[1])
  return Number.isNaN(atMs) ? undefined : atMs
}

/**
 * 解析 `Cursor Agent Host.*.log` 与 Cursor 3.34+ `agent-host-daemon/daemon.log` 中的真实传输断连事件。
 * - 同时覆盖开启自动重试（`countAsTransportError=true`）与关闭自动重试（`decision=THROW RetriableError`）两条诊断路径；
 * - 兼容扩展宿主本地时间戳与 `agent-host-daemon` UTC ISO 行头时间戳；
 * - 严格限定 `socket_reset` 或 `stallAborted:true` / `transportFailureKind="stall"`；
 * - 非 stall 的 `"connectCode":"Canceled"` 在全量日志中 99.6% 为服务端单流 H2 `CANCEL (0x8)` 正常流回收（如 111–112 分钟 age_cap），必须排除防误踢健康节点；
 * - 同步排除 `ResourceExhausted` 配额错、用户主动取消（`"abortOrigin":"owner"`）、本机断网/DNS 与服务端单流 H2 RST。
 */
export function parseCursorClientLogLine(line: string): ClientDisconnectEvent | undefined {
  if (
    !line.includes('[AGENT_ERROR_DIAGNOSTICS]') ||
    (!line.includes('countAsTransportError=true') &&
      !line.includes('decision=THROW RetriableError'))
  ) {
    return undefined
  }
  const isStall =
    line.includes('"stallAborted":true') || line.includes('"transportFailureKind":"stall"')
  const isSocketReset = line.includes('"transportFailureKind":"socket_reset"')
  if (!isStall && !isSocketReset) {
    return undefined
  }
  if (!isStall && line.includes('"connectCode":"Canceled"')) {
    return undefined
  }
  if (
    line.includes('"abortOrigin":"owner"') ||
    LOCAL_CLIENT_NETWORK_FAILURE.test(line) ||
    SERVER_STREAM_RESET_FAILURE.test(line)
  ) {
    return undefined
  }
  const atMs = parseClientTimestampMs(line)
  return atMs === undefined ? undefined : { kind: 'client-disconnect', atMs }
}

/** 从 `molten.log*` 中提取 Cursor 3.34+ `agent-host-daemon` 的日志绝对路径（去重，仅收绝对路径）。 */
export function extractMoltenDaemonLogPaths(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(MOLTEN_DAEMON_LOG_PATH)) {
    const rawPath = match[1]?.trim()
    if (rawPath && (rawPath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rawPath))) {
      found.add(rawPath)
    }
  }
  return [...found]
}

/**
 * 解析 Cursor 3.34+ Molten 引擎 `molten/logs/molten.log*` 中的真实代理传输断连事件。
 * 对齐 Cursor3 `engine.cjs` 分类器白名单：仅认 `transport_error="timeout"`（ETIMEDOUT / PING timed out / H2 peer not answering）
 * 与 `transport_error="reset"`（ECONNRESET / ECONNABORTED / EPIPE / socket hang up），
 * 严格排除 `http2` 远端单流 RST、`ERR_STREAM_PREMATURE_CLOSE` 服务端排水、`unreach` 本机无路由、`dns` 本机解析与 `resource_exhausted` 配额错。
 */
export function parseCursorMoltenLogLine(line: string): ClientDisconnectEvent | undefined {
  if (
    !line.includes('agent.turn.outcome') ||
    !line.includes('"outcome":"error"') ||
    line.includes('"error_code":"resource_exhausted"') ||
    line.includes('ERR_STREAM_PREMATURE_CLOSE') ||
    (!line.includes('"transport_error":"timeout"') && !line.includes('"transport_error":"reset"'))
  ) {
    return undefined
  }
  const match = MOLTEN_TIMESTAMP.exec(line)
  if (!match) {
    return undefined
  }
  const atMs = Date.parse(match[1])
  return Number.isNaN(atMs) ? undefined : { kind: 'client-disconnect', atMs }
}

const APP_POOL_LINE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+\[CursorStablePool\]:\s+(?:\[([^\]]+)\]\s+)?(.*)$/
const CONFIRMED_DEAD_EVICTION = /^pin lost on (.+?), confirmed dead;(?: switched to (.+))?/
const COOLDOWN_LEFT_EVICTION = /^pinned (.+?) \(left (.+)\)$/
const DIAL_BURST_SWITCH_EVICTION = /^dial-burst switch (.+?) -> (.+) \(dial-burst, count=\d+\)$/
const DEGRADED_SWITCH_EVICTION = /^degraded switch (.+?) -> (.+) \([^()]+, count=\d+\)$/
const REBALANCED_PIN = /^rebalanced (.+?) -> (.+) \(avoid shared node\)$/
const PLAIN_PIN = /^pinned (.+)$/

/** 解析 Sparkle `app-*.log` 中的稳定池钉住起算与强制换出事件（兼容单组旧行与 `[<group>]` 多组行），纯只读重放不额外写盘。 */
export function parseCursorAppLogLine(line: string): PoolPinEvent | PoolEvictionEvent | undefined {
  if (!line.includes('[CursorStablePool]: ')) {
    return undefined
  }
  const match = APP_POOL_LINE.exec(line)
  if (!match) {
    return undefined
  }
  const atMs = Date.parse(match[1])
  if (Number.isNaN(atMs)) {
    return undefined
  }
  const group = match[2]?.trim()
  const groupField = group ? { group } : {}
  const body = match[3]
  const confirmedDeadMatch = CONFIRMED_DEAD_EVICTION.exec(body)
  const confirmedDead = confirmedDeadMatch?.[1]?.trim()
  if (confirmedDead) {
    const nextNode = confirmedDeadMatch?.[2]?.trim()
    return {
      kind: 'pool-eviction',
      atMs,
      node: confirmedDead,
      confirmedDead: true,
      ...groupField,
      ...(nextNode ? { nextNode } : {})
    }
  }
  const cooldownLeft = COOLDOWN_LEFT_EVICTION.exec(body)
  if (cooldownLeft) {
    const nextNode = cooldownLeft[1].trim()
    const evicted = cooldownLeft[2].trim()
    return evicted
      ? {
          kind: 'pool-eviction',
          atMs,
          node: evicted,
          ...groupField,
          ...(nextNode ? { nextNode } : {})
        }
      : undefined
  }
  const dialBurst = DIAL_BURST_SWITCH_EVICTION.exec(body)
  if (dialBurst) {
    const evicted = dialBurst[1].trim()
    const nextNode = dialBurst[2].trim()
    return evicted
      ? {
          kind: 'pool-eviction',
          atMs,
          node: evicted,
          ...groupField,
          ...(nextNode ? { nextNode } : {})
        }
      : undefined
  }
  const degraded = DEGRADED_SWITCH_EVICTION.exec(body)
  if (degraded) {
    const evicted = degraded[1].trim()
    const nextNode = degraded[2].trim()
    return evicted
      ? {
          kind: 'pool-eviction',
          atMs,
          node: evicted,
          degraded: true,
          ...groupField,
          ...(nextNode ? { nextNode } : {})
        }
      : undefined
  }
  const rebalanced = REBALANCED_PIN.exec(body)
  if (rebalanced) {
    const fromNode = rebalanced[1]?.trim()
    const toNode = rebalanced[2]?.trim()
    return toNode
      ? {
          kind: 'pool-pin',
          atMs,
          node: toNode,
          ...(fromNode && fromNode !== toNode ? { switched: true } : {}),
          ...groupField
        }
      : undefined
  }
  const plainPin = PLAIN_PIN.exec(body)?.[1]?.trim()
  return plainPin ? { kind: 'pool-pin', atMs, node: plainPin, ...groupField } : undefined
}
