#!/usr/bin/env bash
# [INPUT] scripts/docDrift/docDriftCli.mts (POS: 文档与代码一致性对账的命令行入口，有漂移退出 1) ·
#         scripts/active-session-guard.mts (POS: 运行会话硬门禁 CLI，有活跃会话退出 2，--force / SPARKLE_FORCE_UPGRADE=1 放行) ·
#         scripts/sparkle-pre-install-hygiene.mts (POS: 装前清理：截断过大的生命周期日志、磁盘压力过高就拦下) ·
#         scripts/test-gui-watchdog-fuse.sh (POS: 装前门禁：GUI 看门狗熔断台账不依赖 node 也能计数) ·
#         scripts/evaluate-sparkle-dist-freshness.mts (POS: dist 与当前源码指纹一致退出 0，过期退出 1) ·
#         scripts/install-sparkle-local.sh (POS: 本地安装的唯一入口，可回滚事务) ·
#         scripts/upgrade-sparkle-local.sh (POS: 构建 + 安装的完整本地升级链路) ·
#         scripts/sparkle-data-plane-readiness.mts (POS: 装后数据面就绪探测 SSOT) ·
#         scripts/ciStatusCli.mts (POS: 远程分支 CI 状态提示的命令行入口，对 GitHub 状态徽章发一次限时请求，永远退出 0) ·
#         SPARKLE_AGENT_FORCE_FULL_BUILD · SPARKLE_ALLOW_STALE_BASE · SPARKLE_UPGRADE_ENTRY_LOCK_DIR · 本机 git 里已有的 upstream 引用（只读，不联网）
# [OUTPUT] 一次完整的本地升级（先过文档门禁与运行会话门禁，必要时构建，再安装，再过装后门禁与订阅 due-check）· 日志行
#          AGENT_UPGRADE_RESULT: version=… data_plane=PASS | SKIPPED_ALREADY_HEALTHY · 非零退出 = 升级失败或被拒绝 ·
#          日志行 Remote sync: 本地与远程同步 / 有未推送的提交 / 落后 / 分叉（落后或分叉默认阻断，SPARKLE_ALLOW_STALE_BASE=1 显式绕过）·
#          日志行 CI status: 远程分支的 CI 是 passing / failing / 无状态，或「跳过」（只提示，不影响退出码）
# [POS] Agent 本地升级的唯一入口（SSOT）：入口持原子锁，已有升级在跑就拒绝启动；文档与代码对不上就拒绝升级；
#       默认在清理/构建/安装前执行运行会话硬门禁（检测到 Cursor running 会话或活跃流即拒绝，传 --force 或 SPARKLE_FORCE_UPGRADE=1 可强制跳过）；
#       门禁之后只读校验本地基线：落后或分叉于 upstream 默认阻断构建发布（仅 SPARKLE_ALLOW_STALE_BASE=1 显式绕过），
#       再提示远程分支的 CI 是红是绿（构建与安装开始之前唯一联网的一步，限时、只警告）。
# Usage: bash scripts/agent-sparkle-upgrade.sh [--force]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -f "$ROOT/scripts/lib/login-home.sh" ]]; then
  # shellcheck source=lib/login-home.sh
  source "$ROOT/scripts/lib/login-home.sh"
  sparkle_use_system_rm
fi

log() { echo "[agent-sparkle-upgrade] $*" >&2; }
fail() { log "FAIL: $*"; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force)
      export SPARKLE_FORCE_UPGRADE=1
      shift
      ;;
    *)
      fail "unknown argument: $1 (supported: --force)"
      ;;
  esac
done

# 入口互斥：两个 agent 升级同时跑会并发写 dist 与 /Applications。
# 内部 upgrade-sparkle-local.sh 自己也有锁，但入口层先拦住可以避免「先做一半准备工作再失败」。
# 纯 bash 实现：安装路径上不依赖 `tsx -e` / `node -e` 传参（参数会被当成 node 选项）。
ENTRY_LOCK_DIR="${SPARKLE_UPGRADE_ENTRY_LOCK_DIR:-${TMPDIR:-/tmp}/sparkle-agent-upgrade-entry.lock}"
ENTRY_LOCK_OWNER="$ENTRY_LOCK_DIR/owner"
ENTRY_LOCK_MAX_AGE_SEC=3600

entry_lock_owner_is_active() {
  local text="$1" pid started now
  [[ "$text" =~ pid=([0-9]+) ]] || return 1
  pid="${BASH_REMATCH[1]}"
  [[ "$pid" -gt 0 ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  [[ "$text" =~ started=([0-9]+) ]] || return 1
  started=$(( BASH_REMATCH[1] / 1000 ))
  now="$(date +%s)"
  [[ $(( now - started )) -lt "$ENTRY_LOCK_MAX_AGE_SEC" ]]
}

acquire_entry_lock() {
  local owner_text existing
  owner_text="pid=$$ started=$(($(date +%s) * 1000))"
  if mkdir "$ENTRY_LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$owner_text" > "$ENTRY_LOCK_OWNER"
    return 0
  fi
  existing="$(cat "$ENTRY_LOCK_OWNER" 2>/dev/null || true)"
  if entry_lock_owner_is_active "$existing"; then
    fail "another agent upgrade is already running ($existing) — refusing to start a second one"
  fi
  log "Stale entry lock ($existing) — taking over"
  rm -rf "$ENTRY_LOCK_DIR"
  mkdir "$ENTRY_LOCK_DIR" 2>/dev/null || fail "could not take over entry lock"
  printf '%s\n' "$owner_text" > "$ENTRY_LOCK_OWNER"
  return 0
}
release_entry_lock() { rm -rf "$ENTRY_LOCK_DIR" 2>/dev/null || true; }
handle_entry_signal() { release_entry_lock; exit 130; }
acquire_entry_lock
trap 'release_entry_lock' EXIT
trap 'handle_entry_signal' INT TERM

EXPECTED_VER="$(node -p "require('./package.json').version")"
DIST_APP="$ROOT/dist/mac-arm64/Sparkle.app"
TSX="$ROOT/node_modules/.bin/tsx"

# 文档与代码对不上就拒绝：门禁只读，排在装前清理（会截断日志）之前，被拒绝时没有任何清理、构建或安装发生。
# 它判的是本脚本所在的这份工作树，共享工作区里别的会话写到一半的改动也算在内；遇到这种情况从干净的 git worktree 升级。
log "Pre-install docs/code consistency gate..."
if ! "$TSX" "$ROOT/scripts/docDrift/docDriftCli.mts"; then
  fail "docs drift from the code — fix what is listed above (see scripts/_ARCH.md, section 文档守护), then run again"
fi

log "Pre-install active session guard..."
if ! "$TSX" "$ROOT/scripts/active-session-guard.mts"; then
  fail "active session guard blocked upgrade (re-run with --force or SPARKLE_FORCE_UPGRADE=1 when safe)"
fi

# 本地与远程分叉会在每个工作段里悄悄加重，基于落后分支构建会把已修好的运行包回退掉。
# 落后或分叉默认阻断（退出 1）；只有显式设置 SPARKLE_ALLOW_STALE_BASE=1 才放行并告警。
# 只读、不联网：读的是最近一次 fetch / push 之后的 upstream 引用，不让装包路径上多一个会被代理抖动打断的失败点；
# 代价是看不到远端刚发生的新提交，所以装包前需要先 fetch 并合入 upstream。
report_remote_sync() {
  local upstream counts behind="" ahead="" allow_stale="${SPARKLE_ALLOW_STALE_BASE:-0}"
  upstream="$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)"
  if [[ -z "$upstream" ]]; then
    log "Remote sync: no upstream branch to compare with — skipped"
    return 0
  fi
  counts="$(git rev-list --left-right --count "${upstream}...HEAD" 2>/dev/null || true)"
  read -r behind ahead <<< "$counts"
  if ! [[ "$behind" =~ ^[0-9]+$ && "$ahead" =~ ^[0-9]+$ ]]; then
    log "Remote sync: could not compare with $upstream — skipped"
    return 0
  fi
  if [[ "$behind" -eq 0 && "$ahead" -eq 0 ]]; then
    log "Remote sync: in sync with $upstream (as of the last fetch)"
  elif [[ "$behind" -eq 0 ]]; then
    log "WARN remote sync: $ahead local commit(s) not pushed to $upstream — push so the remote always holds the latest code"
  elif [[ "$ahead" -eq 0 ]]; then
    if [[ "$allow_stale" == "1" ]]; then
      log "WARN remote sync: $upstream has $behind commit(s) this checkout lacks — continuing because SPARKLE_ALLOW_STALE_BASE=1 (building from a stale base is unsafe)"
      return 0
    fi
    log "FAIL remote sync: $upstream has $behind commit(s) this checkout lacks — fast-forward first (git merge --ff-only $upstream), or set SPARKLE_ALLOW_STALE_BASE=1 to override"
    return 1
  else
    if [[ "$allow_stale" == "1" ]]; then
      log "WARN remote sync: DIVERGED from $upstream (behind $behind, ahead $ahead) — continuing because SPARKLE_ALLOW_STALE_BASE=1 (building from a stale base is unsafe)"
      return 0
    fi
    log "FAIL remote sync: DIVERGED from $upstream (behind $behind, ahead $ahead) — merge $upstream before building; never rewrite history or force-push, or set SPARKLE_ALLOW_STALE_BASE=1 to override"
    return 1
  fi
}
if ! report_remote_sync; then
  fail "remote sync gate blocked upgrade — update the branch first (set SPARKLE_ALLOW_STALE_BASE=1 to build from a stale base)"
fi

# 远程分支的 CI 红了没人看到，就会一直红下去，所以每次装包也顺带提示一次它此刻是红是绿。
# 只警告、不拦截；有且只有一行 `CI status:` 日志（取不到或探针没跑起来也说一声「跳过」）。
# 这是构建与安装开始之前唯一联网的一步：对 GitHub 的状态徽章发一次限时的 GET（上限见 ciStatusCore.ts），
# 不走 REST API，不占匿名接口的每小时配额；失败只会多等到时限，不会改变退出码。
report_ci_status() {
  local line
  line="$("$TSX" "$ROOT/scripts/ciStatusCli.mts" 2>/dev/null || true)"
  log "${line:-CI status: probe did not run — skipped}"
}
report_ci_status

log "Pre-install hygiene (journal truncate + disk pressure gate)..."
if ! "$TSX" "$ROOT/scripts/sparkle-pre-install-hygiene.mts"; then
  fail "pre-install hygiene blocked upgrade — free disk space or truncate ~/.sparkle journals"
fi

log "Pre-install GUI watchdog fuse gate..."
bash "$ROOT/scripts/test-gui-watchdog-fuse.sh"

dist_version_matches() {
  [[ -d "$DIST_APP" ]] || return 1
  local built_ver
  built_ver="$(defaults read "$DIST_APP/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo "")"
  [[ "$built_ver" == "$EXPECTED_VER" ]]
}

dist_signature_valid() {
  codesign --verify --deep --strict "$DIST_APP" >/dev/null 2>&1
}

run_post_install_gates() {
  local installed_ver
  installed_ver="$(defaults read /Applications/Sparkle.app/Contents/Info.plist CFBundleShortVersionString 2>/dev/null || echo unknown)"
  [[ "$installed_ver" == "$EXPECTED_VER" ]] || fail "installed version=$installed_ver expected=$EXPECTED_VER"

  log "Post-install data-plane readiness gate (Core Readiness Contract Phase D)..."
  "$TSX" "$ROOT/scripts/sparkle-data-plane-readiness.mts" || fail "data-plane readiness gate failed — mihomo or :7890 not live"

  local macos_major
  macos_major="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)"
  if [[ "${macos_major:-0}" -ge 26 ]]; then
    log "macOS 26: Sparkle GUI may exit after headless bootstrap — checking proxy instead of pgrep"
    local proxy_ok=false
    for _ in $(seq 1 20); do
      if curl -sf --max-time 8 -x http://127.0.0.1:7890 https://www.gstatic.com/generate_204 >/dev/null; then
        proxy_ok=true
        break
      fi
      sleep 2
    done
    [[ "$proxy_ok" == true ]] || fail "macOS 26 post-install: proxy :7890 not reachable after retries"
  else
    pgrep -x Sparkle >/dev/null 2>&1 || fail "Sparkle not running after install"
  fi

  log "Post-install profile due-check..."
  "/Applications/Sparkle.app/Contents/MacOS/Sparkle" --sparkle-profile-update-due >/dev/null 2>&1 || true

  log "AGENT_UPGRADE_RESULT: version=$installed_ver data_plane=PASS"
}

DIST_FRESH=0
if dist_version_matches && dist_signature_valid; then
  if "$TSX" "$ROOT/scripts/evaluate-sparkle-dist-freshness.mts" "$DIST_APP"; then
    DIST_FRESH=1
  else
    log "dist semver/signature OK but source fingerprint stale — full upgrade (DistFreshness gate)"
  fi
fi

if [[ "${SPARKLE_AGENT_FORCE_FULL_BUILD:-}" == "1" ]]; then
  log "SPARKLE_AGENT_FORCE_FULL_BUILD=1 — skipping dist-only install path"
  DIST_FRESH=0
fi

if [[ "$DIST_FRESH" == "1" ]]; then
  log "dist already $EXPECTED_VER with valid signature + fresh source fingerprint — install only"
  SHORT_CIRCUIT_MARKER="${TMPDIR:-/tmp}/sparkle-install-short-circuit.$$"
  rm -f "$SHORT_CIRCUIT_MARKER"
  # `set -e` 下必须显式捕获退出码，否则安装失败会先于下面的分支直接终止脚本。
  install_rc=0
  SPARKLE_INSTALL_SHORT_CIRCUIT_MARKER="$SHORT_CIRCUIT_MARKER" \
    bash "$ROOT/scripts/install-sparkle-local.sh" || install_rc=$?
  # install-sparkle-local.sh 在「已装同款且健康」时短路退出并写该标记：
  # 此时不该再起一次 --sparkle-profile-update-due 第二实例。
  # 后台 worker（订阅定时任务、GUI 看门狗）由安装器自己在预检阶段保证就位，这里不重复安装。
  if [[ -f "$SHORT_CIRCUIT_MARKER" ]]; then
    rm -f "$SHORT_CIRCUIT_MARKER"
    log "Install short-circuited: same build already running — skipping post-install gates"
    log "AGENT_UPGRADE_RESULT: version=$EXPECTED_VER data_plane=SKIPPED_ALREADY_HEALTHY"
    exit 0
  fi
  [[ "$install_rc" -eq 0 ]] || fail "install-sparkle-local.sh failed rc=$install_rc"
  run_post_install_gates
  log "Done. Sparkle $EXPECTED_VER installed; all post gates PASS"
  exit 0
fi

log "dist missing, stale, unsigned, or source fingerprint drift — full upgrade (vite + dir + install + bootstrap gates)"
bash "$ROOT/scripts/upgrade-sparkle-local.sh"
log "AGENT_UPGRADE_RESULT: version=$EXPECTED_VER"
