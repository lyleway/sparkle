// [INPUT] child_process · @uruhalushia/sparkle-native (POS: 管理员判定与 Windows 原生提权) ·
//         subprocessElevation::createSubprocessElevator (POS: 授权框子进程的单飞、兜底时限与终止)
// [OUTPUT] execWithElevation · ElevationOptions
// [POS] 提权执行的唯一入口：Windows 走原生提权，macOS / Linux 走授权框子进程。授权框是用户可见的单例资源：
//       相同调用同时只弹一个，没人回应不会无限等待，调用者取消时授权框随之关闭。

import { execFile } from 'child_process'
import { promisify } from 'util'
import {
  isRunningAsAdmin as nativeIsRunningAsAdmin,
  runElevated
} from '@uruhalushia/sparkle-native'
import { createSubprocessElevator } from './subprocessElevation'

const execFilePromise = promisify(execFile)

/** 授权框无人回应的兜底时限；调用者想等得更短，传自己的 signal。 */
const subprocessElevationBackstopMs = 120_000
const windowsAdminExecTimeoutMs = 30_000

const subprocessElevator = createSubprocessElevator(subprocessElevationBackstopMs)

export interface ElevationOptions {
  /**
   * 调用者不再等待授权结果时中止它：没有其他调用者在等同一个授权框时，授权框随之关闭，
   * 本次调用以 signal 的原因拒绝。仅 macOS / Linux 生效，Windows 的原生提权不可中断。
   */
  signal?: AbortSignal
}

let isAdminCached: boolean | null = null

async function isRunningAsAdmin(): Promise<boolean> {
  if (isAdminCached !== null) {
    return isAdminCached
  }

  try {
    isAdminCached = nativeIsRunningAsAdmin()
  } catch {
    isAdminCached = false
  }
  return isAdminCached
}

async function execElevatedOnWindows(command: string, args: string[]): Promise<void> {
  try {
    if (await isRunningAsAdmin()) {
      await execFilePromise(command, args, { timeout: windowsAdminExecTimeoutMs })
    } else {
      const exitCode = runElevated(command, args)
      if (exitCode !== 0) {
        throw new Error(`exit code ${exitCode}`)
      }
    }
  } catch (error) {
    throw new Error(
      `Windows 提权执行失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
}

export async function execWithElevation(
  command: string,
  args: string[],
  options: ElevationOptions = {}
): Promise<void> {
  if (process.platform === 'win32') {
    await execElevatedOnWindows(command, args)
  } else if (process.platform === 'darwin' || process.platform === 'linux') {
    await subprocessElevator.run(process.platform, command, args, options.signal)
  }
}
