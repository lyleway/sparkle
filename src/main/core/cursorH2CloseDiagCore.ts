// [INPUT] cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_LATEST_DEDICATED_GROUP_NAME/CURSOR_3_DEDICATED_GROUP_NAME/CursorDedicatedGroupName (POS: Sparkle 分组命名唯一出处)
// [OUTPUT] H2_DIAG_BEFORE_MS · H2_DIAG_AFTER_MS · H2_DIAG_TIGHT_MS · H2_DIAG_FAR_MS · H2_DIAG_MAX_AGE_MS · H2_DIAG_GOAWAY_CLOSE_MAX_MS · CursorH2CloseDiagEvent · CursorH2AbruptFinMatch · CursorH2CloseDiagIndex · groupFromCursorH2Home · parseCursorH2CloseDiag
// [POS] HTTP/2 关流诊断（P14 `h2-close-diag.jsonl`）纯解析与查询核心（零 IO、零时钟）：
//       区分服务端 `GOAWAY` 正常排水（关流前 `≤ 5s` 收到终结 `goaway` 帧）与代理节点直接 TCP FIN 强拆（含早期软 `GOAWAY` 后未收到终结 `GOAWAY` 即被中途强断，并过滤无响应 DarkWake 后台断开），
//       并同步提取 `socket_end` / `session_error` / 非 `goaway` `session_close` 的连接出生时刻 `bornAtMs = ts - ageMs`。

import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'

/** 协议层关流早于客户端诊断日志的最大匹配窗口（3.5 秒）。 */
export const H2_DIAG_BEFORE_MS = 3_500
/** 客户端诊断日志略早于 `socket_end` 落盘的容忍窗口（250 毫秒）。 */
export const H2_DIAG_AFTER_MS = 250
/** 同组同时出现 `goaway` 与 `abrupt_fin` 时，要求胜出方紧贴日志时刻（≤ 150 毫秒）。 */
export const H2_DIAG_TIGHT_MS = 150
/** 同组冲突消歧时，落败方必须远离日志时刻（> 500 毫秒），否则保守判为模糊不放行。 */
export const H2_DIAG_FAR_MS = 500
/** 连接存活时长合法上限（7 天）：过滤损坏或异常时钟导致的极端 `ageMs`。 */
export const H2_DIAG_MAX_AGE_MS = 7 * 24 * 60 * 60_000
/** 服务端正常 `GOAWAY` 排水时终结 `goaway` 帧与 `socket_end` 的最大间隔（5 秒；实测正常排水 ≤ 1s，提前中途强断 ≥ 74s）。 */
export const H2_DIAG_GOAWAY_CLOSE_MAX_MS = 5_000

const PAIR_COMPANION_MS = 50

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
}

interface ConnectionAgeRecord {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly bornAtMs: number
  readonly pid?: number
  hasResponse?: boolean
}

interface RawDiagRecord {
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

function parseRawLine(line: string): RawDiagRecord | undefined {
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

function sameProcess(a: number | undefined, b: number | undefined): boolean {
  return a === undefined || b === undefined || a === b
}

function lowerBoundTs<T extends { readonly ts: number }>(events: readonly T[], targetTs: number): number {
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

function annotateRstResponses(
  targets: readonly {
    readonly ts: number
    readonly group: CursorDedicatedGroupName
    readonly pid?: number
    hasResponse?: boolean
  }[],
  rstRecords: readonly {
    readonly ts: number
    readonly group: CursorDedicatedGroupName
    readonly pid?: number
    readonly gotResponse: boolean
  }[]
): void {
  let rstCursor = 0
  for (const ev of targets) {
    while (rstCursor < rstRecords.length && rstRecords[rstCursor].ts < ev.ts - PAIR_COMPANION_MS) {
      rstCursor += 1
    }
    let sawRst = false
    let sawRespTrue = false
    for (
      let j = rstCursor;
      j < rstRecords.length && rstRecords[j].ts <= ev.ts + PAIR_COMPANION_MS;
      j += 1
    ) {
      const rst = rstRecords[j]
      if (rst.group !== ev.group || !sameProcess(rst.pid, ev.pid) || rst.ts < ev.ts) {
        continue
      }
      sawRst = true
      if (rst.gotResponse) {
        sawRespTrue = true
        break
      }
    }
    if (sawRst) {
      ev.hasResponse = sawRespTrue
    }
  }
}

interface GoawayRecord {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly pid?: number
}

interface DeferredGoawayCloseRecord {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly pid?: number
  readonly bornAtMs?: number
}

function findLatestGoawayBefore(
  goawayRecords: readonly GoawayRecord[],
  group: CursorDedicatedGroupName,
  pid: number | undefined,
  ts: number
): number | undefined {
  const limit = ts + PAIR_COMPANION_MS
  let low = 0
  let high = goawayRecords.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (goawayRecords[mid].ts <= limit) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  for (let i = low - 1; i >= 0; i -= 1) {
    const rec = goawayRecords[i]
    if (rec.group === group && sameProcess(rec.pid, pid)) {
      return rec.ts
    }
  }
  return undefined
}

function isStaleSoftGoaway(
  goawayRecords: readonly GoawayRecord[],
  group: CursorDedicatedGroupName,
  pid: number | undefined,
  ts: number
): boolean {
  const latestGoawayTs = findLatestGoawayBefore(goawayRecords, group, pid, ts)
  // 若缓冲区内从未见过该进程的前导 goaway（例如 2 MiB 尾读截断边界），保守按正常 goaway 处理以防误报；
  // 仅当明确见到更早的软 goaway 且临近关闭前 5 秒内未收到终结 goaway 帧，才判定为排水途中被代理节点强断。
  return latestGoawayTs !== undefined && ts - latestGoawayTs > H2_DIAG_GOAWAY_CLOSE_MAX_MS
}

function hasRecentGoawayEvent(
  events: readonly CursorH2CloseDiagEvent[],
  group: CursorDedicatedGroupName,
  ts: number,
  pid: number | undefined
): boolean {
  const lo = ts - PAIR_COMPANION_MS
  for (let i = lowerBoundTs(events, lo); i < events.length && events[i].ts <= ts; i += 1) {
    const ev = events[i]
    if (ev.kind === 'goaway' && ev.group === group && sameProcess(ev.pid, pid)) {
      return true
    }
  }
  return false
}

/** 解析 `h2-close-diag.jsonl` 文本为按时间戳升序的只读索引（纯函数，不碰 IO）。 */
export function parseCursorH2CloseDiag(
  text: string,
  realHomeBasename: string
): CursorH2CloseDiagIndex {
  const events: CursorH2CloseDiagEvent[] = []
  const ageEvents: ConnectionAgeRecord[] = []
  const rstRecords: { ts: number; group: CursorDedicatedGroupName; pid?: number; gotResponse: boolean }[] = []
  const goawayRecords: GoawayRecord[] = []
  const sawGoawaySocketEnds: DeferredGoawayCloseRecord[] = []
  const sawGoawaySessionCloses: DeferredGoawayCloseRecord[] = []

  for (const line of text.split('\n')) {
    const raw = parseRawLine(line)
    if (!raw) {
      continue
    }
    const group = groupFromCursorH2Home(raw.home, realHomeBasename)
    if (!group) {
      continue
    }
    const bornAtMs = raw.ageMs !== undefined ? Math.round(raw.ts - raw.ageMs) : undefined
    const pidField = raw.pid !== undefined ? { pid: raw.pid } : {}
    const bornField = bornAtMs !== undefined ? { bornAtMs } : {}

    if (raw.event === 'goaway') {
      goawayRecords.push({ ts: raw.ts, group, ...pidField })
    } else if (raw.event === 'stream_rst' && raw.gotResponse !== undefined) {
      rstRecords.push({ ts: raw.ts, group, ...pidField, gotResponse: raw.gotResponse })
    } else if (raw.event === 'socket_end' && (raw.openStreams ?? 0) >= 1) {
      if (raw.sawGoaway === true) {
        sawGoawaySocketEnds.push({ ts: raw.ts, group, ...pidField, ...bornField })
      } else if (raw.sawGoaway === false) {
        events.push({ ts: raw.ts, group, kind: 'abrupt_fin', ...pidField, ...bornField })
        if (bornAtMs !== undefined) {
          ageEvents.push({ ts: raw.ts, group, bornAtMs, ...pidField })
        }
      }
    } else if (raw.event === 'session_error' && raw.sawGoaway !== true && bornAtMs !== undefined) {
      ageEvents.push({ ts: raw.ts, group, bornAtMs, ...pidField })
    } else if (raw.event === 'session_close') {
      if (raw.sawGoaway === true && raw.socketEnd === true) {
        sawGoawaySessionCloses.push({ ts: raw.ts, group, ...pidField, ...bornField })
      } else if (raw.sawGoaway === false && bornAtMs !== undefined) {
        ageEvents.push({ ts: raw.ts, group, bornAtMs, ...pidField })
      }
    }
  }

  goawayRecords.sort((a, b) => a.ts - b.ts)
  for (const rec of sawGoawaySocketEnds) {
    const pidField = rec.pid !== undefined ? { pid: rec.pid } : {}
    const bornField = rec.bornAtMs !== undefined ? { bornAtMs: rec.bornAtMs } : {}
    if (isStaleSoftGoaway(goawayRecords, rec.group, rec.pid, rec.ts)) {
      events.push({ ts: rec.ts, group: rec.group, kind: 'abrupt_fin', ...pidField, ...bornField })
      if (rec.bornAtMs !== undefined) {
        ageEvents.push({ ts: rec.ts, group: rec.group, bornAtMs: rec.bornAtMs, ...pidField })
      }
    } else {
      events.push({ ts: rec.ts, group: rec.group, kind: 'goaway', ...pidField, ...bornField })
    }
  }

  events.sort((a, b) => a.ts - b.ts)
  sawGoawaySessionCloses.sort((a, b) => a.ts - b.ts)
  const addedSessionGoaways: CursorH2CloseDiagEvent[] = []
  for (const rec of sawGoawaySessionCloses) {
    if (isStaleSoftGoaway(goawayRecords, rec.group, rec.pid, rec.ts)) {
      continue
    }
    if (
      !hasRecentGoawayEvent(events, rec.group, rec.ts, rec.pid) &&
      !hasRecentGoawayEvent(addedSessionGoaways, rec.group, rec.ts, rec.pid)
    ) {
      const pidField = rec.pid !== undefined ? { pid: rec.pid } : {}
      const bornField = rec.bornAtMs !== undefined ? { bornAtMs: rec.bornAtMs } : {}
      addedSessionGoaways.push({
        ts: rec.ts,
        group: rec.group,
        kind: 'goaway',
        ...pidField,
        ...bornField
      })
    }
  }
  if (addedSessionGoaways.length > 0) {
    events.push(...addedSessionGoaways)
    events.sort((a, b) => a.ts - b.ts)
  }
  ageEvents.sort((a, b) => a.ts - b.ts)
  rstRecords.sort((a, b) => a.ts - b.ts)
  annotateRstResponses(
    events.filter((ev) => ev.kind === 'abrupt_fin'),
    rstRecords
  )
  annotateRstResponses(ageEvents, rstRecords)
  return buildIndex(events, ageEvents)
}

function buildIndex(
  events: readonly CursorH2CloseDiagEvent[],
  ageEvents: readonly ConnectionAgeRecord[]
): CursorH2CloseDiagIndex {
  const matchAbruptFinAt = (
    group: CursorDedicatedGroupName,
    atMs: number
  ): CursorH2AbruptFinMatch | undefined => {
    if (!Number.isFinite(atMs) || events.length === 0) {
      return undefined
    }
    const lo = atMs - H2_DIAG_BEFORE_MS
    const hi = atMs + H2_DIAG_AFTER_MS
    let bestGoawayDist = Number.POSITIVE_INFINITY
    let bestAbruptDist = Number.POSITIVE_INFINITY
    let bestAbruptBornAtMs: number | undefined

    for (let i = lowerBoundTs(events, lo); i < events.length && events[i].ts <= hi; i += 1) {
      const ev = events[i]
      if (ev.group !== group) {
        continue
      }
      const dist = Math.abs(ev.ts - atMs)
      if (ev.kind === 'goaway') {
        if (dist < bestGoawayDist) {
          bestGoawayDist = dist
        }
      } else if (
        ev.hasResponse !== false &&
        (dist < bestAbruptDist ||
          (dist === bestAbruptDist &&
            ev.bornAtMs !== undefined &&
            (bestAbruptBornAtMs === undefined || ev.bornAtMs < bestAbruptBornAtMs)))
      ) {
        bestAbruptDist = dist
        bestAbruptBornAtMs = ev.bornAtMs
      }
    }
    if (
      !Number.isFinite(bestAbruptDist) ||
      (Number.isFinite(bestGoawayDist) &&
        !(bestAbruptDist <= H2_DIAG_TIGHT_MS && bestGoawayDist > H2_DIAG_FAR_MS))
    ) {
      return undefined
    }
    const clamped = bestAbruptBornAtMs !== undefined ? Math.min(atMs, bestAbruptBornAtMs) : undefined
    return clamped !== undefined ? { bornAtMs: clamped } : {}
  }

  const findConnectionBornAt = (
    group: CursorDedicatedGroupName,
    atMs: number
  ): number | undefined => {
    if (!Number.isFinite(atMs) || ageEvents.length === 0) {
      return undefined
    }
    const lo = atMs - H2_DIAG_BEFORE_MS
    const hi = atMs + H2_DIAG_AFTER_MS
    let bestDist = Number.POSITIVE_INFINITY
    let bestBornAtMs: number | undefined
    for (let i = lowerBoundTs(ageEvents, lo); i < ageEvents.length && ageEvents[i].ts <= hi; i += 1) {
      const ev = ageEvents[i]
      if (ev.group !== group || ev.hasResponse === false) {
        continue
      }
      const dist = Math.abs(ev.ts - atMs)
      if (
        dist < bestDist ||
        (dist === bestDist && (bestBornAtMs === undefined || ev.bornAtMs < bestBornAtMs))
      ) {
        bestDist = dist
        bestBornAtMs = ev.bornAtMs
      }
    }
    return bestBornAtMs !== undefined ? Math.min(atMs, bestBornAtMs) : undefined
  }

  return {
    events,
    matchAbruptFinAt,
    isAbruptFinAt: (group, atMs) => matchAbruptFinAt(group, atMs) !== undefined,
    findConnectionBornAt
  }
}
