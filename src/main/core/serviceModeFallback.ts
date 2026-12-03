// [INPUT] index::mainWindow · config::getAppConfig/patchAppConfig (POS: 应用 / 内核 / 订阅 / 覆写配置读写) ·
//         resolve/floatingWindow::floatingWindow (POS: 悬浮窗) ·
//         service/fallback::shouldSkipServiceUnavailableFallback (POS: service 不可用时的回退策略) ·
//         service/serviceEventStreams::stopServiceSysproxyEventStream (POS: service 事件流) ·
//         serviceCoreSession::ServiceCoreSession (POS: service 内核的会话) ·
//         utils/log::appendAppLog/setMihomoLogSource (POS: 应用日志与内核日志) ·
//         utils/notification::showNotification (POS: 应用通知)
// [OUTPUT] createServiceModeFallback · ServiceModeFallback · ServiceModeFallbackHost
// [POS] 「服务不可用」之后的执行者：把仍指向服务的内核、系统代理、DNS 模式改回非服务模式并重启内核，通知并重载窗口。
//       是否真的不可用由 service/ 的触发层判定，本模块只执行。

import { mainWindow } from '..'
import { getAppConfig, patchAppConfig } from '../config'
import { floatingWindow } from '../resolve/floatingWindow'
import { shouldSkipServiceUnavailableFallback } from '../service/fallback'
import { stopServiceSysproxyEventStream } from '../service/serviceEventStreams'
import { appendAppLog, setMihomoLogSource } from '../utils/log'
import { showNotification } from '../utils/notification'
import type { ServiceCoreSession } from './serviceCoreSession'

export interface ServiceModeFallbackHost {
  startCore(detached?: boolean): Promise<Promise<void>[]>
  session: Pick<ServiceCoreSession, 'suspendStreams' | 'releaseChannel'>
}

export interface ServiceModeFallback {
  /** 启动内核时发现 service 不可用：改为非服务模式并以 elevated 重新启动。 */
  fallbackToElevatedCore(detached: boolean, reason: unknown): Promise<Promise<void>[]>
  /** 服务不可用触发层的处理器：把所有仍指向服务的模式改回非服务模式；同一时刻只执行一次。 */
  handleServiceUnavailable(reason: unknown): Promise<void>
}

export function createServiceModeFallback(host: ServiceModeFallbackHost): ServiceModeFallback {
  let serviceUnavailableModeFallbackPromise: Promise<void> | null = null

  async function fallbackToElevatedCore(
    detached: boolean,
    reason: unknown
  ): Promise<Promise<void>[]> {
    await appendAppLog(`[Manager]: Service unavailable, fallback to elevated core, ${reason}\n`)
    host.session.releaseChannel()
    await patchAppConfig({ corePermissionMode: 'elevated' })
    mainWindow?.webContents.send('appConfigUpdated')
    floatingWindow?.webContents.send('appConfigUpdated')
    void showNotification({ title: '服务不可用，已切换到非服务模式' })
    return host.startCore(detached)
  }

  async function fallbackUnavailableServiceModes(reason: unknown): Promise<void> {
    const appConfig = await getAppConfig()
    const { sysProxy, corePermissionMode = 'elevated', autoSetDNSMode = 'none' } = appConfig
    const useServiceCore = corePermissionMode === 'service'
    const useServiceSysProxy = sysProxy?.settingMode === 'service'
    const useServiceDNS = autoSetDNSMode === 'service'

    if (!useServiceCore && !useServiceSysProxy && !useServiceDNS) {
      return
    }

    await appendAppLog(`[Manager]: Service unavailable, fallback service modes, ${reason}\n`)

    if (useServiceCore) {
      host.session.suspendStreams()
      host.session.releaseChannel()
      setMihomoLogSource('out')
    }

    if (useServiceSysProxy) {
      stopServiceSysproxyEventStream()
    }

    await patchAppConfig({
      ...(useServiceCore ? { corePermissionMode: 'elevated' as const } : {}),
      ...(useServiceSysProxy && sysProxy
        ? {
            sysProxy: {
              ...sysProxy,
              settingMode: 'exec' as const,
              guard: false,
              guardNotify: false
            }
          }
        : {}),
      ...(useServiceDNS ? { autoSetDNSMode: 'exec' as const } : {})
    })

    mainWindow?.webContents.send('appConfigUpdated')
    floatingWindow?.webContents.send('appConfigUpdated')

    try {
      if (useServiceCore) {
        const promises = await host.startCore()
        await Promise.all(promises)
        mainWindow?.webContents.send('core-started')
      }
      void showNotification({ title: '服务不可用，已切换到非服务模式' })
    } finally {
      mainWindow?.webContents.reload()
      floatingWindow?.webContents.reload()
    }
  }

  async function handleServiceUnavailable(reason: unknown): Promise<void> {
    if (shouldSkipServiceUnavailableFallback()) {
      await appendAppLog(
        `[Manager]: skip service unavailable fallback during app update, ${reason}\n`
      )
      return
    }

    if (!serviceUnavailableModeFallbackPromise) {
      serviceUnavailableModeFallbackPromise = fallbackUnavailableServiceModes(reason).finally(
        () => {
          serviceUnavailableModeFallbackPromise = null
        }
      )
    }

    return serviceUnavailableModeFallbackPromise
  }

  return { fallbackToElevatedCore, handleServiceUnavailable }
}
