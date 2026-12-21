// [INPUT] cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_LATEST_DEDICATED_GROUP_NAME/CURSOR_3_DEDICATED_GROUP_NAME/CursorDedicatedGroupName (POS: Sparkle 分组命名唯一出处)
// [OUTPUT] H2_DIAG_BEFORE_MS · H2_DIAG_AFTER_MS · H2_DIAG_TIGHT_MS · H2_DIAG_FAR_MS · H2_DIAG_MAX_READ_BYTES · CursorH2CloseDiagEvent · CursorH2CloseDiagIndex · defaultCursorH2CloseDiagPath · clearCursorH2CloseDiagCache · groupFromCursorH2Home · parseCursorH2CloseDiag · readCursorH2CloseDiag
// [POS] 可选只读 HTTP/2 关流诊断佐证（P14 `h2-close-diag.jsonl`）：
//       有界尾读并按 `(filePath, mtimeMs, size)` 缓存 `<realHome>/.cursor-dashboard-watch/h2-close-diag.jsonl`（或 `CURSOR_H2_DIAG_LOG`），
//       区分服务端 `GOAWAY` 正常排水与代理节点未发 `GOAWAY` 直接 TCP FIN 强拆（`sawGoaway=false, openStreams>=1, gotResponse!==false`），
//       仅作为 Cursor 客户端日志中带 `requestId` 的 `connectCode="Canceled"` 断流的二级协议层佐证；文件缺失/为空/损坏时静默降级为无佐证，永不抛错、永不写盘。

import type { Stats } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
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
/** 有界尾读上限（2 MiB，约覆盖 25 天记录，保证常驻内存与解析耗时有界）。 */
export const H2_DIAG_MAX_READ_BYTES = 2 * 1024 * 1024

/** `socket_end` 与同进程配套 `stream_rst` / `session_close` 的最大配对间距（50 毫秒）。 */
const PAIR_COMPANION_MS = 50
const NEWLINE = 0x0a
const CURSOR_LAUNCHER_HOMES = new Set(['.cursor-zhu', '.cursor-latest', '.cursor3'])

export interface CursorH2CloseDiagEvent {
  readonly ts: number
  readonly group: CursorDedicatedGroupName
  readonly kind: 'goaway' | 'abrupt_fin'
  readonly pid?: number
  /** 对 `abrupt_fin`：`true` 表示配套 `stream_rst` 已收到过服务端响应，`false` 表示全部配套流均无响应（DarkWake 后台连接），缺省表示无配套 `stream_rst`。 */
  hasResponse?: boolean
}

export interface CursorH2CloseDiagIndex {
  readonly events: readonly CursorH2CloseDiagEvent[]
  /** 判断 `(group, atMs)` 附近 `[-3500ms, +250ms]` 是否存在明确且无 `GOAWAY` 冲突的活跃 TCP FIN 强拆。 */
  readonly isAbruptFinAt: (group: CursorDedicatedGroupName, atMs: number) => boolean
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
}

interface CachedH2Diag {
  readonly filePath: string
  readonly mtimeMs: number
  readonly size: number
  readonly index: CursorH2CloseDiagIndex
}

let cachedDiag: CachedH2Diag | undefined

function resolveRealHomeDir(): string {
  const home = homedir()
  return CURSOR_LAUNCHER_HOMES.has(path.basename(home)) ? path.dirname(home) : home
}

export function clearCursorH2CloseDiagCache(): void {
  cachedDiag = undefined
}

export function defaultCursorH2CloseDiagPath(): string {
  const override = process.env.CURSOR_H2_DIAG_LOG?.trim()
  if (override) {
    return override
  }
  return path.join(resolveRealHomeDir(), '.cursor-dashboard-watch', 'h2-close-diag.jsonl')
}

/** 将启动器 `HOME` 末级目录名映射到对应的 Cursor 专用组。 */
export function groupFromCursorH2Home(
  home: string,
  realHomeBasename: string = path.basename(resolveRealHomeDir())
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
  if (realHomeBasename && clean === realHomeBasename) {
    return CURSOR_DEDICATED_GROUP_NAME
  }
  return undefined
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
    ...(typeof parsed.gotResponse === 'boolean' ? { gotResponse: parsed.gotResponse } : {})
  }
}

function sameProcess(a: number | undefined, b: number | undefined): boolean {
  return a === undefined || b === undefined || a === b
}

function lowerBoundTs(events: readonly CursorH2CloseDiagEvent[], targetTs: number): number {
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

/**
 * 解析 `h2-close-diag.jsonl` 文本为按时间戳升序的只读索引：
 * - 忽略提前 10 分钟的单独 `goaway` 预告帧、空闲关闭（`openStreams === 0`）与 `session_error`；
 * - 配套关联 50ms 内同进程 `stream_rst` 的 `gotResponse`，过滤无响应 DarkWake 后台断开。
 */
export function parseCursorH2CloseDiag(
  text: string,
  realHomeBasename: string = path.basename(resolveRealHomeDir())
): CursorH2CloseDiagIndex {
  const events: CursorH2CloseDiagEvent[] = []
  const rstRecords: {
    ts: number
    group: CursorDedicatedGroupName
    pid?: number
    gotResponse: boolean
  }[] = []

  for (const line of text.split('\n')) {
    const raw = parseRawLine(line)
    if (!raw) {
      continue
    }
    const group = groupFromCursorH2Home(raw.home, realHomeBasename)
    if (!group) {
      continue
    }
    if (raw.event === 'stream_rst' && raw.gotResponse !== undefined) {
      rstRecords.push({ ts: raw.ts, group, pid: raw.pid, gotResponse: raw.gotResponse })
      continue
    }
    if (raw.event === 'socket_end' && (raw.openStreams ?? 0) >= 1) {
      if (raw.sawGoaway === true) {
        events.push({
          ts: raw.ts,
          group,
          kind: 'goaway',
          ...(raw.pid !== undefined ? { pid: raw.pid } : {})
        })
      } else if (raw.sawGoaway === false) {
        events.push({
          ts: raw.ts,
          group,
          kind: 'abrupt_fin',
          ...(raw.pid !== undefined ? { pid: raw.pid } : {})
        })
      }
      continue
    }
    if (raw.event === 'session_close' && raw.sawGoaway === true && raw.socketEnd === true) {
      let coalesced = false
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const prev = events[i]
        if (raw.ts - prev.ts > PAIR_COMPANION_MS) {
          break
        }
        if (
          prev.kind === 'goaway' &&
          prev.group === group &&
          sameProcess(prev.pid, raw.pid) &&
          raw.ts >= prev.ts
        ) {
          coalesced = true
          break
        }
      }
      if (!coalesced) {
        events.push({
          ts: raw.ts,
          group,
          kind: 'goaway',
          ...(raw.pid !== undefined ? { pid: raw.pid } : {})
        })
      }
    }
  }

  events.sort((a, b) => a.ts - b.ts)
  rstRecords.sort((a, b) => a.ts - b.ts)

  let rstCursor = 0
  for (const ev of events) {
    if (ev.kind !== 'abrupt_fin') {
      continue
    }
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

  return buildIndex(events)
}

function buildIndex(events: readonly CursorH2CloseDiagEvent[]): CursorH2CloseDiagIndex {
  return {
    events,
    isAbruptFinAt(group: CursorDedicatedGroupName, atMs: number): boolean {
      if (!Number.isFinite(atMs) || events.length === 0) {
        return false
      }
      const lo = atMs - H2_DIAG_BEFORE_MS
      const hi = atMs + H2_DIAG_AFTER_MS
      let bestGoawayDist = Number.POSITIVE_INFINITY
      let bestAbruptDist = Number.POSITIVE_INFINITY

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
        } else if (ev.hasResponse !== false && dist < bestAbruptDist) {
          bestAbruptDist = dist
        }
      }

      if (!Number.isFinite(bestAbruptDist)) {
        return false
      }
      if (!Number.isFinite(bestGoawayDist)) {
        return true
      }
      return bestAbruptDist <= H2_DIAG_TIGHT_MS && bestGoawayDist > H2_DIAG_FAR_MS
    }
  }
}

async function readBoundedTailText(filePath: string, size: number, maxBytes: number): Promise<string> {
  const start = Math.max(0, size - maxBytes)
  const toRead = size - start
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(toRead)
    let filled = 0
    while (filled < toRead) {
      const { bytesRead } = await handle.read(buffer, filled, toRead - filled, start + filled)
      if (bytesRead === 0) {
        break
      }
      filled += bytesRead
    }
    const slice = buffer.subarray(0, filled)
    if (start > 0) {
      const firstNewline = slice.indexOf(NEWLINE)
      if (firstNewline < 0) {
        return ''
      }
      return slice.toString('utf8', firstNewline + 1)
    }
    return slice.toString('utf8')
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** 只读加载并缓存 `h2-close-diag.jsonl`；文件缺失、为空或不可读时返回 `undefined`，永不抛错。 */
export async function readCursorH2CloseDiag(
  filePath: string = defaultCursorH2CloseDiagPath()
): Promise<CursorH2CloseDiagIndex | undefined> {
  let info: Stats
  try {
    info = await stat(filePath)
  } catch {
    return undefined
  }
  if (info.size === 0) {
    return undefined
  }
  if (
    cachedDiag &&
    cachedDiag.filePath === filePath &&
    cachedDiag.mtimeMs === info.mtimeMs &&
    cachedDiag.size === info.size
  ) {
    return cachedDiag.index
  }
  try {
    const text = await readBoundedTailText(filePath, info.size, H2_DIAG_MAX_READ_BYTES)
    const index = parseCursorH2CloseDiag(text)
    cachedDiag = { filePath, mtimeMs: info.mtimeMs, size: info.size, index }
    return index
  } catch {
    return undefined
  }
}
