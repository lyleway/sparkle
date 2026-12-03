// [INPUT] coreInitialization::completeCoreInitialization/startMihomoApiStreamsWithGrace/waitForMihomoReady (POS: 内核就绪后的初始化步骤) ·
//         coreLogNotifications::flushDirectCoreLogNotifications/handleDirectCoreLogData/resetDirectCoreLogBuffer (POS: 内核日志驱动的用户通知) ·
//         coreRetryBudget::takeCoreRetry (POS: 直启内核的自动重启预算) · factory::getRuntimeConfig (POS: runtime 配置生成) ·
//         process-control::stopChildProcess (POS: 内核子进程终止) ·
//         startup-chain::createProviderInitializationTracker/isControllerListenError/isControllerReadyLog/isUpdaterFinishedLog (POS: 内核启动参数、环境与启动日志判定) ·
//         startupHook::CoreHookWaiter (POS: 内核启动钩子文件) · tunStartupGuard::watchTunStartupLogLine (POS: TUN 启动守卫) ·
//         utils/dirs::ensureLogDir (POS: 应用目录与路径常量) · utils/log::appendAppLog/createLogWritable (POS: 应用日志与内核日志) ·
//         utils/notification::showNotification (POS: 应用通知)
// [OUTPUT] createDirectCoreProcess · DirectCoreProcess · DirectCoreHost · DirectCoreLaunchOptions
// [POS] 非 service 模式（elevated / detached）的 mihomo 子进程：spawn、设置优先级、把输出接到日志、按钩子或日志判定就绪，
//       意外退出时在重启预算内自动重启；持有当前子进程引用，终止由本模块负责。

import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import os from 'os'
import { ensureLogDir } from '../utils/dirs'
import { appendAppLog, createLogWritable } from '../utils/log'
import { showNotification } from '../utils/notification'
import {
  completeCoreInitialization,
  startMihomoApiStreamsWithGrace,
  waitForMihomoReady
} from './coreInitialization'
import {
  flushDirectCoreLogNotifications,
  handleDirectCoreLogData,
  resetDirectCoreLogBuffer
} from './coreLogNotifications'
import { takeCoreRetry } from './coreRetryBudget'
import { getRuntimeConfig } from './factory'
import { stopChildProcess } from './process-control'
import {
  createProviderInitializationTracker,
  isControllerListenError,
  isControllerReadyLog,
  isUpdaterFinishedLog
} from './startup-chain'
import type { CoreHookWaiter } from './startupHook'
import { watchTunStartupLogLine } from './tunStartupGuard'

export interface DirectCoreHost {
  startCore(): Promise<Promise<void>[]>
  stopCore(force?: boolean): Promise<void>
  restartCore(): Promise<void>
}

export interface DirectCoreLaunchOptions {
  corePath: string
  spawnArgs: string[]
  env: Record<string, string | undefined>
  detached: boolean
  mihomoCpuPriority: Priority
  coreStartupMode: 'post-up' | 'log'
  hookWaiter: CoreHookWaiter | undefined
  logLevel: LogLevel | undefined
}

export interface DirectCoreProcess {
  /** 启动内核子进程；返回的 Promise 数组在内核就绪（或 detached 时立即）后才会完成。 */
  launch(options: DirectCoreLaunchOptions): Promise<Promise<void>[]>
  /** 终止仍存活的子进程；已被标记为终止的子进程保留引用，网络检测据此判断需要重启。 */
  stop(): Promise<void>
  current(): ChildProcess | undefined
}

export function createDirectCoreProcess(host: DirectCoreHost): DirectCoreProcess {
  let current: ChildProcess | undefined

  async function launch({
    corePath,
    spawnArgs,
    env,
    detached,
    mihomoCpuPriority,
    coreStartupMode,
    hookWaiter,
    logLevel
  }: DirectCoreLaunchOptions): Promise<Promise<void>[]> {
    let initialized = false
    const providerTracker = createProviderInitializationTracker(await getRuntimeConfig())
    ensureLogDir()
    const stdout = createLogWritable('core', 'info')
    const stderr = createLogWritable('core', 'error')
    resetDirectCoreLogBuffer()

    const child = spawn(corePath, spawnArgs, {
      detached: detached,
      stdio: detached ? 'ignore' : undefined,
      env: env
    })
    current = child
    hookWaiter?.attachProcess(child)
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority[mihomoCpuPriority])
      } catch (error) {
        await appendAppLog(`[Manager]: set core priority failed, ${error}\n`)
      }
    }
    if (detached) {
      child.unref()
      return new Promise((resolve) => {
        resolve([new Promise(() => {})])
      })
    }
    child.on('close', async (code, signal) => {
      flushDirectCoreLogNotifications()
      await appendAppLog(`[Manager]: Core closed, code: ${code}, signal: ${signal}\n`)
      if (takeCoreRetry()) {
        await appendAppLog(`[Manager]: Try Restart Core\n`)
        await host.restartCore()
      } else {
        await host.stopCore()
      }
    })
    child.stdout?.pipe(stdout)
    child.stderr?.pipe(stderr)
    child.stdout?.on('data', handleDirectCoreLogData)
    child.stderr?.on('data', handleDirectCoreLogData)

    const handleCoreOutput = async (
      str: string,
      reject: (reason?: unknown) => void
    ): Promise<void> => {
      if (isControllerListenError(str)) {
        reject(`控制器监听错误:\n${str}`)
      }

      if (isUpdaterFinishedLog(str)) {
        try {
          await host.stopCore(true)
          const promises = await host.startCore()
          await Promise.all(promises)
        } catch (e) {
          void showNotification({ title: '内核启动出错', body: `${e}`, variant: 'danger' })
        }
      }
    }

    const waitForCoreReadyByLog = (): Promise<Promise<void>[]> => {
      let controllerReady = false

      return new Promise((resolve, reject) => {
        child.stdout?.on('data', async (data) => {
          const str = data.toString()
          await handleCoreOutput(str, reject)

          if (!controllerReady && isControllerReadyLog(str)) {
            controllerReady = true
            resolve([
              new Promise((resolve, reject) => {
                const handleProviderInitialization = async (logLine: string): Promise<void> => {
                  providerTracker.track(logLine)

                  watchTunStartupLogLine(logLine)

                  if (providerTracker.isReady(logLine)) {
                    await waitForMihomoReady()
                    initialized = true
                    completeCoreInitialization(logLevel)
                      .then(() => resolve())
                      .catch(reject)
                  }
                }

                child.stdout?.on('data', (data) => {
                  if (!initialized) {
                    handleProviderInitialization(data.toString()).catch(reject)
                  }
                })
              })
            ])
            await startMihomoApiStreamsWithGrace()
          }
        })
      })
    }

    const waitForCoreReadyByHook = (): Promise<Promise<void>[]> => {
      if (!hookWaiter) return waitForCoreReadyByLog()

      return new Promise((resolve, reject) => {
        child.stdout?.on('data', (data) => {
          handleCoreOutput(data.toString(), reject).catch(reject)
        })

        hookWaiter.promise
          .then(async () => {
            initialized = true
            void startMihomoApiStreamsWithGrace()
            resolve([completeCoreInitialization(logLevel)])
          })
          .catch(reject)
      })
    }

    return coreStartupMode === 'post-up' ? waitForCoreReadyByHook() : waitForCoreReadyByLog()
  }

  async function stop(): Promise<void> {
    if (current && !current.killed) {
      await stopChildProcess(current)
      current = undefined
    }
  }

  return { launch, stop, current: () => current }
}
