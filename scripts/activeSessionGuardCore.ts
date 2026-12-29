// [INPUT] cursor-usage-monitor `/api/state` JSON snapshot · two mihomo `/connections` JSON snapshots sampled ~1s apart
// [OUTPUT] ACTIVE_SESSION_AI_MIN_DELTA_BYTES · ACTIVE_SESSION_BULK_DELTA_BYTES · RunningMonitorSession · MihomoConnectionRecord · MihomoConnectionsSnapshot · ActiveConnectionSample · ActiveSessionGateResult · findRunningMonitorSessions · findActiveStreamingConnections · evaluateActiveSessionGate
// [POS] 升级/安装前「运行会话硬门禁」的纯决策层（零 IO、零时钟）：
//       1) 精确捕获 Cursor running 会话（ownOutcome.kind === "running"）；
//       2) 对比 1s 双采样字节增量，仅拦截字节增长达到流式底噪门槛（>=2 KB/s）的 AI/IDE 活跃流或大流量传输（>=64 KB/s），
//          放行空闲 HTTP/2 / WebSocket keepalive 心跳、遥测（play.googleapis.com）与本机回环/后台探针连接，避免误报。

/** AI/IDE 连接在双采样（~1s）内字节增量至少达到 2 KiB 才视为真实活跃流，过滤 28B–1.2KB 空闲 WebSocket/HTTP2 keepalive 心跳误报。 */
export const ACTIVE_SESSION_AI_MIN_DELTA_BYTES = 2 * 1024

/** 任意非回环连接在双采样（~1s）内字节增量达到 64 KB 即视为活跃传输，禁止静默停核打断。 */
export const ACTIVE_SESSION_BULK_DELTA_BYTES = 64 * 1024

const AI_HOST_PATTERN =
  /(?:cursor\.sh|cursorapi\.com|anthropic\.com|claude\.ai|openai\.com|chatgpt\.com|googleapis\.com|generativelanguage|githubcopilot\.com|copilot-proxy)/i
const AI_PROCESS_PATTERN = /(?:^|\b)(?:cursor|agy|antigravity|claude|codex)(?:\b|$)/i
const LOOPBACK_OR_NOISE_HOST =
  /^(?:127\.0\.0\.1|localhost|::1|\[::1\]|gstatic\.com|www\.gstatic\.com|myip\.ipip\.net|play\.googleapis\.com)$/i
const SPARKLE_PROBE_RULE = /^__sparkle.*__$/i

export interface RunningMonitorSession {
  readonly client: string
  readonly conversationShort: string
  readonly proxyNode: string
}

export interface MihomoConnectionMetadata {
  readonly host?: string
  readonly sniffHost?: string
  readonly destinationIP?: string
  readonly process?: string
  readonly processPath?: string
}

export interface MihomoConnectionRecord {
  readonly id?: string
  readonly upload?: number
  readonly download?: number
  readonly rule?: string
  readonly rulePayload?: string
  readonly chains?: readonly string[]
  readonly metadata?: MihomoConnectionMetadata
}

export interface MihomoConnectionsSnapshot {
  readonly connections?: readonly MihomoConnectionRecord[]
}

export interface ActiveConnectionSample {
  readonly id: string
  readonly process: string
  readonly host: string
  readonly deltaBytes: number
  readonly reason: 'ai-stream' | 'ai-process' | 'bulk-transfer'
}

export interface ActiveSessionGateResult {
  readonly allowed: boolean
  readonly forced: boolean
  readonly reasons: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function finiteBytes(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function totalBytes(conn: MihomoConnectionRecord): number {
  return finiteBytes(conn.upload) + finiteBytes(conn.download)
}

function displayHost(conn: MihomoConnectionRecord): string {
  const meta = conn.metadata
  return (meta?.host || meta?.sniffHost || meta?.destinationIP || '').trim()
}

function displayProcess(conn: MihomoConnectionRecord): string {
  const meta = conn.metadata
  return (meta?.process || meta?.processPath || '').trim()
}

function isIgnoredConnection(conn: MihomoConnectionRecord, host: string): boolean {
  if (host && LOOPBACK_OR_NOISE_HOST.test(host)) {
    return true
  }
  const chains = conn.chains ?? []
  if (chains.some((name) => SPARKLE_PROBE_RULE.test(name))) {
    return true
  }
  return SPARKLE_PROBE_RULE.test(conn.rulePayload ?? '')
}

/** 提取 `cursor-usage-monitor /api/state` 中仍处于 `ownOutcome.kind === "running"` 的会话。 */
export function findRunningMonitorSessions(stateJson: unknown): RunningMonitorSession[] {
  if (!isRecord(stateJson) || !isRecord(stateJson.snapshot)) {
    return []
  }
  const byId = stateJson.snapshot.attributionByStableId
  if (!isRecord(byId)) {
    return []
  }
  const running: RunningMonitorSession[] = []
  for (const raw of Object.values(byId)) {
    if (!isRecord(raw) || !isRecord(raw.ownOutcome) || raw.ownOutcome.kind !== 'running') {
      continue
    }
    const client = typeof raw.client === 'string' && raw.client.trim() ? raw.client.trim() : 'Cursor'
    const convId =
      isRecord(raw.conversation) && typeof raw.conversation.id === 'string'
        ? raw.conversation.id.trim()
        : ''
    const proxyNode = typeof raw.proxyNode === 'string' ? raw.proxyNode.trim() : ''
    running.push({
      client,
      conversationShort: convId ? convId.slice(0, 8) : '-',
      proxyNode: proxyNode || '-'
    })
  }
  return running
}

/**
 * 对比间隔 ~1s 的两次 mihomo `/connections` 快照，返回真实增长的活跃 AI/IDE 流（>=2 KB/s）或大流量传输（>=64 KB/s）。
 * 空闲 HTTP/2 / WebSocket keepalive 心跳（<2 KB/s）、遥测与本机探针一律放行。
 */
export function findActiveStreamingConnections(
  first: MihomoConnectionsSnapshot | undefined,
  second: MihomoConnectionsSnapshot | undefined,
  bulkThresholdBytes: number = ACTIVE_SESSION_BULK_DELTA_BYTES,
  aiMinDeltaBytes: number = ACTIVE_SESSION_AI_MIN_DELTA_BYTES
): ActiveConnectionSample[] {
  const prevBytes = new Map<string, number>()
  for (const conn of first?.connections ?? []) {
    if (typeof conn.id === 'string' && conn.id) {
      prevBytes.set(conn.id, totalBytes(conn))
    }
  }
  const active: ActiveConnectionSample[] = []
  for (const conn of second?.connections ?? []) {
    if (typeof conn.id !== 'string' || !conn.id) {
      continue
    }
    const host = displayHost(conn)
    if (isIgnoredConnection(conn, host)) {
      continue
    }
    const nowTotal = totalBytes(conn)
    const before = prevBytes.get(conn.id)
    const deltaBytes = before === undefined ? nowTotal : Math.max(0, nowTotal - before)
    if (deltaBytes <= 0) {
      continue
    }
    const process = displayProcess(conn)
    if (deltaBytes >= aiMinDeltaBytes && host && AI_HOST_PATTERN.test(host)) {
      active.push({ id: conn.id, process: process || '-', host, deltaBytes, reason: 'ai-stream' })
    } else if (deltaBytes >= aiMinDeltaBytes && process && AI_PROCESS_PATTERN.test(process)) {
      active.push({ id: conn.id, process, host: host || '-', deltaBytes, reason: 'ai-process' })
    } else if (deltaBytes >= bulkThresholdBytes) {
      active.push({ id: conn.id, process: process || '-', host: host || '-', deltaBytes, reason: 'bulk-transfer' })
    }
  }
  return active.sort((a, b) => b.deltaBytes - a.deltaBytes)
}

/** 汇总双源门禁结论：`force` 显式放行，否则任一运行会话或活跃流均拒绝执行。 */
export function evaluateActiveSessionGate(input: {
  readonly force: boolean
  readonly runningSessions: readonly RunningMonitorSession[]
  readonly activeConnections: readonly ActiveConnectionSample[]
}): ActiveSessionGateResult {
  if (input.force) {
    return { allowed: true, forced: true, reasons: [] }
  }
  const reasons: string[] = []
  for (const s of input.runningSessions) {
    reasons.push(`monitor running: ${s.client} conv=${s.conversationShort} node=${s.proxyNode}`)
  }
  for (const c of input.activeConnections.slice(0, 8)) {
    reasons.push(`${c.reason}: ${c.process} -> ${c.host} (+${c.deltaBytes}B)`)
  }
  if (input.activeConnections.length > 8) {
    reasons.push(`...and ${input.activeConnections.length - 8} more active connection(s)`)
  }
  return { allowed: reasons.length === 0, forced: false, reasons }
}
