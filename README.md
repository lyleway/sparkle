# Sparkle

<h3 align="center">Another <a href="https://github.com/MetaCubeX/mihomo">Mihomo</a> GUI</h3>

<p align="center">
  <a href="https://github.com/xishang0128/sparkle/releases">
    <img src="https://img.shields.io/github/release/xishang0128/sparkle/all.svg">
  </a>
  <a href="https://t.me/+y7rcYjEKIiI1NzZl">
    <img src="https://img.shields.io/badge/Telegram-Group-blue?logo=telegram">
  </a>
</p>

## 特性

- [x] 开箱即用，无需服务模式的 Tun
- [x] 多种配色主题可选，UI 焕然一新
- [x] 支持大部分 Mihomo 常用配置修改
- [x] 内置稳定版和预览版 Mihomo 内核
- [x] 通过 WebDAV 一键备份和恢复配置
- [x] 强大的覆写功能，任意修订配置文件
- [x] 深度集成 Sub-Store，轻松管理订阅
- [x] **构建标识 Chip**（代理组旁 `YYYY.MMDD.HHMM`，便于确认本地安装版本）

## 开发

本项目为自用，绝大部分 pr 可能都不会合并，你可以自行 fork 修改。

### 环境要求

- **Node.js**: >= 20.0.0 (推荐使用 LTS 版本)
- **pnpm**: >= 9.0.0 (必需)
- **Git**: 最新版本

### 技术架构

Sparkle 基于 Electron + React + TypeScript 构建

#### 前端技术栈

- **React 19** - 用户界面框架
- **TypeScript** - 类型安全的 JavaScript
- **HeroUI (NextUI)** - UI 组件库
- **Tailwind CSS** - 原子化 CSS 框架
- **Monaco Editor** - 代码编辑器

#### 后端技术栈

- **Electron** - 应用主进程
- **Mihomo Core** - 代理内核
- **sysproxy-go** - 系统代理集成

### 快速开始

1. **克隆项目**

```bash
git clone https://github.com/xishang0128/sparkle.git
cd sparkle
```

2. **安装依赖**

```bash
pnpm install
```

3. **处理 Electron 安装问题**（如果遇到 pnpm dev 等命令无法成功运行）

```bash
# 如果 Electron 没有正确安装，执行以下命令
cd node_modules/electron
node install.js
cd ../..
```

4. **启动开发服务器**

```bash
pnpm dev
```

### 注意事项

windows 开发时可能会出现页面白屏，关闭 tun（虚拟网卡）即可

### 项目结构

```
sparkle/
├── src/
│   ├── main/               # Electron 主进程
│   │   ├── core/           # 内核管理
│   │   ├── config/         # 配置管理
│   │   ├── resolve/        # 解析器
│   │   ├── sys/            # 系统集成
│   │   └── utils/          # 工具函数
│   ├── renderer/           # Electron 渲染进程（前端界面）
│   │   ├── src/
│   │   │   ├── assets/     # 静态资源
│   │   │   ├── components/ # React 组件
│   │   │   ├── pages/      # 页面组件
│   │   │   ├── hooks/      # 自定义 hooks
│   │   │   ├── routes/     # 路由配置
│   │   │   └── utils/      # 前端工具
│   │   └── index.html      # 渲染进程入口 HTML
│   ├── preload/            # Electron 预加载脚本（进程间通信桥梁）
│   │   ├── index.ts        # 预加载脚本主文件
│   │   └── index.d.ts      # 预加载脚本类型定义
│   └── shared/             # 共享资源
│       ├── types           # 全局类型定义
│       └── buildStamp.ts   # 构建标识（write-build-stamp 生成）
├── resources/              # 应用资源文件
├── build/                  # 构建配置
├── extra/                  # 额外资源
├── dist/                   # 构建输出目录
├── electron-builder.yml    # 打包配置
├── package.json            # 项目配置
└── README.md               # 项目说明
```

详见 [ARCHITECTURE.md](ARCHITECTURE.md)。

### 可用脚本

#### 开发命令

- `pnpm dev` - 启动开发服务器（前端热重载，后端需要手动重启）
- `pnpm typecheck` - TypeScript 类型检查
- `pnpm typecheck:node` - 主进程类型检查
- `pnpm typecheck:web` - 渲染进程类型检查
- `pnpm lint` - 运行代码检查
- `pnpm format` - 格式化代码
- `pnpm test:node-quality` - 核心纯函数单测（含 P16/P17/P18 partition · transport ingest）
- `pnpm run check:docs` - 文档与代码一致性对账：文件头、`_ARCH.md`、`ARCHITECTURE.md` 里点了名的东西必须真实存在，有漂移列明并退出 1（`agent:upgrade:mac` 装包前先跑它）
- `pnpm write-build-stamp` - 写入 `src/shared/buildStamp.ts`（`dev`/`build:*` 已自动调用）

#### 构建命令

- `pnpm build:win` - 构建 Windows 版本
- `pnpm build:mac` - 构建 macOS 版本（含 pkg）
- `pnpm run upgrade:mac` - **本地 dev 一条龙**：编译 + 安装到 `/Applications`
- `pnpm run agent:upgrade:mac` - **Agent SSOT**：先过文档门禁，再 dist 就绪则仅 install，否则 full upgrade + post gate（自动化推荐）
- `pnpm build:linux` - 构建 Linux 版本

#### 其他命令

- `pnpm prepare` - 准备构建环境
- `pnpm postinstall` - 安装 Electron 依赖

### 构建发布

#### 环境准备

根据目标平台准备相应的构建环境：

**Windows 构建：**

```bash
pnpm build:win
```

**macOS 构建：**

```bash
pnpm build:mac
```

**Linux 构建：**

```bash
pnpm build:linux
```

**指定架构：**

```bash
pnpm build:win --x64/--arm64
pnpm build:mac --arm64/--x64
pnpm build:linux --x64/--arm64
```

**指定产物类型：**

```bash
pnpm build:win 7z/nsis
pnpm build:linux deb/rpm/pacman
pnpm build:mac pkg/dmg
```

**指定架构和产物类型：**

```bash
pnpm build:win 7z --x64
pnpm build:mac pkg --arm64
pnpm build:linux deb --x64
```

#### 构建产物

- **Windows**: `.exe` 安装包和 `.7z` 便携版
- **macOS**: `.pkg` 安装包
- **Linux**: `.deb`、`.rpm`、`.pkg.tar.zst(pacman)` 等格式

#### macOS 本地升级（必读）

**Agent / 自动化（推荐）**：

```bash
cd /path/to/sparkle
pnpm run agent:upgrade:mac
```

必须经 `pnpm run` 启动（`upgrade:mac` 同理），不要直接用 `bash` 运行脚本：electron-builder 靠 pnpm 注入的环境变量识别包管理器，裸跑会退回 npm 的依赖收集路径，慢到不可用（原因与实测见 [scripts/\_ARCH.md](scripts/_ARCH.md) 的「Agent 升级」一节）。

逻辑：先跑文档与代码一致性门禁（`pnpm run check:docs`，对不上就拒绝升级，此时没有任何清理、构建或安装发生）、本地与远程基线门禁（只读不联网；落后或分叉默认阻断并给出快进/合并命令，仅 `SPARKLE_ALLOW_STALE_BASE=1` 显式绕过）、装前卫生与 GUI 看门狗熔断门禁；若 `dist/mac-arm64/Sparkle.app` 版本已匹配、签名有效且源码指纹未过期 → 仅 `install-sparkle-local.sh`；否则 → `upgrade-sparkle-local.sh`。装后跑数据面就绪门禁（`sparkle-data-plane-readiness.mts`）与 profile due-check。入口持原子锁，已有升级在跑时直接拒绝启动。

**人工 dev 一条龙**：

```bash
cd /path/to/sparkle
pnpm run upgrade:mac
```

脚本 `scripts/upgrade-sparkle-local.sh` 的流程：vite 编译 → **`rm -rf dist/mac-arm64`** → electron-builder dir（`mac.identity: "-"` + deepSign · 打包前 `beforePack` 钩子确认 `extra/sidecar/mihomo` 在位，缺了直接拒绝并写明补救办法 · 失败自动重试）→ **`verify-sparkle-main-asar.mts`**（SSOT asar 门禁）→ 安装到 `/Applications` → **PostCoreBootstrap 就绪门控**（日志出现 `mihomo API ready` · 90s）→ Finder 启动。网络不可达时：`SKIP_PREPARE=1 pnpm run upgrade:mac`。

**仅安装已构建 dist**：`bash scripts/install-sparkle-local.sh`——整个安装是一个可回滚的事务：新包先在 `/Applications` 同目录暂存并校验，再用两次 `rename` 换装，过门禁（代理端口 + 数据面；service 模式再要求新内核与 TUN 监听）才提交，否则自动换回旧版并重新拉起。退出码：`0` 成功（含「同一份字节已装好且健康」的空操作）· `1` 失败（系统未变或已恢复）· `3` 新包被门禁拒绝并已回滚 · `4` 自动回滚失败（需人工，现场保留）。每一步写入 `~/.sparkle/install-last.log`；`SPARKLE_FORCE_REINSTALL=1` 强制重装。

**禁止**：

1. **禁止** `ditto` / `cp -R` **覆盖**旧 app（DYLD Team ID 不一致）
2. **禁止** 跳过 `electron-vite build` 只跑 electron-builder（asar 缺新代码）
3. **禁止** install 后二次 `codesign`（CDHash 变 · Gatekeeper 批准作废）
4. **禁止** `~/Applications/Sparkle.app` 与 `/Applications` 并存（split-brain）

**pkg 流程**（可选）：`pnpm run build:mac` → `sudo rm -rf /Applications/Sparkle.app` → `sudo installer -pkg dist/sparkle-macos-*-arm64.pkg -target /`

**升级后配置**：`~/Library/Application Support/sparkle/config.yaml` 通常保留；若目录被清空或首次安装，会写入 `src/main/utils/template.ts` 默认值。安装状态（CDHash 等）在 **`~/.sparkle/`**（与 Application Support 分离），重装 app 一般不删。

### 代理页 UI

以下功能默认 **开启**（`src/main/utils/template.ts`）；可在 **代理页 → 设置抽屉** 关闭：

| 配置键                        | 说明                              |
| ----------------------------- | --------------------------------- |
| `showProxyDetailTooltip`      | hover 节点 **600ms** 显示详情弹窗 |
| `showGroupSelectedProxy`      | 代理组卡片显示当前选中子节点      |
| `rememberProxyGroupOpenState` | 记住代理组展开状态（默认关）      |

组件与数据流见 [src/renderer/src/components/proxies/\_ARCH.md](src/renderer/src/components/proxies/_ARCH.md)。

### 常见问题

#### 包管理器要求

本项目使用 pnpm 作为包管理器。

确保使用 pnpm 9.0.0 或更高版本：

```bash
pnpm --version
```

#### Node.js 版本要求

确保使用 Node.js 20.0.0 或更高版本：

```bash
node --version
```

#### 开发环境问题

- 确保 Node.js 版本 >= 20.0.0
- 使用 pnpm 进行依赖管理

### 贡献指南

1. Fork 本仓库
2. 创建功能分支 (`git checkout -b feature/AmazingFeature`)
3. 提交更改 (`git commit -m 'Add some AmazingFeature'`)
4. 推送分支 (`git push origin feature/AmazingFeature`)
5. 创建 Pull Request

### 开发注意事项

- 请确保代码通过 ESLint 检查
- 提交前运行 `pnpm format` 格式化代码
- 遵循现有的代码风格和命名规范
- 添加新功能时请更新相关文档
- 主进程代码修改后需要重启开发服务器
- 渲染进程代码支持热重载
- 所有命令都使用 pnpm 执行
- 修改类型定义后需要重启 TypeScript 服务
- 预加载脚本修改后需要重启应用

## Star History

<a href="https://www.star-history.com/#xishang0128/sparkle&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=xishang0128/sparkle&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=xishang0128/sparkle&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=xishang0128/sparkle&type=Date" />
 </picture>
</a>
