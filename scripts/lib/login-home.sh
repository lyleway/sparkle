#!/usr/bin/env bash
# [INPUT] macOS 目录服务（`dscl` 读登录用户的 NFSHomeDirectory）
# [OUTPUT] sparkle_pin_login_home: 把 HOME 钉到登录用户的真实家目录（读不到或目录不存在就保持原值）·
#          sparkle_use_system_rm: 本机 PATH 命中 Homebrew 废纸篓 rm 包装器时仅对当前脚本切回 /bin/rm（保留沙箱桩）
# [POS] 沙箱 shell（IDE agent）会改写 $HOME，而本机 PATH 也可能把 Homebrew 废纸篓包装器排在 /bin/rm 之前；
#       安装/升级脚本通过本库钉住真实家目录与系统 /bin/rm，避免读空目录或把事务/构建临时目录误丢废纸篓。

sparkle_pin_login_home() {
  local login_home
  login_home="$(dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null | sed 's/^NFSHomeDirectory: //')"
  if [[ -n "$login_home" && -d "$login_home" ]]; then
    export HOME="$login_home"
  fi
}

sparkle_use_system_rm() {
  case "$(command -v rm 2>/dev/null || true)" in
    /opt/homebrew/bin/rm | /opt/Homebrew/bin/rm | /usr/local/bin/rm)
      if [[ -x /bin/rm ]]; then
        # shellcheck disable=SC2329
        rm() { /bin/rm "$@"; }
      fi
      ;;
  esac
}
