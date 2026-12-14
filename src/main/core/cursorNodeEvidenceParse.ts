// [INPUT] cursorRuleInjection::CURSOR_RULE_HOST_MARKERS (POS: Cursor 路由规则注入)
// [OUTPUT] RouteEvent · FailureEvent · OtherFailureEvent · StartupEvent · CursorLogEvent · parseCursorLogLine
// [POS] 节点稳定度台账的日志解析：把 mihomo 核心日志里四类行解析成事件——
// Cursor 目标的成功路由(info)与拨号失败(warning)、其它目标的拨号失败(warning，用于识别多出口同时失败的系统性故障)、
// 以及内核启动行(info，用于剔除重启/装包窗口内的瞬时失败)。纯函数，不碰 IO。
// 本机网络不可达之类的失败与节点无关，直接丢弃，免得把断网算到节点头上。

import { CURSOR_RULE_HOST_MARKERS } from './cursorRuleInjection'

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

export interface OtherFailureEvent {
  readonly kind: 'other-failure'
  readonly atMs: number
  readonly group: string
  readonly connection: string
}

export interface StartupEvent {
  readonly kind: 'startup'
  readonly atMs: number
}

export type CursorLogEvent = RouteEvent | FailureEvent | OtherFailureEvent | StartupEvent

/** 目标可能是 CNAME 展开后的 `api2.cursor.sh.cdn.cloudflare.net`，所以标记后允许再跟 `.`。 */
const CURSOR_HOST = new RegExp(
  `(?:^|\\.)(?:${CURSOR_RULE_HOST_MARKERS.map((marker) => marker.replaceAll('.', '\\.')).join('|')})(?:\\.|$)`
)

const LOCAL_NETWORK_FAILURE = /network is unreachable|no route to host|network is down/i

/** 内核启动 / 配置初始加载标记：前后宽限窗内的拨号失败属于重启或装包冲击，不记到节点头上。 */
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

  // 绝大多数行与 TCP 连接无关，先用廉价子串判断挡掉
  if (!line.includes('[TCP]')) {
    return undefined
  }

  if (line.includes('level=info')) {
    if (!line.includes('cursor')) {
      return undefined
    }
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
  if (Number.isNaN(atMs) || LOCAL_NETWORK_FAILURE.test(line)) {
    return undefined
  }
  const connection = `${source}>${host}`
  return CURSOR_HOST.test(host)
    ? { kind: 'failure', atMs, group, connection }
    : { kind: 'other-failure', atMs, group, connection }
}
