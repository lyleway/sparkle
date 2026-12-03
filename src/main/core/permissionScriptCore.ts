// [INPUT] 无
// [OUTPUT] buildCorePermissionScript · CorePermissionAction · CorePermissionPlatform
// [POS] 内核 setuid 授权 / 撤销的 sh 脚本构造：目标路径只作为位置参数传入（`sh -c <脚本> sh <路径…>`），
//       脚本文本里不拼接任何路径，因此任意路径都不会被 shell 解释。不含 IO。

export type CorePermissionAction = 'grant' | 'revoke'
export type CorePermissionPlatform = 'darwin' | 'linux'

/** 授权后内核文件的属主：macOS 交给 admin 组，Linux 交给 root 组。 */
const grantedOwner: Record<CorePermissionPlatform, string> = {
  darwin: 'root:admin',
  linux: 'root:root'
}

/** 对每个路径独立处理并汇总退出码：某个内核失败不影响其余内核，整体仍以失败返回。 */
export function buildCorePermissionScript(
  action: CorePermissionAction,
  platform: CorePermissionPlatform
): string {
  const step =
    action === 'grant'
      ? `chown ${grantedOwner[platform]} "$path" && chmod +sx "$path"`
      : 'chmod a-s "$path"'
  return `status=0; for path in "$@"; do ${step} || status=1; done; exit $status`
}
