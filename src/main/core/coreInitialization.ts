// [INPUT] index::mainWindow · coreLifecycle::runPostCoreReadyLifecycle (POS: 内核就绪后的卫生操作（fake-ip 缓存清理）) ·
//         coreRetryBudget::resetCoreRetryBudget (POS: 直启内核的自动重启预算) ·
//         mihomoApi::startMihomoTraffic/startMihomoConnections/startMihomoLogs/startMihomoMemory/stopMihomoTraffic… (POS: mihomo 控制器访问层) ·
//         resolve/gistApi::uploadRuntimeConfig (POS: Gist 运行时配置上传) ·
//         tunStartupGuard::verifyTunAfterCoreReady (POS: TUN 启动守卫) · utils/delay::delay ·
//         utils/log::appendAppLog/setMihomoLogSource (POS: 应用日志与内核日志)
// [OUTPUT] startMihomoApiStreams · stopMihomoApiStreams · startMihomoApiStreamsWithGrace · completeCoreInitialization ·
//          waitForMihomoReady
// [POS] 内核就绪后的初始化步骤，direct 与 service 两种内核共用：mihomo 数据流（traffic / connections / logs / memory）的启停、
//       等控制器可用、通知界面刷新，并触发就绪后卫生与 TUN 校验。

import { mainWindow } from '..'
import { uploadRuntimeConfig } from '../resolve/gistApi'
import { delay } from '../utils/delay'
import { appendAppLog, setMihomoLogSource } from '../utils/log'
import { runPostCoreReadyLifecycle } from './coreLifecycle'
import { resetCoreRetryBudget } from './coreRetryBudget'
import {
  mihomoGroups,
  patchMihomoConfig,
  startMihomoConnections,
  startMihomoLogs,
  startMihomoMemory,
  startMihomoTraffic,
  stopMihomoConnections,
  stopMihomoLogs,
  stopMihomoMemory,
  stopMihomoTraffic
} from './mihomoApi'
import { verifyTunAfterCoreReady } from './tunStartupGuard'

export async function startMihomoApiStreams(): Promise<void> {
  await startMihomoTraffic()
  await startMihomoConnections()
  await startMihomoLogs()
  await startMihomoMemory()
  resetCoreRetryBudget()
}

export function stopMihomoApiStreams(): void {
  stopMihomoTraffic()
  stopMihomoConnections()
  stopMihomoLogs()
  stopMihomoMemory()
}

export async function startMihomoApiStreamsWithGrace(timeoutMs = 10_000): Promise<void> {
  try {
    await Promise.race([
      startMihomoApiStreams(),
      delay(timeoutMs).then(() => {
        throw new Error(`startMihomoApiStreams timed out after ${timeoutMs}ms`)
      })
    ])
  } catch (error) {
    await appendAppLog(
      `[Manager]: ${error instanceof Error ? error.message : String(error)} (continuing core init)\n`
    )
  }
}

export async function completeCoreInitialization(logLevel?: LogLevel): Promise<void> {
  const tasks: Promise<unknown>[] = [
    delay(100).then(async () => {
      mainWindow?.webContents.send('groupsUpdated')
      mainWindow?.webContents.send('rulesUpdated')
    }),
    uploadRuntimeConfig()
  ]

  if (logLevel) {
    tasks.push(delay(100).then(() => patchMihomoConfig({ 'log-level': logLevel })))
  }

  await Promise.all(tasks)
  setMihomoLogSource('ws')
  void runPostCoreReadyLifecycle()
  void delay(5_000).then(() => verifyTunAfterCoreReady())
}

export async function waitForMihomoReady(): Promise<void> {
  const maxRetries = 30
  const retryInterval = 100

  for (let i = 0; i < maxRetries; i++) {
    try {
      await mihomoGroups()
      break
    } catch (error) {
      await delay(retryInterval)
    }
  }
}
