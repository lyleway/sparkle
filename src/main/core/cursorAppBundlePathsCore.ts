// [INPUT] 无本地依赖
// [OUTPUT] CURSOR_APP_BUNDLE_PATH_PATTERN · CURSOR_AGENT_RUNTIME_PATH_PATTERN · CURSOR_DEDICATED_PROCESS_PATH_PATTERNS · CURSOR_NODE_SELECT_APP_PATH_PREFIXES · CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES
// [POS] Cursor 进程路径常量：任意 `Cursor*.app` 安装包与 cursor-agent 运行时（命令行与各客户端内置的 agent worker）的可执行路径正则，命中的进程全部走 `🎯 Cursor 专用`；节点选择与直连兜底前缀列表为空。

/**
 * 任意 `Cursor*.app` 安装包内的进程（主 / Latest / 数字版本 / 自命名的副本）。
 * 不按包名逐个枚举：落在名单之外的安装包，它的全部流量会静默绕过专用组。
 */
export const CURSOR_APP_BUNDLE_PATH_PATTERN = '/Applications/Cursor[^/]*\\.app/'

/**
 * cursor-agent 运行时：独立安装的命令行与每个 Cursor 客户端内置的 agent worker 共用同一目录结构
 * （`…/.local/share/cursor-agent/versions/<版本>/node`）。Agent 对话的长连接由它发起，进程不在 `.app` 包内。
 */
export const CURSOR_AGENT_RUNTIME_PATH_PATTERN = '/\\.local/share/cursor-agent/versions/'

/** `PROCESS-PATH-REGEX` 的正则文本：命中的进程不论访问什么域名，全部走 `🎯 Cursor 专用`。 */
export const CURSOR_DEDICATED_PROCESS_PATH_PATTERNS: readonly string[] = [
  CURSOR_APP_BUNDLE_PATH_PATTERN,
  CURSOR_AGENT_RUNTIME_PATH_PATTERN
]

/** Path-scoped rules → 🚀 节点选择 / 自动选择 — 无默认 bundle（专用路径已覆盖全部 Cursor 进程）. */
export const CURSOR_NODE_SELECT_APP_PATH_PREFIXES = [] as const

/** Path-scoped rules → DIRECT. Empty because every Cursor process uses Cursor 专用. */
export const CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES = [] as const
