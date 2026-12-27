# src/renderer/src/components/proxies — 模块架构

代理页 UI：节点卡片、测速控件、悬停详情弹窗、代理页设置抽屉。

## AppConfig 开关

| 配置键                        | 默认值  | 行为                                     |
| ----------------------------- | ------- | ---------------------------------------- |
| `showProxyDetailTooltip`      | `true`  | hover **600ms** → 详情弹窗（测速柱图等） |
| `showGroupSelectedProxy`      | `false` | 代理组显示 `→ 当前子节点`                |
| `rememberProxyGroupOpenState` | `false` | 记住代理组展开状态                       |

配置 SSOT：`~/Library/Application Support/sparkle/config.yaml`（`src/main/utils/template.ts` 默认值）。修改磁盘上的 yaml 后须**完全退出并重启** Sparkle；UI 内 Switch 经 `patchAppConfig` 即时生效。

## 文件清单

| 文件                         | 职责                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `proxy-item.tsx`             | 节点卡片；经 `@sparkle-core/proxyTransportCore` 按协议底层传输层在双行与单行布局均展示 `TCP` / `UDP` 标识（区分于 mihomo `udp` 转发开关，代理组与内建策略不显示）；测速按钮（仅手动点击时转圈并防重入，不套预热假转圈）；条件绑定 hover/touch → 详情弹窗（agy/grok 组不绑定、分别改用 `agy-delay-control.tsx` / `grok-delay-control.tsx`）；对三组 Cursor 专用组（`🎯 Cursor 主专用` / `🎯 Cursor Latest 专用` / `🎯 Cursor 3 专用`）当前激活节点渲染 `cursor-uptime-badge.tsx`，对全部 Cursor 池节点渲染 `cursor-loss-badge.tsx` 并向详情弹窗透传 `cursorNodeLoss`；对已锁定节点支持点击卡片/图钉一键解钉（Toggle Off，带容错刷新）恢复自动优选 |
| `proxy-item.tsx` 延迟显示    | 经 `judgeProxyForUrl(proxy, probeUrl)` 判定并共用 `useSampleAgeNow` 单例时钟：最新一次失败诚实显示「超时」与 `<1分前超时` / `N分前超时` 副标，悬停精确给出超时时刻与上次成功时刻及延迟，绝不把旧延迟当成当前有效数值展示；`📧 邮件专用` 的 993/465 真实故障切换由主进程按需探测负责                                                                                                                                                                                                                                                                          |
| `group-header.tsx`           | 分组标题：名称 / 当前节点 / 数量 / 测速入口；grok / gemini / 邮件 / agy 四个专用组的标题最前面带启用开关（`dedicated-group-switch.tsx`）；agy / grok 组按口径显示「实测」标记并隐藏 mihomo 手动测速                                                                                                                                                                                                                                                                                                                                                          |
| `dedicated-group-switch.tsx` | 专用组启用开关：悬停说明取自 `DEDICATED_GROUPS[id].summary`，切换进行中禁用并在滑块里转圈                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `disabled-group-header.tsx`  | 已关闭专用组的占位标题：置灰组名 +「已关闭 · 不再检测」（切换进行中改为「正在开启… / 正在关闭…」），可在原位置重新开启；不可展开                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `probe-delay-control.tsx`    | 应用层实测 Chip 的共同外壳：短文案 + 色调 + tooltip + 样本年龄；不参与口径换算                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `agy-delay-control.tsx`      | `🎯 agy 专用` 组的延迟展示：只显示**真实 agy 结论**：可用显示秒级 + 距上次探测时间，失败显示「失败」+ 原因，锁区显示「锁区」，未探测显示「—」；该组组头显示「agy 实测」、隐藏 group 手动测速按钮、不渲染 mihomo 详情弹窗/柱图，避免用 gstatic 网络 RTT 冒充 agy 响应时间                                                                                                                                                                                                                                                                                     |
| `grok-delay-control.tsx`     | `grok 专用` 组的延迟展示：只显示**真实 grok.com HEAD 结论**：200 显示毫秒 + 样本年龄，403 显示「403」（Cloudflare 挑战），超时显示「超时」，未探测显示「—」；该组组头显示「grok 实测」、隐藏会误判 403 的 mihomo 手动测速、不渲染 mihomo 详情弹窗                                                                                                                                                                                                                                                                                                            |
| `cursor-uptime-badge.tsx`    | 三组 Cursor 专用组当前激活出口的紧凑连续运行时长徽章（`· 连续 3h 20m`），经 `formatCursorUptimeTooltip` 悬停展示起始时刻、稳定度分档（稳健/观察中/异常）、主进程缓存台账实绩（`近期 N 次 / M 失败`）与 24h 真实强换/孤立断连实损 |
| `cursor-loss-badge.tsx`      | 三组 Cursor 专用组全部叶节点的紧凑行内近 72h 实损/宕机徽标：零实损且零宕机不渲染，有业务实损展示 `· 损 N`，仅节点宕机展示 `· 宕 M`，两者并存展示 `· 损 N/宕 M`（已禁赛/待淘汰标红、其余标琥珀色），悬停经 `formatCursorLossBadgeTooltip` 给出近期损失与宕机摘要 |
| `cursor-node-loss-section.tsx` | 节点详情浮窗内 Cursor 专用组专属的「Cursor 72h 实损」分区：展示稳定度状态标签（金牌/准稳健/待淘汰/已禁赛/观察中）、24h/72h 实损与节点宕机统计及最近最多 5 条倒序时间线（真实故障强切/真实断流/节点宕机） |
| `probe-warmup-chip.tsx`      | 页头「测速预热中」提示；状态来自 `@renderer/hooks/use-probe-warmup`，仅作页头轻提示，`proxy-item.tsx` 卡片始终直接展示真实状态（有延迟显示延迟、超时显示「超时」、未测显示「测试」），仅手动点测速时转圈                                                                                                                                                                                                                                                                                                                                                     |
| `proxy-detail-tooltip.tsx`   | Portal 浮层：展示完整节点名（不省略，支持自适应折行）、协议类型与底层传输层（`TCP` / `UDP`，与「UDP 转发」开关分列展示）、该组探测地址上的测速柱图、探测地址、其它探测地址上的表现（区分「只对该地址不通」与「整个节点不通」）、与最新判定严格对齐的状态栏（经 `resolveProxyTooltipStatus`，组代理不伪造在线），以及对 Cursor 专用组叶节点追加的 `cursor-node-loss-section.tsx` |
| `proxy-setting-drawer.tsx`   | 代理页设置抽屉（含上述 Switch 与延迟测试超时设置：默认 5000ms，清空写 `undefined` 避免写入 `NaN`）                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## 详情弹窗数据源

`proxy-detail-tooltip.tsx` 柱图取 `resolveProbeRecord(proxy, probeUrl).history` 的最近 8 条；样本年龄与过滤由 `@renderer/utils/proxy-delay-sample-age` 提供。

## agy / grok 组数据源

`🎯 agy 专用` / `grok 专用` 不走 mihomo 的延迟样本：`useAgyProbeSnapshot` / `useGrokProbeSnapshot` 每 30s 经 IPC 读取主进程内存快照（`sparkleAgyProbeSnapshot.ts` 的 `getSparkleAgyProbeSnapshot`、`sparkleGrokProbeSnapshot.ts` 的 `getSparkleGrokProbeSnapshot`），节点卡片显示真实请求的 `rttMs` 与「N分前」；grok 的失败样本同时保留 HTTP 状态与原因（403 挑战 / 超时）。无样本显示「未测」/「—」。两组都不显示 mihomo 测速柱图与手动测速按钮。

## gemini专用 组数据源

`gemini专用` **不做任何渲染层特判**，走通用 `fallback` 组渲染：节点延迟直接来自 mihomo provider 的 `https://www.gstatic.com/generate_204` 健康检查样本，与它实际的选路口径一致（成员资格由主进程 vXmutd 地区探测决定，界面只展示存活与延迟）。因此该组保留通用的测速柱图与手动测速按钮。

## 依赖

- `@renderer/utils/proxy-delay-sample-age` — 测速样本年龄、柱图过滤
- `@renderer/utils/agy-probe-display` — agy 实测毫秒 → 秒级文案 / 色调
- `@renderer/utils/grok-probe-display` — grok 实测毫秒 / 403 / 超时 → 文案与色调
- `@renderer/hooks/use-agy-probe-snapshot` — agy 快照轮询
- `@renderer/hooks/use-grok-probe-snapshot` — grok 快照轮询
- `@renderer/hooks/use-cursor-pool-status` — Cursor 稳定池连续运行时长、台账实绩与近 72h 节点实损 60s 低频轮询
- `@sparkle-core/cursorStablePoolHealthCore` — 连续运行时长与悬停实绩格式化纯函数（`formatContinuousDuration`、`formatCursorUptimeTooltip`）
- `@sparkle-core/cursorPoolNodeLossCore` — Cursor 节点近 72h 实损状态与时间线纯格式化函数（`resolveCursorNodeLossStatus`、`formatCursorLossKindLabel`、`formatCursorLossTimestamp`、`formatCursorLossBadgeTooltip`）
- `@sparkle-core/proxyTransportCore` — 节点底层传输协议 `TCP` / `UDP` 单一真源判定（`resolveProxyTransport`）
- `@sparkle-core/dedicatedGroups` — 专用组注册表（组名与开关说明文案）
- `@renderer/pages/proxies.tsx` — 列表容器，传入 `showProxyDetailTooltip` 等 props
