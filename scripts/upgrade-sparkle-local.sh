#!/usr/bin/env bash
# Build Sparkle (vite + electron-builder dir) and install to /Applications.
# SSOT for local dev upgrades — avoids stale asar, Gatekeeper flash-exit, and ditto overlay.
#
# Usage: bash scripts/upgrade-sparkle-local.sh
# Requires: pnpm, network for electron-builder deps scan (~2min first time after clean)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# shellcheck source=lib/login-home.sh
source "$ROOT/scripts/lib/login-home.sh"
sparkle_use_system_rm

fail() { echo "[upgrade-sparkle] FAIL: $*" >&2; exit 1; }
log() { echo "[upgrade-sparkle] $*" >&2; }

# 原子互斥：并发构建会同时 rm -rf dist 与 /Applications，把 asar 写坏，
# App 启动即退且无日志。用 mkdir 的原子性做锁；持有者已死或超时才接管，避免残留锁永久卡死。
# 全部用纯 bash 判定：安装/构建路径上出现 `tsx -e` 传参会把参数当 node 选项而崩溃。
LOCK_DIR="${SPARKLE_UPGRADE_LOCK_DIR:-${TMPDIR:-/tmp}/sparkle-agent-upgrade.lock}"
LOCK_OWNER="$LOCK_DIR/owner"
LOCK_MAX_AGE_SEC=3600

lock_pid_of() {
  local text="$1"
  [[ "$text" =~ pid=([0-9]+) ]] && echo "${BASH_REMATCH[1]}" || echo ""
}

lock_started_sec_of() {
  local text="$1"
  if [[ "$text" =~ started=([0-9]+) ]]; then
    echo "$(( BASH_REMATCH[1] / 1000 ))"
  else
    echo ""
  fi
}

lock_owner_is_active() {
  local text="$1" pid started now
  pid="$(lock_pid_of "$text")"
  started="$(lock_started_sec_of "$text")"
  [[ -n "$pid" && "$pid" -gt 0 ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  [[ -n "$started" ]] || return 1
  now="$(date +%s)"
  [[ $(( now - started )) -lt "$LOCK_MAX_AGE_SEC" ]]
}

acquire_upgrade_lock() {
  local owner_text owner_text_existing
  owner_text="pid=$$ started=$(($(date +%s) * 1000))"
  # 父目录可能因 TMPDIR 变化或清理而消失；先确保存在，否则 mkdir 永久失败。
  mkdir -p "$(dirname "$LOCK_DIR")" 2>/dev/null || true
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$owner_text" > "$LOCK_OWNER" 2>/dev/null || true
    log "Upgrade lock acquired (${LOCK_DIR})"
    return 0
  fi
  owner_text_existing="$(cat "$LOCK_OWNER" 2>/dev/null || true)"
  if lock_owner_is_active "$owner_text_existing"; then
    fail "another upgrade is already running (${owner_text_existing}) — refusing to run concurrently; wait for it or remove $LOCK_DIR if you are sure it is dead"
  fi
  log "Stale upgrade lock detected (${owner_text_existing:-unreadable}) — taking over"
  rm -rf "$LOCK_DIR" 2>/dev/null || true
  mkdir -p "$(dirname "$LOCK_DIR")" 2>/dev/null || true
  mkdir "$LOCK_DIR" 2>/dev/null || fail "could not take over upgrade lock at $LOCK_DIR"
  printf '%s\n' "$owner_text" > "$LOCK_OWNER" 2>/dev/null || true
  return 0
}
UPGRADE_LOCK_HELD=0
release_upgrade_lock() {
  if [[ "$UPGRADE_LOCK_HELD" == "1" ]]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    UPGRADE_LOCK_HELD=0
  fi
}
acquire_upgrade_lock
UPGRADE_LOCK_HELD=1

# pnpm 垫片目录由本脚本创建，也由本脚本在退出时删除（成功、失败、被信号打断都一样），临时目录里不留东西。
PNPM_SHIM_DIR=""
cleanup_on_exit() {
  release_upgrade_lock
  if [[ -n "$PNPM_SHIM_DIR" ]]; then
    rm -rf "$PNPM_SHIM_DIR" 2>/dev/null || true
    PNPM_SHIM_DIR=""
  fi
}
# INT/TERM 必须「清理后退出」，否则进程会带着已释放的锁继续跑，形成并发写窗口。
handle_upgrade_signal() {
  cleanup_on_exit
  exit 130
}
trap 'cleanup_on_exit' EXIT
trap 'handle_upgrade_signal' INT TERM

# electron-builder 26 node module collector runs `pnpm list --depth Infinity`.
# A stale system pnpm (e.g. /usr/local/bin/pnpm v7) exits 1 → collector fails with no fallback.
# package.json pins pnpm@11.1.1 — prepend a corepack wrapper so `which pnpm` resolves correctly.
resolve_corepack_bin() {
  local node_bin d nvm_corepack
  if [[ -n "${SPARKLE_COREPACK_BIN:-}" && -x "${SPARKLE_COREPACK_BIN}" ]]; then
    echo "${SPARKLE_COREPACK_BIN}"
    return 0
  fi
  if command -v corepack >/dev/null 2>&1; then
    command -v corepack
    return 0
  fi
  node_bin="$(command -v node 2>/dev/null || true)"
  if [[ -n "$node_bin" ]]; then
    d="$(dirname "$node_bin")"
    if [[ -x "${d}/corepack" ]]; then
      echo "${d}/corepack"
      return 0
    fi
  fi
  nvm_corepack="${HOME}/.nvm/versions/node/$(node -p 'process.version.slice(1)' 2>/dev/null)/bin/corepack"
  if [[ -x "$nvm_corepack" ]]; then
    echo "$nvm_corepack"
    return 0
  fi
  return 1
}

ensure_electron_builder_pnpm() {
  local pm_ver corepack_bin resolved_ver
  pm_ver="$(node -p "(require('./package.json').packageManager||'pnpm@11.1.1').split('@')[1]")"
  corepack_bin="$(resolve_corepack_bin || true)"
  [[ -n "$corepack_bin" ]] || fail "corepack not found — required for pnpm@${pm_ver} (electron-builder node module collector)"
  "$corepack_bin" enable >/dev/null 2>&1 || true
  "$corepack_bin" prepare "pnpm@${pm_ver}" --activate
  PNPM_SHIM_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sparkle-pnpm-shim.XXXXXX")"
  printf '#!/usr/bin/env bash\nexec "%s" pnpm "$@"\n' "$corepack_bin" > "${PNPM_SHIM_DIR}/pnpm"
  chmod +x "${PNPM_SHIM_DIR}/pnpm"
  export PATH="${PNPM_SHIM_DIR}:${PATH}"
  resolved_ver="$(pnpm --version 2>/dev/null || echo unknown)"
  [[ "$resolved_ver" == "$pm_ver" ]] || fail "pnpm shim version=$resolved_ver expected=$pm_ver (PATH/corepack mismatch)"
  log "electron-builder pnpm shim active: $resolved_ver"
}

EXPECTED_VER="$(node -p "require('./package.json').version")"
DIST_ARM64="$ROOT/dist/mac-arm64"
APP="$DIST_ARM64/Sparkle.app"

log "Building Sparkle $EXPECTED_VER (electron-vite + electron-builder dir)..."
export SPARKLE_UPGRADE_TARGET_VERSION="$EXPECTED_VER"

if [[ -f "$ROOT/extra/sidecar/mihomo" ]]; then
  export SKIP_PREPARE=1
  log "SKIP_PREPARE=1 (extra/sidecar/mihomo present — skip GitHub sidecar re-download)"
fi

pnpm run write-build-stamp

log "Cleaning out/ (stale chunk hashes break asar packaging)..."
rm -rf "$ROOT/out"

pnpm exec electron-vite build

log "Stage-A bundle gate (out/main, fail-fast before electron-builder)..."
"$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/verify-sparkle-main-bundle.mts" "$ROOT/out/main"

# Stale dist/mac-arm64 (e.g. interrupted packaging leaves Electron.app only) causes
# @electron/osx-sign "Sparkle.app could not be found" — always clean before dir build.
log "Cleaning $DIST_ARM64 (avoid stale Electron.app signing race)..."
rm -rf "$DIST_ARM64"

# Adhoc deep sign only — matches electron-builder.yml mac.identity: "-"
export CSC_IDENTITY_AUTO_DISCOVERY=false

ensure_electron_builder_pnpm

run_electron_builder_dir() {
  # GitHub releases via TUN often hit 600s got timeout; npmmirror is the stable fallback.
  export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
  npx electron-builder --publish never --mac dir
}

if ! run_electron_builder_dir; then
  log "electron-builder --mac dir failed — retry once after clean..."
  rm -rf "$DIST_ARM64"
  run_electron_builder_dir || fail "electron-builder --mac dir failed twice (see log above)"
fi

[[ -d "$APP" ]] || fail "missing $APP after build (dist may have Electron.app only)"

BUILT_VER="$(defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo "")"
[[ "$BUILT_VER" == "$EXPECTED_VER" ]] || fail "version mismatch: package.json=$EXPECTED_VER dist=$BUILT_VER"

if ! codesign --verify --deep --strict "$APP" >/dev/null 2>&1; then
  fail "dist app signature invalid after build — afterSign deepSignMac.cjs may have failed"
fi

# Stage-B bundle gate — same SSOT collector as stage A (scripts/sparkleMainAsarSourceCore.ts)
log "Stage-B bundle gate (app.asar, post electron-builder)..."
"$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/verify-sparkle-main-asar.mts" "$APP/Contents/Resources/app.asar"

log "Writing dist source fingerprint meta (DistFreshness gate SSOT)..."
"$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/write-sparkle-dist-build-meta.mts" "$APP"

# Meta is written after electron-builder afterSign — re-deep-sign so install gate passes.
log "Re-signing after build-meta write (deepSignMac parity)..."
codesign --deep --force --sign - "$APP"
xattr -cr "$APP" 2>/dev/null || true
if ! codesign --verify --deep --strict "$APP" >/dev/null 2>&1; then
  fail "dist app signature invalid after build-meta re-sign"
fi

log "Build OK ($BUILT_VER). Installing..."

# Build keeps the caller's HOME (toolchain lookup); install gates must read the real user home.
sparkle_pin_login_home

SPARKLE_LOG_DIR="$HOME/Library/Application Support/sparkle/logs"

# App 日志按天分文件，只能按修改时间取最新；文件名由 App 生成（ASCII），find 做不到按时间排序。
latest_app_log() {
  # shellcheck disable=SC2012
  ls -t "$SPARKLE_LOG_DIR"/app-*.log 2>/dev/null | head -1 || true
}

APP_LOG="$(latest_app_log)"
INSTALL_GATE_SINCE_LINE=0
if [[ -n "$APP_LOG" && -f "$APP_LOG" ]]; then
  INSTALL_GATE_SINCE_LINE="$(wc -l < "$APP_LOG" | tr -d ' ')"
  log "Install gate: snapshot app log at line=$INSTALL_GATE_SINCE_LINE ($APP_LOG)"
fi

bash "$ROOT/scripts/install-sparkle-local.sh"

log "Post-install checks..."
VER="$(defaults read /Applications/Sparkle.app/Contents/Info.plist CFBundleShortVersionString 2>/dev/null || echo unknown)"
[[ "$VER" == "$EXPECTED_VER" ]] || fail "installed version=$VER expected=$EXPECTED_VER"

MACOS_PRODUCT_MAJOR="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)"
# Headless bootstrap is the macOS 26 default; macos26ForceGui keeps the GUI process (and PostCoreBootstrap) alive.
MACOS26_FORCE_GUI=false
if grep -Eq '^macos26ForceGui:[[:space:]]*true[[:space:]]*$' "$HOME/Library/Application Support/sparkle/config.yaml" 2>/dev/null; then
  MACOS26_FORCE_GUI=true
fi
if [[ "${MACOS_PRODUCT_MAJOR:-0}" -ge 26 && "$MACOS26_FORCE_GUI" != true ]]; then
  log "Post-install: macOS 26 headless path (GUI may exit after bootstrap)"
  headless_ok=0
  for _ in $(seq 1 30); do
    APP_LOG="$(latest_app_log)"
    if [[ -n "$APP_LOG" && -f "$APP_LOG" ]]; then
      headless_ok="$(
        "$ROOT/node_modules/.bin/tsx" -e "
          import { readFileSync } from 'node:fs';
          import { hasMacOs26HeadlessBootstrapCompleteSinceLine } from './scripts/upgradeSparklePostInstallGateCore.ts';
          const text = readFileSync(process.argv[1], 'utf8');
          process.stdout.write(
            hasMacOs26HeadlessBootstrapCompleteSinceLine(text, Number(process.argv[2])) ? '1' : '0',
          );
        " "$APP_LOG" "$INSTALL_GATE_SINCE_LINE"
      )"
      [[ "$headless_ok" == "1" ]] && break
    fi
    sleep 2
  done
  [[ "$headless_ok" == "1" ]] || fail "macOS 26 headless bootstrap not logged — check $APP_LOG"
  curl -sf --max-time 10 -x http://127.0.0.1:7890 https://www.gstatic.com/generate_204 >/dev/null \
    || fail "macOS 26 post-install: proxy :7890 not reachable after headless bootstrap"
  log "macOS 26 headless post-install OK (bootstrap log + proxy :7890)"
  log "Done. Sparkle $VER installed (headless); proxy via sparkle-service"
  exit 0
fi

if ! pgrep -x Sparkle >/dev/null 2>&1; then
  fail "Sparkle not running after install — see install-sparkle log above"
fi

if ! "$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/sparkle-mihomo-close-smoke.mts" >/dev/null 2>&1; then
  log "WARN: mihomo close API smoke not ready yet (direct or service path)"
else
  log "mihomo close API OK (direct or service path)"
fi

# PostCoreBootstrap must reach "mihomo API ready", otherwise post-core services never start.
if [[ -z "${SPARKLE_LOG_DIR:-}" ]]; then
  SPARKLE_LOG_DIR="$HOME/Library/Application Support/sparkle/logs"
fi
if [[ -z "${APP_LOG:-}" ]]; then
  APP_LOG="$(latest_app_log)"
fi
if [[ -n "$APP_LOG" ]]; then
  # 不就绪就停下留现场，由操作者读日志定位根因：自动重启 App 重试会把「装一次」变成「反复启停」，
  # 而且没有静默标记时 App 会被退出确认框拦住，重启并不会真的发生。
  log "Waiting for PostCoreBootstrap mihomo API ready (up to 90s)..."
  bootstrap_state="wait"
  for _ in $(seq 1 18); do
    if [[ -f "$APP_LOG" ]]; then
      bootstrap_state="$(
        "$ROOT/node_modules/.bin/tsx" -e "
          import { readFileSync } from 'node:fs';
          import {
            countPostCoreBootstrapFailuresSinceLine,
            hasMihomoApiReadySinceLine,
          } from './scripts/upgradeSparklePostInstallGateCore.ts';
          const text = readFileSync(process.argv[1], 'utf8');
          const since = Number(process.argv[2]);
          if (countPostCoreBootstrapFailuresSinceLine(text, since) > 0) {
            process.stdout.write('fail');
          } else if (hasMihomoApiReadySinceLine(text, since)) {
            process.stdout.write('ok');
          } else {
            process.stdout.write('wait');
          }
        " "$APP_LOG" "$INSTALL_GATE_SINCE_LINE"
      )"
      [[ "$bootstrap_state" == "ok" ]] && break
    fi
    sleep 5
    APP_LOG="$(latest_app_log)"
  done
  [[ "$bootstrap_state" == "ok" ]] || fail "PostCoreBootstrap not ready within 90s (state=${bootstrap_state}) — check $APP_LOG"
  log "PostCoreBootstrap OK (mihomo API ready)"
else
  log "WARN: no sparkle app-*.log yet — skip PostCoreBootstrap gate"
fi

log "Done. Sparkle $VER running from /Applications/Sparkle.app"
