// [INPUT] cursorH2CloseDiagCore::H2_DIAG_BEFORE_MS/H2_DIAG_AFTER_MS/H2_DIAG_TIGHT_MS/H2_DIAG_FAR_MS/H2_DIAG_MAX_AGE_MS/H2_DIAG_GOAWAY_CLOSE_MAX_MS/H2_COLLAPSE_WINDOW_MS/H2_COLLAPSE_CROSS_GROUP_WINDOW_MS/CursorH2CloseDiagEvent/CursorH2AbruptFinMatch/CursorH2CloseDiagIndex/groupFromCursorH2Home/parseCursorH2CloseDiag (POS: HTTP/2 关流诊断纯解析与查询核心) ·
//         cursorProxyGroup::CursorDedicatedGroupName (POS: Sparkle 分组命名类型)
// [OUTPUT] H2_DIAG_BEFORE_MS · H2_DIAG_AFTER_MS · H2_DIAG_TIGHT_MS · H2_DIAG_FAR_MS · H2_DIAG_MAX_AGE_MS · H2_DIAG_GOAWAY_CLOSE_MAX_MS · H2_COLLAPSE_WINDOW_MS · H2_COLLAPSE_CROSS_GROUP_WINDOW_MS · H2_DIAG_MAX_READ_BYTES · CursorH2CloseDiagEvent · CursorH2AbruptFinMatch · CursorH2CloseDiagIndex · resolveRealHomeDir · defaultCursorH2CloseDiagPath · clearCursorH2CloseDiagCache · groupFromCursorH2Home · parseCursorH2CloseDiag · readCursorH2CloseDiag
// [POS] 可选只读 HTTP/2 关流诊断（P14 `h2-close-diag.jsonl`）IO 与缓存层（零写盘、零 Electron 依赖）：
//       有界尾读最多 2 MiB 并按 `(filePath, mtimeMs, size)` 缓存 `<realHome>/.cursor-dashboard-watch/h2-close-diag.jsonl`（或 `CURSOR_H2_DIAG_LOG`），
//       委托 `cursorH2CloseDiagCore` 解析强拆佐证与连接出生时刻；文件缺失/为空/损坏时静默返回 `undefined`，永不抛错。

import type { Stats } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  groupFromCursorH2Home as mapCursorH2Home,
  H2_COLLAPSE_CROSS_GROUP_WINDOW_MS,
  H2_COLLAPSE_WINDOW_MS,
  H2_DIAG_AFTER_MS,
  H2_DIAG_BEFORE_MS,
  H2_DIAG_FAR_MS,
  H2_DIAG_GOAWAY_CLOSE_MAX_MS,
  H2_DIAG_MAX_AGE_MS,
  H2_DIAG_TIGHT_MS,
  parseCursorH2CloseDiag as parseCursorH2CloseDiagPure,
  type CursorH2AbruptFinMatch,
  type CursorH2CloseDiagEvent,
  type CursorH2CloseDiagIndex
} from './cursorH2CloseDiagCore'
import type { CursorDedicatedGroupName } from './cursorProxyGroup'

export {
  H2_COLLAPSE_CROSS_GROUP_WINDOW_MS,
  H2_COLLAPSE_WINDOW_MS,
  H2_DIAG_AFTER_MS,
  H2_DIAG_BEFORE_MS,
  H2_DIAG_FAR_MS,
  H2_DIAG_GOAWAY_CLOSE_MAX_MS,
  H2_DIAG_MAX_AGE_MS,
  H2_DIAG_TIGHT_MS,
  type CursorH2AbruptFinMatch,
  type CursorH2CloseDiagEvent,
  type CursorH2CloseDiagIndex
}

/** 有界尾读上限（2 MiB，约覆盖 25 天记录，保证常驻内存与解析耗时有界）。 */
export const H2_DIAG_MAX_READ_BYTES = 2 * 1024 * 1024

const NEWLINE = 0x0a
const CURSOR_LAUNCHER_HOMES = new Set(['.cursor-zhu', '.cursor-latest', '.cursor3'])

interface CachedH2Diag {
  readonly filePath: string
  readonly mtimeMs: number
  readonly size: number
  readonly index: CursorH2CloseDiagIndex
}

let cachedDiag: CachedH2Diag | undefined

export function resolveRealHomeDir(): string {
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

export function groupFromCursorH2Home(
  home: string,
  realHomeBasename: string = path.basename(resolveRealHomeDir())
): CursorDedicatedGroupName | undefined {
  return mapCursorH2Home(home, realHomeBasename)
}

export function parseCursorH2CloseDiag(
  text: string,
  realHomeBasename: string = path.basename(resolveRealHomeDir())
): CursorH2CloseDiagIndex {
  return parseCursorH2CloseDiagPure(text, realHomeBasename)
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
      return firstNewline < 0 ? '' : slice.toString('utf8', firstNewline + 1)
    }
    return slice.toString('utf8')
  } finally {
    try {
      await handle.close()
    } catch {
      // 关闭失败不影响已读文本
    }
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
