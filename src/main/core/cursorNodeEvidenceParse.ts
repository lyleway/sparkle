// [INPUT] cursorClientLogParse::ClientDisconnectEvent/ClientTurnStartEvent/ClientLogParseOptions/MoltenLogParseOptions/parseCursorClientTurnStartLine/parseCursorClientLogLine/extractMoltenDaemonLogPaths/parseCursorMoltenLogLine (POS: Cursor 客户端与 Molten 日志纯解析子模块) ·
//         cursorRuleInjection::isCursorTrafficHost (POS: Cursor 域名判定唯一出处) ·
//         proxyTransportOutageCore::extractProxyDialErrorNode/parseProxyTransportDialError/ProxyEndpointIndex/ProxyTransportDialObservation (POS: 全系统代理端点精准归因与传输层建连失败解析) ·
//         tcpDialFailureCore::isLocalNetworkFailure/isLocalIpv4NetworkDown/isNonNodeDialFailure (POS: 本机断网、IPv4 断网与非节点失败判定唯一出处)
// [OUTPUT] RouteEvent · FailureEvent · TransportDialFailureEvent · HeadTimeoutEvent · StartupEvent · LocalNetworkDownEvent · ClientDisconnectEvent · ClientTurnStartEvent · ClientLogParseOptions · MoltenLogParseOptions · PoolPinEvent · PoolEvictionEvent · PoolDeadEvictionEvent · PoolDisconnectDiagEvent · CursorLogEvent · parseCursorLogLine · parseCursorClientTurnStartLine · parseCursorClientLogLine · parseCursorMoltenLogLine · extractMoltenDaemonLogPaths · parseCursorAppLogLine
// [POS] 节点稳定度台账的日志解析入口：解析 mihomo 核心日志（Cursor 路由/端点优先归因的拨号失败/全系统代理传输层失败/`https://www.gstatic.com/generate_204` 与 `https://api2.cursor.sh` 二次响应体检超时/本机 IPv4 断网/内核启动）与 Sparkle `app-*.log` 稳定池钉住/强换/3 轮探活死亡踢出/孤立断连实测诊断记录，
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
import {
  EMPTY_PROXY_ENDPOINT_INDEX,
  extractProxyDialErrorNode,
  parseProxyTransportDialError,
  type ProxyEndpointIndex,
  type ProxyTransportDialObservation
} from './proxyTransportOutageCore'
import {
  isLocalIpv4NetworkDown,
  isLocalNetworkFailure,
  isNonNodeDialFailure
} from './tcpDialFailureCore'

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
  /** 从 `error:` 代理端点精确反查到的订阅原名（命中时优先于 `lastRoute[group]`，避免切节点后 1 秒滞后超时误挂新节点）。 */
  readonly exactNode?: string
  /** 若该条失败同时属于明确的代理传输层建连不可达，附带解析后的观测供宕机波段追踪器复用。 */
  readonly transportObservation?: ProxyTransportDialObservation
}

/** 非 Cursor 分组的代理传输层建连不可达告警（不计入 Cursor 拨号分母，仅用于全系统节点宕机波段聚类）。 */
export interface TransportDialFailureEvent {
  readonly kind: 'transport-dial-failure'
  readonly atMs: number
  readonly observation: ProxyTransportDialObservation
}

/** mihomo 内核定期健康检查二次响应超时告警（`failed to get the second response`）：用于识别长期高频超时抖动的低质节点。 */
export interface HeadTimeoutEvent {
  readonly kind: 'head-timeout'
  readonly atMs: number
  readonly node: string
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

/** 稳定池连续多轮探活确认死亡被踢出池（跨 ≥ 10 分钟彻底失联且池内有活节点）：直接记入 `outageEpisodes`。 */
export interface PoolDeadEvictionEvent {
  readonly kind: 'pool-dead-eviction'
  readonly atMs: number
  readonly nodes: readonly string[]
}

/** 稳定池孤立单次断连的 1-shot 双探针实测诊断结果：当 `nodeAlive=true` 或 `peerAlive=false` 时证明非单节点故障，离线台账据此免责回滚。 */
export interface PoolDisconnectDiagEvent {
  readonly kind: 'pool-disconnect-diag'
  readonly atMs: number
  readonly node: string
  readonly group?: string
  readonly nodeAlive: boolean
  readonly peerAlive?: boolean
}

export type CursorLogEvent =
  | RouteEvent
  | FailureEvent
  | TransportDialFailureEvent
  | HeadTimeoutEvent
  | StartupEvent
  | LocalNetworkDownEvent
  | ClientDisconnectEvent
  | PoolPinEvent
  | PoolEvictionEvent
  | PoolDeadEvictionEvent
  | PoolDisconnectDiagEvent

const LOG_TIME_PREFIX = /^time="([^"]+)" /
const HEAD_TIMEOUT_LINE =
  /^time="([^"]+)" level=error msg="(.+?) failed to get the second response from https?:\/\/(?:www\.gstatic\.com\/generate_204|api2\.cursor\.sh)\b/
/** 内核启动 / 配置初始加载标记：启动后 60 秒宽限窗内的拨号失败属于重启或装包冲击，不记到节点头上。 */
const STARTUP_LINE =
  /^time="([^"]+)" level=info msg="(?:Start initial compatible provider |RESTful API listening at:)/
/** `[TCP] <源>(<进程>) --> <主机>:<端口> match <规则> using <最外层分组>[<节点>]`，进程名与规则里可以有空格和括号。 */
const ROUTE_LINE =
  /^time="([^"]+)" level=info msg="\[TCP\] .* --> ([^\s:]+):\d+ match .* using ([^[]+)\[(.+)\]"$/
/** `[TCP] dial <最外层分组> (match <规则>) <源>[(<进程>)] --> <主机>:<端口> error: <错误>` */
const FAILURE_LINE =
  /^time="([^"]+)" level=warning msg="\[TCP\] dial (.+?) \(match .*?\) (\d{1,3}(?:\.\d{1,3}){3}:\d+)(?:\(.*\))? --> ([^\s:]+):(\d+) error: (.+)"$/

export function parseCursorLogLine(
  line: string,
  endpointIndex?: ProxyEndpointIndex
): CursorLogEvent | undefined {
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

  if (line.includes('failed to get the second response') && !line.includes('context canceled')) {
    const headTimeout = HEAD_TIMEOUT_LINE.exec(line)
    if (!headTimeout) {
      return undefined
    }
    const atMs = Date.parse(headTimeout[1])
    const node = headTimeout[2].trim()
    return !Number.isNaN(atMs) && node.length > 0
      ? { kind: 'head-timeout', atMs, node }
      : undefined
  }

  if (!line.includes('[TCP]')) {
    return undefined
  }

  if (line.includes('level=info')) {
    // 96%+ 的普通非 Cursor 路由行在一次 O(1) 子串检查即挡掉，零正则开销且绝不污染 Cursor 成功样本分母
    if (!line.includes('cursor')) {
      return undefined
    }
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
  const index = endpointIndex ?? EMPTY_PROXY_ENDPOINT_INDEX
  const failure = FAILURE_LINE.exec(line)
  if (failure) {
    const [, time, group, source, host, dstPortStr, errText] = failure
    const atMs = Date.parse(time)
    if (Number.isNaN(atMs) || isLocalNetworkFailure(line) || isNonNodeDialFailure(line)) {
      return undefined
    }
    if (isCursorTrafficHost(host)) {
      const exactNode = extractProxyDialErrorNode(errText, host, Number(dstPortStr), endpointIndex)
      const transportObservation = endpointIndex
        ? parseProxyTransportDialError(line, index)
        : undefined
      return {
        kind: 'failure',
        atMs,
        group,
        connection: `${source}>${host}`,
        ...(exactNode ? { exactNode } : {}),
        ...(transportObservation ? { transportObservation } : {})
      }
    }
  }

  if (!endpointIndex) {
    return undefined
  }
  const observation = parseProxyTransportDialError(line, index)
  return observation
    ? { kind: 'transport-dial-failure', atMs: observation.atMs, observation }
    : undefined
}

const APP_POOL_LINE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+\[CursorStablePool\]:\s+(?:\[([^\]]+)\]\s+)?(.*)$/
const CONFIRMED_DEAD_EVICTION = /^pin lost on (.+?), confirmed dead;(?: switched to (.+))?/
const COOLDOWN_LEFT_EVICTION = /^pinned (.+?) \(left (.+)\)$/
const DIAL_BURST_SWITCH_EVICTION = /^dial-burst switch (.+?) -> (.+) \(dial-burst, count=\d+\)$/
const DEGRADED_SWITCH_EVICTION = /^degraded switch (.+?) -> (.+) \([^()]+, count=\d+\)$/
const REBALANCED_PIN =
  /^rebalanced (.+?) -> (.+) \((?:avoid shared node|evacuate degraded node|prefer tcp over udp)\)$/
const JITTER_SWITCH_PIN = /^switched (.+?) -> (.+) \(cross-group jitter; short quarantine\)$/
const DEAD_STRIKE_EVICTION = /^evicted (.+) \(judged dead for \d+ consecutive rounds\)$/
const DISCONNECT_DIAG = /^disconnect diag on (.+?): node=(alive|failed) peer=(alive|failed|none)$/
const PLAIN_PIN = /^pinned (.+)$/

/** 解析 Sparkle `app-*.log` 中的稳定池钉住起算、强制换出、3 轮连死踢出与孤立断连诊断事件（兼容单组旧行与 `[<group>]` 多组行），纯只读重放不额外写盘。 */
export function parseCursorAppLogLine(
  line: string
): PoolPinEvent | PoolEvictionEvent | PoolDeadEvictionEvent | PoolDisconnectDiagEvent | undefined {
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
  const rebalanced = REBALANCED_PIN.exec(body) ?? JITTER_SWITCH_PIN.exec(body)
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
  const deadEvict = DEAD_STRIKE_EVICTION.exec(body)
  if (deadEvict) {
    const nodes = deadEvict[1]
      .split(', ')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
    return nodes.length > 0 ? { kind: 'pool-dead-eviction', atMs, nodes } : undefined
  }
  const diag = DISCONNECT_DIAG.exec(body)
  if (diag) {
    const node = diag[1].trim()
    if (!node) {
      return undefined
    }
    const peerRaw = diag[3]
    return {
      kind: 'pool-disconnect-diag',
      atMs,
      node,
      ...groupField,
      nodeAlive: diag[2] === 'alive',
      ...(peerRaw === 'none' ? {} : { peerAlive: peerRaw === 'alive' })
    }
  }
  const plainPin = PLAIN_PIN.exec(body)?.[1]?.trim()
  return plainPin ? { kind: 'pool-pin', atMs, node: plainPin, ...groupField } : undefined
}
