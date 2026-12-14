// [INPUT] MihomoChangeProxySource · current Cursor dedicated selection
// [OUTPUT] isCursorDedicatedManualOnlySwitchAllowed
// [POS] Cursor 专用切换保护：只允许用户手选、稳定池粘性固定与空态启动默认，其余自动切组一律拦截。

import type { MihomoChangeProxySource } from './mihomoApi'
import { shouldApplyCursorDedicatedDefault } from './cursorDedicatedDefault'

export function isCursorDedicatedManualOnlySwitchAllowed(input: {
  source: MihomoChangeProxySource
  fromNode: string | undefined
}): boolean {
  if (input.source === 'manual' || input.source === 'stable-pool-pin') {
    return true
  }
  if (
    input.source === 'bootstrap' &&
    shouldApplyCursorDedicatedDefault(input.fromNode?.trim() || undefined)
  ) {
    return true
  }
  return false
}

export function formatCursorDedicatedManualOnlyBlockedLogLine(input: {
  source: MihomoChangeProxySource
  fromNode: string
  toNode: string
}): string {
  return (
    `[CursorDedicatedManualOnly]: outcome=blocked source=${input.source} ` +
    `from=${input.fromNode} to=${input.toNode} reason=cursor_dedicated_manual_only\n`
  )
}
