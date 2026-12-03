// [INPUT] child_process · elevationCommandCore::buildElevationInvocation (POS: 提权子进程调用的纯构造) ·
//         sharedOperation::createSharedOperations (POS: 按键共享并按引用计数取消的异步操作)
// [OUTPUT] createSubprocessElevator · SubprocessElevator
// [POS] 以子进程方式提权（macOS osascript / Linux pkexec）的生命周期。授权框是用户可见的单例资源：
//       相同调用同时只弹一个；没人回应有兜底时限；等待者全部离开或超时即终止子进程，授权框随之关闭，不残留、不叠加。

import { execFile } from 'child_process'
import { promisify } from 'util'
import { buildElevationInvocation, type SubprocessElevationPlatform } from './elevationCommandCore'
import { createSharedOperations } from './sharedOperation'

const execFilePromise = promisify(execFile)

const platformLabels: Record<SubprocessElevationPlatform, string> = {
  darwin: 'macOS',
  linux: 'Linux'
}

export interface SubprocessElevator {
  /**
   * 以管理员身份执行命令。`waiter` 中止时只让本次调用以其原因拒绝（不加前缀、不改写），
   * 没有其他调用者还在等同一个授权框时，子进程随之被终止。
   */
  run(
    platform: SubprocessElevationPlatform,
    command: string,
    args: string[],
    waiter?: AbortSignal
  ): Promise<void>
}

/** execFile 因 timeout 终止子进程时，错误带 killed 标记。 */
function isTimedOut(error: unknown): boolean {
  return error instanceof Error && 'killed' in error && error.killed === true
}

function describeFailure(error: unknown, backstopMs: number): string {
  if (isTimedOut(error)) {
    return `等待授权超过 ${Math.round(backstopMs / 1000)} 秒，已取消`
  }
  return error instanceof Error ? error.message : String(error)
}

export function createSubprocessElevator(backstopMs: number): SubprocessElevator {
  const operations = createSharedOperations()

  return {
    async run(platform, command, args, waiter) {
      const invocation = buildElevationInvocation(platform, command, args)
      try {
        await operations.run(
          JSON.stringify(invocation),
          (signal) =>
            execFilePromise(invocation.file, invocation.args, { timeout: backstopMs, signal }),
          waiter
        )
      } catch (error) {
        if (waiter?.aborted) {
          throw error
        }
        throw new Error(
          `${platformLabels[platform]} 提权执行失败：${describeFailure(error, backstopMs)}`
        )
      }
    }
  }
}
