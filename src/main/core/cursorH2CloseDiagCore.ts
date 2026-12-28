// [INPUT] cursorH2CloseDiagParse (POS: HTTP/2 关流诊断行级解析与数据结构子模块) ·
//         cursorProxyGroup::CursorDedicatedGroupName (POS: Sparkle 分组命名类型)
// [OUTPUT] H2_DIAG_BEFORE_MS · H2_DIAG_AFTER_MS · H2_DIAG_TIGHT_MS · H2_DIAG_FAR_MS · H2_DIAG_MAX_AGE_MS · H2_DIAG_GOAWAY_CLOSE_MAX_MS · H2_COLLAPSE_WINDOW_MS · H2_COLLAPSE_CROSS_GROUP_WINDOW_MS · CursorH2CloseDiagEvent · CursorH2AbruptFinMatch · CursorH2CloseDiagIndex · groupFromCursorH2Home · parseCursorH2CloseDiag
// [POS] HTTP/2 关流诊断（P14 `h2-close-diag.jsonl`）纯索引与查询核心（零 IO、零时钟）：
//       区分服务端 `GOAWAY` 正常排水（关流前 `≤ 5s` 收到终结 `goaway` 帧）与代理节点直接 TCP FIN 强拆（含早期软 `GOAWAY` 后中途强断与过滤无响应 DarkWake 后台断开），
//       同步提取连接出生时刻 `bornAtMs = ts - ageMs`，并提供单组 ±15s ≥2 条独立 H2 会话连环塌方佐证（含 ±30s 跨组隔离护栏）。

import {
  groupFromCursorH2Home,
  H2_DIAG_MAX_AGE_MS,
  lowerBoundTs,
  parseRawH2DiagLine,
  sameProcess,
  type ConnectionAgeRecord,
  type CursorH2AbruptFinMatch,
  type CursorH2CloseDiagEvent,
  type CursorH2CloseDiagIndex,
  type DeferredGoawayCloseRecord,
  type GoawayRecord,
  type H2SessionCollapseRecord,
  type RstRecord
} from './cursorH2CloseDiagParse'
import type { CursorDedicatedGroupName } from './cursorProxyGroup'

export {
  groupFromCursorH2Home,
  H2_DIAG_MAX_AGE_MS,
  type CursorH2AbruptFinMatch,
  type CursorH2CloseDiagEvent,
  type CursorH2CloseDiagIndex
}

/** 协议层关流早于客户端诊断日志的最大匹配窗口（3.5 秒）。 */
export const H2_DIAG_BEFORE_MS = 3_500
/** 客户端诊断日志略早于 `socket_end` 落盘的容忍窗口（250 毫秒）。 */
export const H2_DIAG_AFTER_MS = 250
/** 同组同时出现 `goaway` 与 `abrupt_fin` 时，要求胜出方紧贴日志时刻（≤ 150 毫秒）。 */
export const H2_DIAG_TIGHT_MS = 150
/** 同组冲突消歧时，落败方必须远离日志时刻（> 500 毫秒），否则保守判为模糊不放行。 */
export const H2_DIAG_FAR_MS = 500
/** 服务端正常 `GOAWAY` 排水时终结 `goaway` 帧与 `socket_end` 的最大间隔（5 秒；实测正常排水 ≤ 1s，提前中途强断 ≥ 74s）。 */
export const H2_DIAG_GOAWAY_CLOSE_MAX_MS = 5_000
/** 同组多会话塌方佐证窗口（各 ±15 秒）：捕捉单节点隧道黑洞同时击穿 2+ 条独立 H2 会话。 */
export const H2_COLLAPSE_WINDOW_MS = 15_000
/** 跨组隔离护栏窗口（各 ±30 秒）：任一兄弟组同期出现 H2 会话塌方则判为共享出口波动，绝不误切单节点。 */
export const H2_COLLAPSE_CROSS_GROUP_WINDOW_MS = 30_000

const PAIR_COMPANION_MS = 50
const MIN_LONG_LIVED_ABRUPT_AGE_MS = 60_000
const SESSION_DEDUP_TS_MS = 500
const SESSION_DEDUP_BORN_MS = 2_000

function annotateRstResponses(
  targets: readonly {
    readonly ts: number
    readonly group: CursorDedicatedGroupName
    readonly pid?: number
    hasResponse?: boolean
  }[],
  rstRecords: readonly RstRecord[]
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

function isDistinctSessionCollapse(
  a: H2SessionCollapseRecord,
  b: H2SessionCollapseRecord
): boolean {
  if (Math.abs(a.ts - b.ts) >= SESSION_DEDUP_TS_MS) {
    return true
  }
  if (a.pid !== undefined && b.pid !== undefined && a.pid !== b.pid) {
    return true
  }
  if (
    a.bornAtMs !== undefined &&
    b.bornAtMs !== undefined &&
    Math.abs(a.bornAtMs - b.bornAtMs) >= SESSION_DEDUP_BORN_MS
  ) {
    return true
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
  const collapseEvents: H2SessionCollapseRecord[] = []
  const rstRecords: RstRecord[] = []
  const goawayRecords: GoawayRecord[] = []
  const sawGoawaySocketEnds: DeferredGoawayCloseRecord[] = []
  const sawGoawaySessionCloses: DeferredGoawayCloseRecord[] = []

  for (const line of text.split('\n')) {
    const raw = parseRawH2DiagLine(line)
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
        sawGoawaySocketEnds.push({
          ts: raw.ts,
          group,
          ...pidField,
          ...bornField,
          ...(raw.ageMs !== undefined ? { ageMs: raw.ageMs } : {})
        })
      } else if (raw.sawGoaway === false) {
        events.push({ ts: raw.ts, group, kind: 'abrupt_fin', ...pidField, ...bornField })
        if (bornAtMs !== undefined) {
          ageEvents.push({ ts: raw.ts, group, bornAtMs, ...pidField })
        }
        if (raw.ageMs !== undefined && raw.ageMs >= MIN_LONG_LIVED_ABRUPT_AGE_MS) {
          collapseEvents.push({ ts: raw.ts, group, ...pidField, ...bornField })
        }
      }
    } else if (raw.event === 'session_error' && raw.sawGoaway !== true) {
      if (bornAtMs !== undefined) {
        ageEvents.push({ ts: raw.ts, group, bornAtMs, ...pidField })
      }
      collapseEvents.push({ ts: raw.ts, group, ...pidField, ...bornField })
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
      if (rec.ageMs !== undefined && rec.ageMs >= MIN_LONG_LIVED_ABRUPT_AGE_MS) {
        collapseEvents.push({ ts: rec.ts, group: rec.group, ...pidField, ...bornField })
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
  collapseEvents.sort((a, b) => a.ts - b.ts)
  rstRecords.sort((a, b) => a.ts - b.ts)
  annotateRstResponses(
    events.filter((ev) => ev.kind === 'abrupt_fin'),
    rstRecords
  )
  annotateRstResponses(ageEvents, rstRecords)
  annotateRstResponses(collapseEvents, rstRecords)
  return buildIndex(events, ageEvents, collapseEvents)
}

function buildIndex(
  events: readonly CursorH2CloseDiagEvent[],
  ageEvents: readonly ConnectionAgeRecord[],
  collapseEvents: readonly H2SessionCollapseRecord[]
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
    const clamped =
      bestAbruptBornAtMs !== undefined ? Math.min(atMs, bestAbruptBornAtMs) : undefined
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

  const hasMultiSessionCollapseAt = (
    group: CursorDedicatedGroupName,
    atMs: number
  ): boolean => {
    if (!Number.isFinite(atMs) || collapseEvents.length < 2) {
      return false
    }
    const crossLo = atMs - H2_COLLAPSE_CROSS_GROUP_WINDOW_MS
    const crossHi = atMs + H2_COLLAPSE_CROSS_GROUP_WINDOW_MS
    for (
      let i = lowerBoundTs(collapseEvents, crossLo);
      i < collapseEvents.length && collapseEvents[i].ts <= crossHi;
      i += 1
    ) {
      const ev = collapseEvents[i]
      if (ev.group !== group && ev.hasResponse !== false) {
        return false
      }
    }
    const lo = atMs - H2_COLLAPSE_WINDOW_MS
    const hi = atMs + H2_COLLAPSE_WINDOW_MS
    const distinct: H2SessionCollapseRecord[] = []
    for (
      let i = lowerBoundTs(collapseEvents, lo);
      i < collapseEvents.length && collapseEvents[i].ts <= hi;
      i += 1
    ) {
      const ev = collapseEvents[i]
      if (ev.group !== group || ev.hasResponse === false) {
        continue
      }
      if (distinct.every((prev) => isDistinctSessionCollapse(prev, ev))) {
        distinct.push(ev)
        if (distinct.length >= 2) {
          return true
        }
      }
    }
    return false
  }

  return {
    events,
    matchAbruptFinAt,
    isAbruptFinAt: (group, atMs) => matchAbruptFinAt(group, atMs) !== undefined,
    findConnectionBornAt,
    hasMultiSessionCollapseAt
  }
}
