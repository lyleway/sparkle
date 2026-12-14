// [INPUT] cursorRuleInjection::CURSOR_RULE_HOST_MARKERS (POS: Cursor 路由规则注入)
// [OUTPUT] RouteEvent · FailureEvent · CursorLogEvent · parseCursorLogLine
// [POS] 节点稳定度台账的日志解析：把 mihomo 核心日志里目标是 Cursor 域名的两类 TCP 行解析成事件——
// 「这条连接被路由到了哪个节点」(info) 与「拨号失败」(warning)。纯函数，不碰 IO。
// 失败行只带分组名、不带节点（mihomo 打印最外层代理名），节点归属由 cursorNodeEvidenceCore 按时间桶推断，这里不猜。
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

export type CursorLogEvent = RouteEvent | FailureEvent

/** 目标可能是 CNAME 展开后的 `api2.cursor.sh.cdn.cloudflare.net`，所以标记后允许再跟 `.`。 */
const CURSOR_HOST = new RegExp(
  `(?:^|\\.)(?:${CURSOR_RULE_HOST_MARKERS.map((marker) => marker.replaceAll('.', '\\.')).join('|')})(?:\\.|$)`
)

const LOCAL_NETWORK_FAILURE = /network is unreachable|no route to host|network is down/i

/** `[TCP] <源>(<进程>) --> <主机>:<端口> match <规则> using <最外层分组>[<节点>]`，进程名与规则里可以有空格和括号。 */
const ROUTE_LINE =
  /^time="([^"]+)" level=info msg="\[TCP\] .* --> ([^\s:]+):\d+ match .* using ([^[]+)\[(.+)\]"$/

/** `[TCP] dial <最外层分组> (match <规则>) <源>(<进程>) --> <主机>:<端口> error: …` */
const FAILURE_LINE =
  /^time="([^"]+)" level=warning msg="\[TCP\] dial (.+?) \(match .*?\) (\d{1,3}(?:\.\d{1,3}){3}:\d+)\(.*\) --> ([^\s:]+):\d+ error: /

export function parseCursorLogLine(line: string): CursorLogEvent | undefined {
  // 绝大多数行与 Cursor 无关，先用廉价的子串判断挡掉，免得对整份日志逐行跑正则
  if (!line.includes('cursor') || !line.includes('[TCP]')) {
    return undefined
  }

  const route = ROUTE_LINE.exec(line)
  if (route) {
    const [, time, host, group, leaf] = route
    const atMs = Date.parse(time)
    return CURSOR_HOST.test(host) && !Number.isNaN(atMs)
      ? { kind: 'route', atMs, group, leaf }
      : undefined
  }

  const failure = FAILURE_LINE.exec(line)
  if (failure) {
    const [, time, group, source, host] = failure
    const atMs = Date.parse(time)
    if (!CURSOR_HOST.test(host) || Number.isNaN(atMs) || LOCAL_NETWORK_FAILURE.test(line)) {
      return undefined
    }
    return { kind: 'failure', atMs, group, connection: `${source}>${host}` }
  }
  return undefined
}
