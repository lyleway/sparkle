// [INPUT] 无
// [OUTPUT] UserCancelledError · isUserCancelledError
// [POS] 「用户在系统授权框里点了取消」的统一识别：各平台措辞不同（macOS 的 -128、Linux 的 dismissed 等），
//       识别后统一成 UserCancelledError，调用方据此区分「取消」与「真实失败」。

export class UserCancelledError extends Error {
  constructor(message = '用户取消操作') {
    super(message)
    this.name = 'UserCancelledError'
  }
}

const cancelMarkers = ['用户已取消', 'User canceled', '(-128)', 'user cancelled', 'dismissed']

export function isUserCancelledError(error: unknown): boolean {
  if (error instanceof UserCancelledError) {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return cancelMarkers.some((marker) => message.includes(marker))
}
