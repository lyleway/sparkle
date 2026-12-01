/** Detect zombie /tmp/sparkle-mihomo-api.sock that blocks direct controller bind. */

export interface StaleMihomoApiSocketInput {
  exists: boolean
  probeError: string | null
}

export function shouldRemoveStaleMihomoApiSocket(input: StaleMihomoApiSocketInput): boolean {
  if (!input.exists) {
    return false
  }
  if (!input.probeError) {
    return false
  }
  const normalized = input.probeError.toLowerCase()
  return (
    normalized.includes('econnrefused') ||
    normalized.includes('enotconn') ||
    normalized.includes('socket hang up')
  )
}

export function formatStaleMihomoApiSocketAction(
  socketPath: string,
  input: StaleMihomoApiSocketInput
): string | null {
  if (!shouldRemoveStaleMihomoApiSocket(input)) {
    return null
  }
  return `remove stale mihomo api socket ${socketPath} (${input.probeError})`
}

/**
 * 提权删除的硬时限。删除发生在升级已退出 GUI、停掉内核之后，一个无人应答的密码框
 * 会让整台机器一直没有代理；到点就放弃，是否真的碍事由随后的健康门禁裁决。
 * 不能写成 0：Node 把 0 当作「不限时」。
 */
export const ADMIN_REMOVE_TIMEOUT_MS = 60_000

export type StaleSocketRemoval =
  | { kind: 'removed' }
  | { kind: 'removed-with-admin' }
  | { kind: 'left-in-place'; reason: string }

export interface StaleSocketRemovalDeps {
  unlink: (socketPath: string) => void
  /** 以管理员身份删除（会弹系统密码框）；超过 timeoutMs 必须抛错，不能继续等。 */
  adminRemove: (socketPath: string, timeoutMs: number) => void
  /** 非交互模式（SPARKLE_NONINTERACTIVE=1）下绝不弹框。 */
  nonInteractive: boolean
}

const PERMISSION_DENIED_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM'])

function isPermissionDenied(error: unknown): boolean {
  return (
    error instanceof Error &&
    PERMISSION_DENIED_CODES.has((error as NodeJS.ErrnoException).code ?? '')
  )
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 删除僵尸 socket。只有权限不足（root 属主的残留）才考虑提权，而提权是整个升级里唯一会等人的动作：
 * 非交互模式不弹框，交互模式也有硬时限。删不掉只是把文件留在原地、不抛错，不阻断升级。
 */
export function removeStaleMihomoApiSocket(
  socketPath: string,
  deps: StaleSocketRemovalDeps
): StaleSocketRemoval {
  try {
    deps.unlink(socketPath)
    return { kind: 'removed' }
  } catch (error) {
    if (!isPermissionDenied(error)) {
      return { kind: 'left-in-place', reason: messageOf(error) }
    }
  }
  if (deps.nonInteractive) {
    return {
      kind: 'left-in-place',
      reason: `permission denied and non-interactive mode forbids elevation — run: sudo rm -f ${socketPath}`
    }
  }
  try {
    deps.adminRemove(socketPath, ADMIN_REMOVE_TIMEOUT_MS)
    return { kind: 'removed-with-admin' }
  } catch (adminError) {
    return { kind: 'left-in-place', reason: `admin remove failed: ${messageOf(adminError)}` }
  }
}
