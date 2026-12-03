// [INPUT] sys/macos26ElectronMitigationCore::isMacOs26OrNewer (POS: macOS 26 Electron 兼容处置)
// [OUTPUT] decideServiceFallback · ServiceInstallState · ServiceFallbackInput · ServiceFallbackVerdict ·
//          ServiceFallbackRefusalReason
// [POS] 「service 不可用时能否改回非服务模式」的政策（纯函数）：macOS 26 上非服务模式不是受支持的运行方式（启动迁移会在服务
//       二进制存在时把 elevated 内核改回 service）；服务只要装着（不论当前是否在跑），改回非服务模式只会换来反复的密码弹窗与
//       断连，所以一律拒绝；macOS 15 及以下、非 macOS、或服务根本没装时才允许。

import { isMacOs26OrNewer } from '../sys/macos26ElectronMitigationCore'

export type ServiceInstallState =
  | 'running'
  | 'stopped'
  | 'not-installed'
  | 'paused'
  | 'unknown'
  | 'need-init'

export interface ServiceFallbackInput {
  platform: NodeJS.Platform
  osRelease: string
  installState: ServiceInstallState
}

export type ServiceFallbackRefusalReason = 'macos26-service-installed'

export type ServiceFallbackVerdict =
  | { allowed: true }
  | { allowed: false; reason: ServiceFallbackRefusalReason }

export function decideServiceFallback(input: ServiceFallbackInput): ServiceFallbackVerdict {
  if (isMacOs26OrNewer(input.platform, input.osRelease) && input.installState !== 'not-installed') {
    return { allowed: false, reason: 'macos26-service-installed' }
  }
  return { allowed: true }
}
