// [INPUT] 无外部模块依赖（仅用 node:path；Cursor 客户端与 Molten 日志纯解析函数与隔离家目录候选构造）
// [OUTPUT] ClientDisconnectEvent · ClientTurnStartEvent · ClientLogParseOptions · MoltenLogParseOptions · parseCursorClientTurnStartLine · parseCursorClientLogLine · extractMoltenDaemonLogPaths · parseCursorMoltenLogLine · parseCursorMoltenCorroborationAtMs · isolatedCursorDaemonLogCandidates
// [POS] Cursor 客户端日志（`Cursor Agent Host.*.log`、`agent-host-daemon/daemon.log` 与 `molten/logs/molten.log*`）的纯解析子模块（由 `cursorNodeEvidenceParse` 统一转出）：
//       解析真实传输断连、`Selected Agent Host turn runtime` 起始时刻、Molten `duration_ms - pre_network_ms`、`spawned agent-host-daemon` 路径、
//       Molten 引擎后台流并发掉线佐证时刻（仅用于实时单轮黑洞止损，不计入离线台账），以及按实例目录直探隔离家目录 `daemon.log` 的兜底候选路径。

import path from 'node:path'

/** Cursor 客户端真实传输断连（socket_reset / stallAborted）：用于捕捉拨号成功但数据面静默断流的节点。 */
export interface ClientDisconnectEvent {
  readonly kind: 'client-disconnect'
  readonly atMs: number
  /** 由客户端应用数据目录解析出的所属 Cursor 专用组（可选，缺省回退活跃专用组）。 */
  readonly group?: string
  /** 业务请求唯一标识（可选）：跨 `daemon.log` 与 `molten.log` 对同一断流去重。 */
  readonly requestId?: string
  /** 底层连接或请求建立时间戳（毫秒，可选）：用于把无损切组后滞留老连接的断流归回原建连节点，杜绝嫁祸新节点。 */
  readonly bornAtMs?: number
}

/** Cursor 客户端单轮请求启动记录（`Selected Agent Host turn runtime`），供无 `h2-close-diag` 时同样可溯源连接出生时刻。 */
export interface ClientTurnStartEvent {
  readonly requestId: string
  readonly atMs: number
}

/** 可选客户端日志解析参数：为非 stall `connectCode="Canceled"` 提供协议层强拆佐证，并为断连补齐连接出生时刻。 */
export interface ClientLogParseOptions {
  /** 仅当同客户端在该时刻存在未见 `GOAWAY` 的活跃 TCP FIN 强拆（且无 `GOAWAY` 冲突）时返回真值或含 `bornAtMs` 的对象。 */
  readonly confirmCanceledAbruptFin?: (
    atMs: number
  ) => boolean | { readonly bornAtMs?: number } | undefined
  /** 可选连接/请求出生时刻解析回调（供实时快路径与离线台账接入 `h2-close-diag` 与 `turnStarts`）。 */
  readonly resolveBornAtMs?: (atMs: number, requestId?: string) => number | undefined
}

/** 可选 Molten 日志解析参数：补充协议层 `h2-close-diag` 的真实 H2 连接出生时刻（覆盖复用旧连接）。 */
export interface MoltenLogParseOptions {
  readonly resolveBornAtMs?: (atMs: number, requestId?: string) => number | undefined
}

/** Cursor 客户端日志里的本机无路由/网卡断开/本机 DNS 失败：非代理节点故障，不计入节点台账。 */
const LOCAL_CLIENT_NETWORK_FAILURE =
  /"code":"(?:EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN)"/i
/** 远端 TLS 对端（Cloudflare / Cursor 服务端）在存活 H2 会话上发出的单流关闭/重置：非代理节点故障，严禁误记。 */
const SERVER_STREAM_RESET_FAILURE =
  /ERR_HTTP2_STREAM_ERROR|NGHTTP2_INTERNAL_ERROR|NGHTTP2_REFUSED_STREAM|ERR_STREAM_PREMATURE_CLOSE/i
/** Cursor 客户端日志行头本地时间戳：`2026-12-14 17:10:54.892 [warning] …` */
const CLIENT_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s/
/** Cursor 3.34+ Molten / `agent-host-daemon` 日志行头 UTC ISO 时间戳：`2026-12-16T08:16:20.705Z …` */
const MOLTEN_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s/
const MOLTEN_DAEMON_LOG_PATH = /spawned agent-host-daemon\b[^\n]*\blog=([^\s]+)/g
const CLIENT_REQUEST_ID = /\brequestId=([0-9a-f-]{8,})\b|"request_?id":"([0-9a-f-]{8,})"/i
const TURN_GENERATION_UUID = /"generationUUID":"([0-9a-f-]{8,})"/i
const MOLTEN_DURATION_MS = /"duration_ms":\s*"?(\d+(?:\.\d+)?)"?/
const MOLTEN_PRE_NETWORK_MS = /"pre_network_ms":\s*"?(\d+(?:\.\d+)?)"?/
const MAX_CONNECTION_AGE_MS = 7 * 24 * 60 * 60_000

function extractClientRequestId(line: string): string | undefined {
  const match = CLIENT_REQUEST_ID.exec(line)
  return match?.[1] ?? match?.[2]
}

function pickEarlierBornAtMs(
  atMs: number,
  a: number | undefined,
  b: number | undefined
): number | undefined {
  const valid = (ts: number | undefined): number | undefined =>
    ts !== undefined && Number.isFinite(ts) && ts <= atMs && atMs - ts <= MAX_CONNECTION_AGE_MS
      ? ts
      : undefined
  const va = valid(a)
  const vb = valid(b)
  if (va !== undefined && vb !== undefined) {
    return Math.min(va, vb)
  }
  return va ?? vb
}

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

/** 解析 `Selected Agent Host turn runtime` 行提取 `generationUUID`（即 `requestId`）与启动时刻。 */
export function parseCursorClientTurnStartLine(line: string): ClientTurnStartEvent | undefined {
  if (!line.includes('Selected Agent Host turn runtime')) {
    return undefined
  }
  const match = TURN_GENERATION_UUID.exec(line)
  if (!match) {
    return undefined
  }
  const atMs = parseClientTimestampMs(line)
  return atMs === undefined ? undefined : { requestId: match[1], atMs }
}

/**
 * 解析 `Cursor Agent Host.*.log` 与 Cursor 3.34+ `agent-host-daemon/daemon.log` 中的真实传输断连事件。
 * 非 stall 的 `"connectCode":"Canceled"` 默认排除，仅当具备 `requestId` 且通过 `options.confirmCanceledAbruptFin(atMs)` 佐证时放行代理强拆。
 */
export function parseCursorClientLogLine(
  line: string,
  options?: ClientLogParseOptions
): ClientDisconnectEvent | undefined {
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
  const isNonStallCanceled = !isStall && line.includes('"connectCode":"Canceled"')
  if (isNonStallCanceled && !options?.confirmCanceledAbruptFin) {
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
  if (atMs === undefined) {
    return undefined
  }
  const requestId = extractClientRequestId(line)
  let abruptBornAtMs: number | undefined
  if (isNonStallCanceled) {
    if (!requestId) {
      return undefined
    }
    const confirmed = options?.confirmCanceledAbruptFin?.(atMs)
    if (!confirmed) {
      return undefined
    }
    if (typeof confirmed === 'object') {
      abruptBornAtMs = confirmed.bornAtMs
    }
  }
  const bornAtMs = pickEarlierBornAtMs(
    atMs,
    abruptBornAtMs,
    options?.resolveBornAtMs?.(atMs, requestId)
  )
  return {
    kind: 'client-disconnect',
    atMs,
    ...(requestId ? { requestId } : {}),
    ...(bornAtMs !== undefined ? { bornAtMs } : {})
  }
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
 * 仅认 `transport_error="timeout"|"reset"`，并按 `duration_ms - pre_network_ms` 与可选 `h2-close-diag` 补齐 `bornAtMs`。
 */
export function parseCursorMoltenLogLine(
  line: string,
  options?: MoltenLogParseOptions
): ClientDisconnectEvent | undefined {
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
  if (Number.isNaN(atMs)) {
    return undefined
  }
  const requestId = extractClientRequestId(line)
  const durationMatch = MOLTEN_DURATION_MS.exec(line)
  let moltenBornAtMs: number | undefined
  if (durationMatch) {
    const durationMs = Number(durationMatch[1])
    if (Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= MAX_CONNECTION_AGE_MS) {
      const preNetMatch = MOLTEN_PRE_NETWORK_MS.exec(line)
      const preNetMs = preNetMatch ? Number(preNetMatch[1]) : 0
      const activeMs =
        Number.isFinite(preNetMs) && preNetMs >= 0 && preNetMs <= durationMs
          ? durationMs - preNetMs
          : durationMs
      moltenBornAtMs = Math.round(atMs - activeMs)
    }
  }
  const bornAtMs = pickEarlierBornAtMs(
    atMs,
    moltenBornAtMs,
    options?.resolveBornAtMs?.(atMs, requestId)
  )
  return {
    kind: 'client-disconnect',
    atMs,
    ...(requestId ? { requestId } : {}),
    ...(bornAtMs !== undefined ? { bornAtMs } : {})
  }
}

const MOLTEN_CORROBORATION_LOCAL_ERR =
  /\b(?:EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN)\b/i
const MOLTEN_CLOUD_UPDATES_TRANSPORT_CUT =
  /(?:PING timed out|ECONNRESET|before secure TLS connection|ETIMEDOUT|Premature close)/i
const MOLTEN_RETRYING_TRANSPORT_CUT =
  /(?:before secure TLS connection|ECONNRESET|ETIMEDOUT|PING timed out)/i

/**
 * 解析 Molten 引擎后台同步流或 TLS 建连重试的并发传输掉线时刻：
 * 仅作实时单轮黑洞守卫的同节点佐证信号（不产出 `client-disconnect`，绝不膨胀离线台账实损计数）。
 */
export function parseCursorMoltenCorroborationAtMs(line: string): number | undefined {
  const isCloudUpdatesDrop =
    line.includes('cloud updates stream ended:') && MOLTEN_CLOUD_UPDATES_TRANSPORT_CUT.test(line)
  const isRetryingDrop =
    line.includes('[engine] retrying ') && MOLTEN_RETRYING_TRANSPORT_CUT.test(line)
  if (!isCloudUpdatesDrop && !isRetryingDrop) {
    return undefined
  }
  if (MOLTEN_CORROBORATION_LOCAL_ERR.test(line)) {
    return undefined
  }
  const match = MOLTEN_TIMESTAMP.exec(line)
  if (!match) {
    return undefined
  }
  const atMs = Date.parse(match[1])
  return Number.isNaN(atMs) ? undefined : atMs
}

/**
 * 根据 Cursor 应用数据目录名返回其隔离启动家目录下已知的 `agent-host-daemon/daemon.log` 候选路径：
 * 当 `molten.log*` 已轮转掉早期 `spawned agent-host-daemon` 行时，仍能无盲区直探存活的 `daemon.log`。
 */
export function isolatedCursorDaemonLogCandidates(appDir: string, userHomeDir: string): string[] {
  if (!userHomeDir) {
    return []
  }
  let homes: string[]
  if (/cursor3/i.test(appDir)) {
    homes = [path.join(userHomeDir, '.cursor3')]
  } else if (/cursor-latest/i.test(appDir)) {
    homes = [path.join(userHomeDir, '.cursor-latest')]
  } else if (/cursor-zhu/i.test(appDir)) {
    homes = [path.join(userHomeDir, '.cursor-zhu')]
  } else if (appDir === 'Cursor') {
    homes = [userHomeDir]
  } else {
    return []
  }
  const candidates: string[] = []
  for (const home of homes) {
    candidates.push(
      path.join(home, '.cursor', 'agent-host-daemon', 'daemon.log'),
      path.join(home, '.grok', 'agent-host-daemon', 'daemon.log')
    )
  }
  return candidates
}
