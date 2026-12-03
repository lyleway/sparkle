// [INPUT] shellQuote (POS: POSIX sh 单引号转义)
// [OUTPUT] buildElevationInvocation · ElevationInvocation · SubprocessElevationPlatform
// [POS] 提权子进程调用的纯构造：把「以管理员身份执行 command args」翻译成 macOS 的 osascript 授权框调用或
//       Linux 的 pkexec 调用，参数经两层转义后原样到达目标命令。不含 IO。

import { shellQuote } from './shellQuote'

export type SubprocessElevationPlatform = 'darwin' | 'linux'

export interface ElevationInvocation {
  file: string
  args: string[]
}

/** AppleScript 字符串字面量里需要转义的只有反斜杠与双引号。 */
function appleScriptQuote(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function buildElevationInvocation(
  platform: SubprocessElevationPlatform,
  command: string,
  args: string[]
): ElevationInvocation {
  if (platform === 'linux') {
    return { file: 'pkexec', args: [command, ...args] }
  }
  const shellCommand = [command, ...args].map(shellQuote).join(' ')
  return {
    file: 'osascript',
    args: [
      '-e',
      `do shell script "${appleScriptQuote(shellCommand)}" with administrator privileges`
    ]
  }
}
