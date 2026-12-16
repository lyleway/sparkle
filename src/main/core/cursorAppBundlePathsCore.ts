// [INPUT] cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_LATEST_DEDICATED_GROUP_NAME/CURSOR_3_DEDICATED_GROUP_NAME (POS: Sparkle 分组命名唯一出处)
// [OUTPUT] CURSOR_PRIMARY_APP_BUNDLE_PATH_PATTERN · CURSOR_LATEST_APP_BUNDLE_PATH_PATTERN · CURSOR_3_APP_BUNDLE_PATH_PATTERN · CURSOR_APP_BUNDLE_PATH_PATTERN · CURSOR_AGENT_RUNTIME_PATH_PATTERN · CURSOR_DEDICATED_PROCESS_PATH_PATTERNS · CURSOR_DEDICATED_GROUP_PROCESS_PATH_PATTERNS · CURSOR_NODE_SELECT_APP_PATH_PREFIXES · CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES
// [POS] Cursor 进程路径常量：三款独立客户端（Cursor主 / Cursor-Latest / Cursor3）分别路由到各自的故障域专用组，任意其余 `Cursor*.app` 与 cursor-agent 运行时兜底走 `🎯 Cursor 主专用`。

import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME,
  type CursorDedicatedGroupName
} from './cursorProxyGroup'

export const CURSOR_PRIMARY_APP_BUNDLE_PATH_PATTERN = '/Applications/Cursor主\\.app/'
export const CURSOR_LATEST_APP_BUNDLE_PATH_PATTERN = '/Applications/Cursor-Latest\\.app/'
export const CURSOR_3_APP_BUNDLE_PATH_PATTERN = '/Applications/Cursor3\\.app/'

/**
 * 任意 `Cursor*.app` 安装包内的进程兜底正则（捕获标准 `Cursor.app` 或未来新副本），
 * 排在具名三端规则之后，保证不会静默绕过专用组。
 */
export const CURSOR_APP_BUNDLE_PATH_PATTERN = '/Applications/Cursor[^/]*\\.app/'

/**
 * cursor-agent 运行时：独立安装的命令行与各客户端共享的 agent worker 目录
 * （`…/.local/share/cursor-agent/versions/<版本>/node`），进程不在 `.app` 包内。
 */
export const CURSOR_AGENT_RUNTIME_PATH_PATTERN = '/\\.local/share/cursor-agent/versions/'

/** 显式覆盖前默认覆盖全部 Cursor 进程的兜底模式列表。 */
export const CURSOR_DEDICATED_PROCESS_PATH_PATTERNS: readonly string[] = [
  CURSOR_APP_BUNDLE_PATH_PATTERN,
  CURSOR_AGENT_RUNTIME_PATH_PATTERN
]

export interface CursorGroupProcessPathSpec {
  readonly group: CursorDedicatedGroupName
  readonly patterns: readonly string[]
}

/**
 * 规则注入顺序：先匹配具名三端（Latest / Cursor3 / Cursor主），再以通配 `Cursor*.app` 与 `cursor-agent` 兜底进主专用组。
 */
export const CURSOR_DEDICATED_GROUP_PROCESS_PATH_PATTERNS: readonly CursorGroupProcessPathSpec[] = [
  {
    group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
    patterns: [CURSOR_LATEST_APP_BUNDLE_PATH_PATTERN]
  },
  {
    group: CURSOR_3_DEDICATED_GROUP_NAME,
    patterns: [CURSOR_3_APP_BUNDLE_PATH_PATTERN]
  },
  {
    group: CURSOR_DEDICATED_GROUP_NAME,
    patterns: [
      CURSOR_PRIMARY_APP_BUNDLE_PATH_PATTERN,
      CURSOR_APP_BUNDLE_PATH_PATTERN,
      CURSOR_AGENT_RUNTIME_PATH_PATTERN
    ]
  }
]

/** Path-scoped rules → 🚀 节点选择 / 自动选择 — 无默认 bundle（专用路径已覆盖全部 Cursor 进程）. */
export const CURSOR_NODE_SELECT_APP_PATH_PREFIXES = [] as const

/** Path-scoped rules → DIRECT. Empty because every Cursor process uses Cursor 专用. */
export const CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES = [] as const
