// [INPUT] cursorClientLogParse::ClientDisconnectEvent/ClientTurnStartEvent/ClientLogParseOptions/MoltenLogParseOptions/parseCursorClientTurnStartLine/parseCursorClientLogLine/extractMoltenDaemonLogPaths/parseCursorMoltenLogLine (POS: Cursor 客户端与 Molten 日志纯解析子模块) ·
//         cursorRuleInjection::isCursorTrafficHost (POS: Cursor 域名判定唯一出处) ·
//         tcpDialFailureCore::isLocalNetworkFailure/isLocalIpv4NetworkDown (POS: 本机断网与 IPv4 断网判定唯一出处)
// [OUTPUT] RouteEvent · FailureEvent · StartupEvent · LocalNetworkDownEvent · ClientDisconnectEvent · ClientTurnStartEvent · ClientLogParseOptions · MoltenLogParseOptions · PoolPinEvent · PoolEvictionEvent · CursorLogEvent · parseCursorLogLine · parseCursorClientTurnStartLine · parseCursorClientLogLine · parseCursorMoltenLogLine · extractMoltenDaemonLogPaths · parseCursorAppLogLine
// [POS] 节点稳定度台账的日志解析入口：解析 mihomo 核心日志（路由/拨号失败/本机 IPv4 断网/内核启动）与 Sparkle `app-*.log` 稳定池钉住/强换记录，
//       并统一转出 `cursorClientLogParse` 的 Cursor 客户端与 Molten 引擎断连/起始时刻解析函数。纯函数，不碰 IO。

import {
  extractMoltenDaemonLogPaths,
  parseCursorClientLogLine,
  parseCursorClientTurnStartLine,
  parseCursorMoltenLogLine,
  type ClientDisconnectEvent,
  type ClientLogParseOptions,
  type ClientTurnStartEvent,
  type MoltenLogParseOptions
} from './cursorClientLogParse'
import { isCursorTrafficHost } from './cursorRuleInjection'
import { isLocalIpv4NetworkDown, isLocalNetworkFailure } from './tcpDialFailureCore'

export {
  extractMoltenDaemonLogPaths,
  parseCursorClientLogLine,
  parseCursorClientTurnStartLine,
  parseCursorMoltenLogLine,
  type ClientDisconnectEvent,
  type ClientLogParseOptions,
  type ClientTurnStartEvent,
  type MoltenLogParseOptions
}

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

const LOG_TIME_PREFIX = /^time="([^"]+)" /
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

  if (line.includes('level=warning') && isLocalIpv4NetworkDown(line)) {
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
    return isCursorTrafficHost(host) && !Number.isNaN(atMs)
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
  if (!isCursorTrafficHost(host) || Number.isNaN(atMs) || isLocalNetworkFailure(line)) {
    return undefined
  }
  return { kind: 'failure', atMs, group, connection: `${source}>${host}` }
}

const APP_POOL_LINE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+\[CursorStablePool\]:\s+(?:\[([^\]]+)\]\s+)?(.*)$/
const CONFIRMED_DEAD_EVICTION = /^pin lost on (.+?), confirmed dead;(?: switched to (.+))?/
const COOLDOWN_LEFT_EVICTION = /^pinned (.+?) \(left (.+)\)$/
const DIAL_BURST_SWITCH_EVICTION = /^dial-burst switch (.+?) -> (.+) \(dial-burst, count=\d+\)$/
const DEGRADED_SWITCH_EVICTION = /^degraded switch (.+?) -> (.+) \([^()]+, count=\d+\)$/
const REBALANCED_PIN = /^rebalanced (.+?) -> (.+) \((?:avoid shared node|evacuate degraded node)\)$/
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
