// [INPUT] index::mainWindow · config::getAppConfig (POS: 应用 / 内核 / 订阅 / 覆写配置读写) ·
//         coreInitialization::startMihomoApiStreams/stopMihomoApiStreams (POS: 内核就绪后的初始化步骤) ·
//         coreLogNotifications::notifyCoreLog (POS: 内核日志驱动的用户通知) ·
//         mihomoApi::getAxios (POS: mihomo 控制器访问层) ·
//         service/api::getCoreStatus/stopCore/ServiceCoreLaunchProfile (POS: service 模式签名 API) ·
//         service/serviceErrors::isServiceConnectionError/isServiceUnavailableSignal (POS: service API 失败的表示与分类) ·
//         service/serviceEventStreams::startServiceCoreEventStream/stopServiceCoreEventStream/subscribeServiceCoreEvents/subscribeServiceCoreEventStream/ServiceCoreEvent (POS: service 事件流) ·
//         serviceCoreLauncher::launchServiceCore/waitForServiceCoreConnection (POS: service 内核的启动前探测与拉起) ·
//         utils/delay::delay · utils/log::appendAppLog/setMihomoLogSource (POS: 应用日志与内核日志)
// [OUTPUT] createServiceCoreSession · ServiceCoreSession · ServiceCoreSessionHost · ServiceCoreStartOutcome
// [POS] service 内核的会话：持有「是否由 App 管理」「数据流是否已建立」「是否启动中」等会话状态，订阅服务的内核事件与事件流连断；
//       事件流重连后若服务在而内核不在，经宿主重新启动内核；服务暂时连不上又不回退时，可先建好恢复通道（openRecoveryChannel）。
//       不决定「服务不可用时怎么办」（那是 serviceModeFallback 的事）。

import { ipcMain } from 'electron'
import { mainWindow } from '..'
import { getAppConfig } from '../config'
import { getCoreStatus, stopCore as stopServiceCore } from '../service/api'
import type { ServiceCoreLaunchProfile } from '../service/api'
import { isServiceConnectionError, isServiceUnavailableSignal } from '../service/serviceErrors'
import {
  startServiceCoreEventStream,
  stopServiceCoreEventStream,
  subscribeServiceCoreEvents,
  subscribeServiceCoreEventStream
} from '../service/serviceEventStreams'
import type { ServiceCoreEvent } from '../service/serviceEventStreams'
import { delay } from '../utils/delay'
import { appendAppLog, setMihomoLogSource } from '../utils/log'
import { startMihomoApiStreams, stopMihomoApiStreams } from './coreInitialization'
import { notifyCoreLog } from './coreLogNotifications'
import { getAxios } from './mihomoApi'
import { launchServiceCore, waitForServiceCoreConnection } from './serviceCoreLauncher'

export interface ServiceCoreSessionHost {
  /** 事件流重连后发现服务在而内核不在时，用来重新启动内核。 */
  startCore(): Promise<Promise<void>[]>
}

export type ServiceCoreStartOutcome = { started: true } | { started: false; error: unknown }

export interface ServiceCoreSession {
  /**
   * 经签名 API 拉起（或接管）service 内核，并等数据流建立。
   * 服务确认连不上时返回 started:false，回退与否由调用方决定；其他错误原样抛出。
   */
  start(
    serviceProfile: ServiceCoreLaunchProfile,
    serviceCoreRunning: boolean
  ): Promise<ServiceCoreStartOutcome>
  /** 停止由本会话管理（或配置为 service 模式）的 service 内核并释放事件通道；停止失败只记日志。 */
  stopManagedCore(): Promise<void>
  /** 停掉 mihomo 数据流并撤销流状态与待执行的重启；direct 模式下流状态本就为空。 */
  suspendStreams(): void
  /** 断开 service 事件流并撤销订阅。 */
  releaseChannel(): void
  /**
   * 服务暂时连不上、又决定不回退时调用：保证事件流在持续重连，服务一回来就按需重新拉起内核。
   * 启动阶段的探测先于事件通道建立，不调用它的话「拒绝回退」之后就没有任何东西会等服务回来。
   */
  openRecoveryChannel(): Promise<void>
}

export function createServiceCoreSession(host: ServiceCoreSessionHost): ServiceCoreSession {
  let serviceCoreStreamsRestartTimer: NodeJS.Timeout | null = null
  let unsubscribeServiceCoreEvents: (() => void) | null = null
  let unsubscribeServiceCoreEventStream: (() => void) | null = null
  let serviceCoreStreamsActive = false
  let serviceCoreStreamsStarting: Promise<void> | null = null
  let lastServiceCoreEventKey = ''
  let serviceCoreStartupActive = false
  let serviceCoreManaged = false
  let serviceCoreReconnectResumePromise: Promise<void> | null = null

  function ensureServiceCoreEventHandler(): void {
    if (!unsubscribeServiceCoreEvents) {
      unsubscribeServiceCoreEvents = subscribeServiceCoreEvents((event) =>
        handleServiceCoreEvent(event)
      )
    }
    if (!unsubscribeServiceCoreEventStream) {
      unsubscribeServiceCoreEventStream = subscribeServiceCoreEventStream((state) =>
        handleServiceCoreEventStreamState(state)
      )
    }
  }

  function releaseServiceCoreEventHandler(): void {
    if (unsubscribeServiceCoreEvents) {
      unsubscribeServiceCoreEvents()
      unsubscribeServiceCoreEvents = null
    }
    if (unsubscribeServiceCoreEventStream) {
      unsubscribeServiceCoreEventStream()
      unsubscribeServiceCoreEventStream = null
    }
  }

  /** 刷新失败只是沿用旧的控制器客户端，不挡住通知用户与拉起数据流。 */
  async function refreshControllerClient(): Promise<void> {
    await getAxios(true).catch(() => undefined)
  }

  async function handleServiceCoreEvent(event: ServiceCoreEvent): Promise<void> {
    if (event.type === 'log') {
      notifyCoreLog(event)
      return
    }

    if (isDuplicateServiceCoreEvent(event)) {
      return
    }

    await appendAppLog(
      `[Manager]: Service core event: ${event.type}${event.pid ? `, pid: ${event.pid}` : ''}${event.error ? `, error: ${event.error}` : ''}\n`
    )

    mainWindow?.webContents.send('core-status-changed', event)

    switch (event.type) {
      case 'started':
        serviceCoreManaged = true
        await refreshControllerClient()
        mainWindow?.webContents.send('core-started', event)
        mainWindow?.webContents.send('groupsUpdated')
        mainWindow?.webContents.send('rulesUpdated')
        ipcMain.emit('updateTrayMenu')
        void ensureServiceCoreStreamsStarted().catch((error) => {
          void appendAppLog(`[Manager]: start service core streams failed, ${error}\n`)
        })
        break
      case 'takeover':
      case 'ready':
        serviceCoreManaged = true
        await refreshControllerClient()
        mainWindow?.webContents.send('core-started', event)
        mainWindow?.webContents.send('groupsUpdated')
        mainWindow?.webContents.send('rulesUpdated')
        ipcMain.emit('updateTrayMenu')
        scheduleServiceCoreStreamsRestart()
        break
      case 'exited':
      case 'failed':
      case 'restart_failed':
        stopMihomoApiStreams()
        serviceCoreStreamsActive = false
        setMihomoLogSource('out')
        mainWindow?.webContents.send('core-stopped', event)
        if (event.type === 'failed' || event.type === 'restart_failed') {
          serviceCoreManaged = false
        }
        if (event.type === 'restart_failed') {
          mainWindow?.webContents.reload()
        }
        break
      case 'stopped':
        serviceCoreManaged = false
        serviceCoreStreamsActive = false
        mainWindow?.webContents.send('core-stopped', event)
        break
    }
  }

  async function handleServiceCoreEventStreamState(
    state: 'connected' | 'disconnected'
  ): Promise<void> {
    await appendAppLog(`[Manager]: Service core event stream ${state}\n`)
    if (state !== 'connected') {
      return
    }
    if (serviceCoreStartupActive || serviceCoreReconnectResumePromise) {
      return
    }

    serviceCoreReconnectResumePromise = resumeServiceCoreAfterReconnect()
    try {
      await serviceCoreReconnectResumePromise
    } finally {
      serviceCoreReconnectResumePromise = null
    }
  }

  async function resumeServiceCoreAfterReconnect(): Promise<void> {
    await delay(500)
    if (serviceCoreStartupActive) {
      return
    }

    const { corePermissionMode = 'elevated' } = await getAppConfig()
    if (corePermissionMode !== 'service') {
      return
    }

    try {
      await getCoreStatus()
      return
    } catch (error) {
      if (isServiceConnectionError(error)) {
        return
      }
    }

    await appendAppLog(`[Manager]: Service reconnected without running core, starting core\n`)
    const promises = await host.startCore()
    await Promise.all(promises)
    mainWindow?.webContents.send('core-started')
  }

  function isDuplicateServiceCoreEvent(event: ServiceCoreEvent): boolean {
    const key =
      event.seq !== undefined
        ? `seq:${event.seq}`
        : [event.type, event.time, event.pid ?? '', event.old_pid ?? '', event.error ?? ''].join(
            '|'
          )
    if (key === lastServiceCoreEventKey) {
      return true
    }
    lastServiceCoreEventKey = key
    return false
  }

  function scheduleServiceCoreStreamsRestart(): void {
    if (serviceCoreStreamsRestartTimer) {
      clearTimeout(serviceCoreStreamsRestartTimer)
    }

    serviceCoreStreamsRestartTimer = setTimeout(() => {
      serviceCoreStreamsRestartTimer = null
      restartServiceCoreStreams().catch((error) => {
        void appendAppLog(`[Manager]: restart service core streams failed, ${error}\n`)
      })
    }, 300)
  }

  async function restartServiceCoreStreams(): Promise<void> {
    stopMihomoApiStreams()
    serviceCoreStreamsActive = false
    await ensureServiceCoreStreamsStarted()
  }

  function clearStreamsRestartTimer(): void {
    if (serviceCoreStreamsRestartTimer) {
      clearTimeout(serviceCoreStreamsRestartTimer)
      serviceCoreStreamsRestartTimer = null
    }
  }

  async function ensureServiceCoreStreamsStarted(): Promise<void> {
    clearStreamsRestartTimer()
    if (serviceCoreStreamsActive) {
      return
    }
    if (serviceCoreStreamsStarting) {
      return serviceCoreStreamsStarting
    }

    serviceCoreStreamsStarting = (async () => {
      await refreshControllerClient()
      await startMihomoApiStreams()
      setMihomoLogSource('ws')
      serviceCoreStreamsActive = true
    })()

    try {
      await serviceCoreStreamsStarting
    } finally {
      serviceCoreStreamsStarting = null
    }
  }
  async function start(
    serviceProfile: ServiceCoreLaunchProfile,
    serviceCoreRunning: boolean
  ): Promise<ServiceCoreStartOutcome> {
    ensureServiceCoreEventHandler()
    serviceCoreStartupActive = true
    try {
      await startServiceCoreEventStream()
      await launchServiceCore(serviceProfile, serviceCoreRunning)
      serviceCoreManaged = true
    } catch (error) {
      if (!isServiceUnavailableSignal(error)) {
        throw error
      }
      const probe = await waitForServiceCoreConnection(error)
      if (!probe.reachable) {
        return { started: false, error: probe.error }
      }
      await startServiceCoreEventStream()
      await launchServiceCore(serviceProfile, probe.running)
      serviceCoreManaged = true
    } finally {
      serviceCoreStartupActive = false
    }
    await ensureServiceCoreStreamsStarted()
    return { started: true }
  }

  function releaseChannel(): void {
    stopServiceCoreEventStream()
    releaseServiceCoreEventHandler()
  }

  async function openRecoveryChannel(): Promise<void> {
    ensureServiceCoreEventHandler()
    await startServiceCoreEventStream()
  }

  async function stopManagedCore(): Promise<void> {
    const { corePermissionMode = 'elevated' } = await getAppConfig()
    if (!serviceCoreManaged && corePermissionMode !== 'service') return

    try {
      await stopServiceCore()
    } catch (error) {
      await appendAppLog(`[Manager]: stop service core failed, ${error}\n`)
    } finally {
      serviceCoreManaged = false
      releaseChannel()
    }
  }

  function suspendStreams(): void {
    stopMihomoApiStreams()
    serviceCoreStreamsActive = false
    clearStreamsRestartTimer()
  }

  return { start, stopManagedCore, suspendStreams, releaseChannel, openRecoveryChannel }
}
