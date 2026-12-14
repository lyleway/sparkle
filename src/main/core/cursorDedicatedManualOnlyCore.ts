// [INPUT] MihomoChangeProxySource · current Cursor dedicated selection
// [OUTPUT] isCursorDedicatedManualOnlySwitchAllowed · formatCursorDedicatedManualOnlyBlockedLogLine
// [POS] Cursor 专用切换保护：只允许用户手选与稳定池粘性固定，其余自动切组一律拦截。

import type { MihomoChangeProxySource } from './mihomoApi'

export function isCursorDedicatedManualOnlySwitchAllowed(input: {
  source: MihomoChangeProxySource
  fromNode: string | undefined
}): boolean {
  return input.source === 'manual' || input.source === 'stable-pool-pin'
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
