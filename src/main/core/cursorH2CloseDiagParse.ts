// [INPUT] cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_LATEST_DEDICATED_GROUP_NAME/CURSOR_3_DEDICATED_GROUP_NAME/CursorDedicatedGroupName (POS: Sparkle 分组命名唯一出处)
// [OUTPUT] H2_DIAG_MAX_AGE_MS · CursorH2CloseDiagEvent · CursorH2AbruptFinMatch · CursorH2CloseDiagIndex · RawDiagRecord · ConnectionAgeRecord · GoawayRecord · DeferredGoawayCloseRecord · RstRecord · H2SessionCollapseRecord · groupFromCursorH2Home · parseRawH2DiagLine · sameProcess · lowerBoundTs
// [POS] HTTP/2 关流诊断（P14 `h2-close-diag.jsonl`）行级解析与基础数据结构子模块（零 IO、零时钟），
//       由 `cursorH2CloseDiagCore` 复用以保持索引查询与多会话塌方判定核心精简可读。

import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'

/** 连接存活时长合法上限（7 天）：过滤损坏或异常时钟导致的极端 `ageMs`。 */
export const H2_DIAG_MAX_AGE_MS = 7 * 24 * 60 * 60_000

export interface CursorH2CloseDiagEvent {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly kind: 'goaway' | 'abrupt_fin'
  readonly pid?: number
  readonly bornAtMs?: number
  /** 对 `abrupt_fin`：`true` 表示配套 `stream_rst` 已收到过服务端响应，`false` 表示全部配套流均无响应（DarkWake 后台连接）。 */
  hasResponse?: boolean
}

export interface CursorH2AbruptFinMatch {
  readonly bornAtMs?: number
}

export interface CursorH2CloseDiagIndex {
  readonly events: readonly CursorH2CloseDiagEvent[]
  /** 匹配 `(group, atMs)` 附近 `[-3500ms, +250ms]` 无 `GOAWAY` 冲突的活跃 TCP FIN 强拆并返回其连接出生时刻。 */
  readonly matchAbruptFinAt: (
    group: CursorDedicatedGroupName,
    atMs: number
  ) => CursorH2AbruptFinMatch | undefined
  /** 判断 `(group, atMs)` 附近是否存在明确且无 `GOAWAY` 冲突的活跃 TCP FIN 强拆。 */
  readonly isAbruptFinAt: (group: CursorDedicatedGroupName, atMs: number) => boolean
  /** 为任意已放行的非 `GOAWAY` 客户端断连查询最近一条协议层关流记录的 TCP/H2 连接出生时刻（`ts - ageMs`）。 */
  readonly findConnectionBornAt: (
    group: CursorDedicatedGroupName,
    atMs: number
  ) => number | undefined
  /**
   * 判定 `(group, atMs)` 附近 ±15s 是否发生单组 ≥2 条独立 HTTP/2 会话连环塌方（`session_error` 非 `GOAWAY` 或长寿 `abrupt_fin`），
   * 且 ±30s 内无任何其他 Cursor 专用组同步塌方（防跨节点出口抖动误报）。
   */
  readonly hasMultiSessionCollapseAt: (group: CursorDedicatedGroupName, atMs: number) => boolean
}

export interface ConnectionAgeRecord {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly bornAtMs: number
  readonly pid?: number
  hasResponse?: boolean
}

export interface RawDiagRecord {
  readonly ts: number
  readonly pid?: number
  readonly home: string
  readonly event: string
  readonly openStreams?: number
  readonly sawGoaway?: boolean
  readonly socketEnd?: boolean
  readonly gotResponse?: boolean
  readonly ageMs?: number
}

export interface GoawayRecord {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly pid?: number
}

export interface DeferredGoawayCloseRecord {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly pid?: number
  readonly bornAtMs?: number
  readonly ageMs?: number
}

export interface RstRecord {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly pid?: number
  readonly gotResponse: boolean
}

export interface H2SessionCollapseRecord {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly pid?: number
  readonly bornAtMs?: number
  hasResponse?: boolean
}

/** 将启动器 `HOME` 末级目录名映射到对应的 Cursor 专用组。 */
export function groupFromCursorH2Home(
  home: string,
  realHomeBasename: string
): CursorDedicatedGroupName | undefined {
  const clean = home.trim()
  if (!clean) {
    return undefined
  }
  if (clean === '.cursor-zhu') {
    return CURSOR_DEDICATED_GROUP_NAME
  }
  if (clean === '.cursor-latest') {
    return CURSOR_LATEST_DEDICATED_GROUP_NAME
  }
  if (clean === '.cursor3') {
    return CURSOR_3_DEDICATED_GROUP_NAME
  }
  return realHomeBasename && clean === realHomeBasename ? CURSOR_DEDICATED_GROUP_NAME : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function parseRawH2DiagLine(line: string): RawDiagRecord | undefined {
  const trimmed = line.trim()
  if (!trimmed || trimmed[0] !== '{') {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) {
    return undefined
  }
  const { ts, home, event } = parsed
  if (
    typeof ts !== 'number' ||
    !Number.isFinite(ts) ||
    typeof home !== 'string' ||
    typeof event !== 'string'
  ) {
    return undefined
  }
  const validAge =
    typeof parsed.ageMs === 'number' &&
    Number.isFinite(parsed.ageMs) &&
    parsed.ageMs >= 0 &&
    parsed.ageMs <= H2_DIAG_MAX_AGE_MS
      ? parsed.ageMs
      : undefined
  return {
    ts,
    home,
    event,
    ...(typeof parsed.pid === 'number' && Number.isFinite(parsed.pid) ? { pid: parsed.pid } : {}),
    ...(typeof parsed.openStreams === 'number' && Number.isFinite(parsed.openStreams)
      ? { openStreams: parsed.openStreams }
      : {}),
    ...(typeof parsed.sawGoaway === 'boolean' ? { sawGoaway: parsed.sawGoaway } : {}),
    ...(typeof parsed.socketEnd === 'boolean' ? { socketEnd: parsed.socketEnd } : {}),
    ...(typeof parsed.gotResponse === 'boolean' ? { gotResponse: parsed.gotResponse } : {}),
    ...(validAge !== undefined ? { ageMs: validAge } : {})
  }
}

export function sameProcess(a: number | undefined, b: number | undefined): boolean {
  return a === undefined || b === undefined || a === b
}

export function lowerBoundTs<T extends { readonly ts: number }>(
  events: readonly T[],
  targetTs: number
): number {
  let low = 0
  let high = events.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (events[mid].ts < targetTs) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}
