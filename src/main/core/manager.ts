// [INPUT] config::getAppConfig/getControledMihomoConfig/getProfileConfig/patchAppConfig (POS: 应用 / 内核 / 订阅 / 覆写配置读写) ·
//         coreLifecycle::runPostCoreReadyLifecycle/setPendingCoreReadyReason (POS: 内核就绪后的卫生操作（fake-ip 缓存清理）) ·
//         factory::generateProfile/getRuntimeConfig/loadRuntimeConfigFromDisk (POS: runtime 配置生成) ·
//         mihomoApi::startMihomoTraffic/startMihomoConnections/startMihomoLogs/startMihomoMemory… (POS: mihomo 控制器访问层) ·
//         network::recoverDNS/setPublicDNS/startNetworkDetection/stopNetworkDetection (POS: 默认网卡、公共 DNS 与网络状态检测) ·
//         postCoreBootstrap::waitForMihomoControllerReady (POS: 内核就绪后的启动编排) ·
//         process-control::stopChildProcess (POS: 内核子进程终止) ·
//         profileCheckRetry::checkProfileWithRetry (POS: 内核启动前的配置校验重试) ·
//         resolve/floatingWindow::floatingWindow (POS: 悬浮窗) ·
//         resolve/gistApi::uploadRuntimeConfig (POS: Gist 运行时配置上传) ·
//         resolve/trafficMonitor::startMonitor (POS: 流量监视子进程) ·
//         service/api::getCoreStatus/startCore/restartCore/stopCore… (POS: service 模式签名 API) ·
//         service/serviceAvailability::setServiceUnavailableFallbackHandler (POS: 服务不可用的触发与探测) ·
//         service/serviceErrors::isServiceConnectionError/isServiceUnavailableError (POS: service API 失败的表示与分类) ·
//         service/serviceEventStreams::startServiceCoreEventStream/stopServiceCoreEventStream/stopServiceSysproxyEventStream/subscribeServiceCoreEvents… (POS: service 事件流) ·
//         service/fallback::clearAppUpdateServiceFallbackPause/getServiceFallbackPolicy/shouldSkipServiceUnavailableFallback (POS: service 不可用时的回退策略) ·
//         service/manager::serviceStatus (POS: service 密钥管理与初始化) ·
//         serviceCoreProviderParityCore::resolveExpectedProxyProviderIds/collectRunningProxyProviderIds/formatProviderParityMismatchLog/shouldRestartServiceCoreForProviderParity (POS: service 内核 provider 一致性判定) ·
//         startup-chain::createCoreEnvironment/createCoreSpawnArgs/createProviderInitializationTracker/isControllerListenError… (POS: 内核启动参数、环境与启动日志判定) ·
//         startupHook::createCoreHookWaiter/createCoreStartupHook (POS: 内核启动钩子文件) ·
//         tunStartupGuard::ensureTunCorePermissionBeforeStart/resetTunStartupGuardState/verifyTunAfterCoreReady/watchTunStartupLogLine (POS: TUN 启动守卫) ·
//         utils/dirs::dataDir/coreLogPath/ensureLogDir/mihomoCorePath… (POS: 应用目录与路径常量) ·
//         utils/log::appendAppLog/createLogWritable/setMihomoLogSource (POS: 应用日志与内核日志) ·
//         utils/notification::dismissNotification/showNotification/AppNotificationPayload/AppNotificationVariant (POS: 应用通知) ·
//         utils/switchTiming::timeSwitchOperation (POS: 切换类操作耗时日志)
// [OUTPUT] startCore · stopCore · restartCore · keepCoreAlive · quitWithoutCore · startNetworkDetection
// [POS] mihomo 内核进程生命周期：启动（先生成配置并校验通过才停旧核）、停止、重启、守护与退出；service 模式经签名 API 控制特权内核。

import { ChildProcess, spawn } from 'child_process'
import { dataDir, coreLogPath, ensureLogDir, mihomoCorePath } from '../utils/dirs'
import { generateProfile, getRuntimeConfig } from './factory'
import { getAppConfig, getControledMihomoConfig, getProfileConfig, patchAppConfig } from '../config'
import { app, ipcMain } from 'electron'
import {
  startMihomoTraffic,
  startMihomoConnections,
  startMihomoLogs,
  startMihomoMemory,
  stopMihomoConnections,
  stopMihomoTraffic,
  stopMihomoLogs,
  stopMihomoMemory,
  patchMihomoConfig,
  mihomoGroups,
  mihomoProxyProviders
} from './mihomoApi'
import { readFile, rm, writeFile } from 'fs/promises'
import { mainWindow } from '..'
import path from 'path'
import os from 'os'
import { existsSync } from 'fs'
import { uploadRuntimeConfig } from '../resolve/gistApi'
import { startMonitor } from '../resolve/trafficMonitor'
import { floatingWindow } from '../resolve/floatingWindow'
import { getAxios } from './mihomoApi'
import {
  getCoreStatus,
  startCore as startServiceCore,
  restartCore as restartServiceCoreApi,
  stopCore as stopServiceCore,
  type ServiceCoreLaunchProfile
} from '../service/api'
import {
  startServiceCoreEventStream,
  stopServiceCoreEventStream,
  stopServiceSysproxyEventStream,
  subscribeServiceCoreEvents,
  subscribeServiceCoreEventStream,
  type ServiceCoreEvent
} from '../service/serviceEventStreams'
import { setServiceUnavailableFallbackHandler } from '../service/serviceAvailability'
import { isServiceConnectionError, isServiceUnavailableError } from '../service/serviceErrors'
import { serviceStatus } from '../service/manager'
import {
  clearAppUpdateServiceFallbackPause,
  getServiceFallbackPolicy,
  shouldSkipServiceUnavailableFallback
} from '../service/fallback'
import { appendAppLog, createLogWritable, setMihomoLogSource } from '../utils/log'
import {
  dismissNotification,
  showNotification,
  type AppNotificationPayload,
  type AppNotificationVariant
} from '../utils/notification'
import { timeSwitchOperation } from '../utils/switchTiming'
import { stopChildProcess } from './process-control'
import {
  recoverDNS,
  setPublicDNS,
  startNetworkDetection as startNetworkDetectionWithCore,
  stopNetworkDetection as stopNetworkDetectionController
} from './network'
import { checkProfileWithRetry } from './profileCheckRetry'
import { createCoreHookWaiter, createCoreStartupHook } from './startupHook'
import { runPostCoreReadyLifecycle, setPendingCoreReadyReason } from './coreLifecycle'
import {
  createCoreEnvironment,
  createCoreSpawnArgs,
  createProviderInitializationTracker,
  isControllerListenError,
  isControllerReadyLog,
  isUpdaterFinishedLog
} from './startup-chain'
import {
  ensureTunCorePermissionBeforeStart,
  resetTunStartupGuardState,
  verifyTunAfterCoreReady,
  watchTunStartupLogLine
} from './tunStartupGuard'
export {
  checkCorePermission,
  checkCorePermissionSync,
  manualGrantCorePermition,
  revokeCorePermission
} from './permission'
export { getDefaultDevice } from './network'

const ctlParam = process.platform === 'win32' ? '-ext-ctl-pipe' : '-ext-ctl-unix'

let child: ChildProcess
let retry = 10
let serviceCoreStreamsRestartTimer: NodeJS.Timeout | null = null
let unsubscribeServiceCoreEvents: (() => void) | null = null
let unsubscribeServiceCoreEventStream: (() => void) | null = null
let serviceCoreStreamsActive = false
let serviceCoreStreamsStarting: Promise<void> | null = null
let lastServiceCoreEventKey = ''
let serviceCoreStartupActive = false
let serviceCoreManaged = false
let serviceCoreReconnectResumePromise: Promise<void> | null = null
let serviceUnavailableModeFallbackPromise: Promise<void> | null = null
const serviceConnectionRetryInterval = 500
const tailscaleAuthNotificationKeyPrefix = 'tailscale-auth:'
const directCoreLogLineLimit = 16 * 1024

type CoreLogNotification = AppNotificationPayload & {
  key: string
  name?: string
  variant?: AppNotificationVariant
}

interface CoreLogAction {
  closeName: string
}

interface CoreLogNotificationSource {
  message?: string
  data?: Record<string, string>
  text?: string
}

interface CoreLogNotificationRule {
  match: (source: CoreLogNotificationSource) => CoreLogNotification | CoreLogAction | undefined
}

const notifiedCoreLogKeys = new Set<string>()
const tailscaleAuthNotificationKeysByName = new Map<string, Set<string>>()
let directCoreLogLineBuffer = ''
const coreLogNotificationRules: CoreLogNotificationRule[] = [
  {
    match: (source) => {
      const doneName =
        source.message === 'tailscale_auth_done'
          ? source.data?.name
          : source.text
            ? parseTailscaleAuthDoneLog(source.text)
            : undefined
      if (doneName) {
        return { closeName: doneName }
      }

      const auth =
        source.message === 'tailscale_auth'
          ? source.data
          : source.text
            ? parseTailscaleAuthLog(source.text)
            : undefined

      const name = auth?.name
      const url = auth?.url
      if (!name || !url) return undefined

      return {
        key: `${tailscaleAuthNotificationKeyPrefix}${url}`,
        name,
        id: `${tailscaleAuthNotificationKeyPrefix}${url}`,
        title: `${name} 需要 Tailscale 认证`,
        body: '点击打开认证链接',
        persistent: true,
        url,
        variant: 'warning'
      }
    }
  }
]

function parseTailscaleAuthLog(line: string): { name: string; url: string } | undefined {
  const prefix = '[Tailscale]('
  const marker = ') To start this tsnet server, restart with TS_AUTHKEY set, or go to: '
  const prefixIndex = line.indexOf(prefix)
  if (prefixIndex < 0) return undefined

  const rest = line.slice(prefixIndex + prefix.length)
  const markerIndex = rest.indexOf(marker)
  if (markerIndex <= 0) return undefined

  const name = rest.slice(0, markerIndex)
  let url = rest.slice(markerIndex + marker.length).trim()
  const urlEnd = findTailscaleAuthUrlEnd(url)
  if (urlEnd >= 0) {
    url = url.slice(0, urlEnd)
  }

  if (!name || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return undefined
  }

  return { name, url }
}

function parseTailscaleAuthDoneLog(line: string): string | undefined {
  const prefix = '[Tailscale]('
  const marker = ') AuthLoop: state is Starting; done'
  const prefixIndex = line.indexOf(prefix)
  if (prefixIndex < 0) return undefined

  const rest = line.slice(prefixIndex + prefix.length)
  const markerIndex = rest.indexOf(marker)
  if (markerIndex <= 0) return undefined

  return rest.slice(0, markerIndex) || undefined
}

function findTailscaleAuthUrlEnd(url: string): number {
  for (let index = 0; index < url.length; index++) {
    const code = url.charCodeAt(index)
    if (
      code <= 32 ||
      url[index] === '"' ||
      url[index] === "'" ||
      url[index] === '<' ||
      url[index] === '>'
    ) {
      return index
    }
  }

  return -1
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

setServiceUnavailableFallbackHandler(async (reason) => {
  if (shouldSkipServiceUnavailableFallback()) {
    await appendAppLog(
      `[Manager]: skip service unavailable fallback during app update, ${reason}\n`
    )
    return
  }

  if (!serviceUnavailableModeFallbackPromise) {
    serviceUnavailableModeFallbackPromise = fallbackUnavailableServiceModes(reason).finally(() => {
      serviceUnavailableModeFallbackPromise = null
    })
  }

  return serviceUnavailableModeFallbackPromise
})

type ServiceCoreConnectionProbe = {
  reachable: boolean
  running: boolean
  error: unknown
}

async function startMihomoApiStreams(): Promise<void> {
  await startMihomoTraffic()
  await startMihomoConnections()
  await startMihomoLogs()
  await startMihomoMemory()
  retry = 10
}

async function startMihomoApiStreamsWithGrace(timeoutMs = 10_000): Promise<void> {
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

async function completeCoreInitialization(logLevel?: LogLevel): Promise<void> {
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

async function waitForMihomoReady(): Promise<void> {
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

async function waitForServiceCoreConnection(
  initialError: unknown
): Promise<ServiceCoreConnectionProbe> {
  await appendAppLog(
    `[Manager]: Service connection failed, waiting before fallback, ${initialError}\n`
  )

  const fallbackPolicy = getServiceFallbackPolicy()
  const { pausedForAppUpdate, connectionRetryTimeout } = fallbackPolicy

  if (!isServiceConnectionError(initialError) && !pausedForAppUpdate) {
    return { reachable: false, running: false, error: initialError }
  }

  const status = await getServiceStatusAfterConnectionError()
  if (status && status !== 'running') {
    if (!pausedForAppUpdate) {
      await appendAppLog(`[Manager]: Service status is ${status}, fallback immediately\n`)
      return { reachable: false, running: false, error: initialError }
    }
    await appendAppLog(`[Manager]: Service status is ${status} during app update, keep waiting\n`)
  }

  const startedAt = Date.now()
  let lastError = initialError

  while (Date.now() - startedAt < connectionRetryTimeout) {
    await delay(serviceConnectionRetryInterval)

    try {
      await getCoreStatus()
      if (pausedForAppUpdate) {
        await clearAppUpdateServiceFallbackPause()
      }
      return { reachable: true, running: true, error: lastError }
    } catch (error) {
      lastError = error
      if (isServiceUnavailableError(error) && !isServiceConnectionError(error)) {
        if (!pausedForAppUpdate) {
          return { reachable: false, running: false, error }
        }
        continue
      }
      if (!isServiceConnectionError(error)) {
        return { reachable: true, running: false, error }
      }
    }
  }

  await appendAppLog(
    `[Manager]: Service still unavailable after ${connectionRetryTimeout}ms, ${lastError}\n`
  )
  return { reachable: false, running: false, error: lastError }
}

async function getServiceStatusAfterConnectionError(): Promise<
  Awaited<ReturnType<typeof serviceStatus>> | undefined
> {
  try {
    return await serviceStatus()
  } catch (error) {
    await appendAppLog(`[Manager]: query service status failed before fallback, ${error}\n`)
    return undefined
  }
}

type ServiceCoreLaunchAction = 'start' | 'restart' | 'keep'

/** 内核控制器是否已在响应（短探测）。 */
async function probeMihomoCoreLive(maxWaitMs = 800): Promise<boolean> {
  const { waitForMihomoControllerReady } = await import('./postCoreBootstrap')
  return waitForMihomoControllerReady(maxWaitMs)
}

async function resolveServiceCoreLaunchAction(
  serviceCoreRunning: boolean
): Promise<ServiceCoreLaunchAction> {
  if (!serviceCoreRunning || !(await probeMihomoCoreLive())) {
    return 'start'
  }

  try {
    const runtime = await getRuntimeConfig()
    const {
      resolveExpectedProxyProviderIds,
      collectRunningProxyProviderIds,
      formatProviderParityMismatchLog,
      shouldRestartServiceCoreForProviderParity
    } = await import('./serviceCoreProviderParityCore')
    const { loadRuntimeConfigFromDisk } = await import('./factory')
    const expectedIds = await resolveExpectedProxyProviderIds({
      runtimeConfig: runtime,
      loadDiskRuntimeConfig: loadRuntimeConfigFromDisk
    })
    const providerResponse = await mihomoProxyProviders()
    const runningIds = collectRunningProxyProviderIds(providerResponse.providers)
    if (!shouldRestartServiceCoreForProviderParity(expectedIds, providerResponse.providers)) {
      return 'keep'
    }

    const mismatch = formatProviderParityMismatchLog(expectedIds, runningIds)
    await appendAppLog(`[Manager]: service core proxy-provider mismatch — restarting ${mismatch}\n`)
    return 'restart'
  } catch (error) {
    await appendAppLog(
      `[Manager]: service core provider parity check skipped: ${error instanceof Error ? error.message : String(error)}\n`
    )
    return (await probeMihomoCoreLive()) ? 'keep' : 'start'
  }
}

async function launchServiceCore(
  serviceProfile: ServiceCoreLaunchProfile,
  serviceCoreRunning: boolean
): Promise<void> {
  const action = await resolveServiceCoreLaunchAction(serviceCoreRunning)
  if (action === 'start') {
    await startServiceCore(serviceProfile)
    return
  }
  if (action === 'restart') {
    await restartServiceCoreApi(serviceProfile)
  }
}

export async function startCore(detached = false): Promise<Promise<void>[]> {
  const {
    core = 'mihomo',
    corePermissionMode = 'elevated',
    coreStartupMode = 'post-up',
    autoSetDNSMode = 'none',
    diffWorkDir = false,
    mihomoCpuPriority = 'PRIORITY_NORMAL',
    saveLogs = true,
    maxLogFileSizeMB = 20,
    disableLoopbackDetector = false,
    disableEmbedCA = false,
    disableSystemCA = false,
    disableNftables = false,
    safePaths = []
  } = await getAppConfig()
  const controlledMihomoConfig = await getControledMihomoConfig()
  const { 'log-level': logLevel, tun } = controlledMihomoConfig
  const { current } = await getProfileConfig()
  const useServiceCore = corePermissionMode === 'service' && !detached

  let corePath: string
  try {
    corePath = mihomoCorePath(core)
  } catch (error) {
    if (core === 'system') {
      await patchAppConfig({ core: 'mihomo' })
      return startCore(detached)
    }
    throw error
  }

  let serviceCoreRunning = false
  if (corePermissionMode === 'service' && !detached) {
    try {
      await getCoreStatus()
      serviceCoreRunning = await probeMihomoCoreLive()
    } catch (error) {
      if (isServiceUnavailableError(error)) {
        const probe = await waitForServiceCoreConnection(error)
        if (!probe.reachable) {
          return fallbackToElevatedCore(detached, probe.error)
        }
        serviceCoreRunning = probe.running
      }
    }
  }

  await generateProfile()
  await checkProfileWithRetry()
  if (!serviceCoreRunning) {
    await stopCore()
  }
  resetTunStartupGuardState()
  await ensureTunCorePermissionBeforeStart()
  setMihomoLogSource('out')
  if (tun?.enable && autoSetDNSMode !== 'none') {
    const tunDnsHijack = tun['dns-hijack']
    const hasTunDnsHijack = Array.isArray(tunDnsHijack) && tunDnsHijack.length > 0
    const { controlDns = true } = await getAppConfig()
    if (hasTunDnsHijack && controlDns) {
      await appendAppLog(
        '[Manager]: skip networksetup DNS — TUN dns-hijack handles resolver (avoids EPERM on GUI)\n'
      )
    } else {
      try {
        await setPublicDNS()
      } catch (error) {
        await appendAppLog(`[Manager]: set dns failed, ${error}\n`)
      }
    }
  }
  // 自动将 profiles 目录添加到安全路径中，供 proxy-provider 文件访问
  const { profilesDir } = await import('../utils/dirs')
  const allSafePaths = [...new Set([...safePaths, profilesDir()])]
  const env = createCoreEnvironment({
    disableLoopbackDetector,
    disableEmbedCA,
    disableSystemCA,
    disableNftables,
    safePaths: allSafePaths
  })

  let initialized = false
  const coreHook =
    !useServiceCore && !detached && coreStartupMode === 'post-up'
      ? await createCoreStartupHook()
      : undefined
  const hookWaiter = coreHook ? createCoreHookWaiter(coreHook) : undefined
  if (coreHook) {
    await appendAppLog(
      `[Manager]: Core startup mode: post-up, post-up command: ${coreHook.postUpCommand}\n`
    )
  } else if (!detached) {
    await appendAppLog(`[Manager]: Core startup mode: log\n`)
  }

  const spawnArgs = createCoreSpawnArgs({
    current,
    diffWorkDir,
    ctlParam,
    coreHook
  })

  if (useServiceCore) {
    ensureLogDir()
    const serviceProfile: ServiceCoreLaunchProfile = {
      core_path: corePath,
      args: spawnArgs,
      safe_paths: allSafePaths,
      env,
      mihomo_cpu_priority: mihomoCpuPriority,
      log_path: coreLogPath(),
      save_logs: saveLogs,
      max_log_file_size_mb: maxLogFileSizeMB
    }

    await appendAppLog(`[Manager]: Core permission mode: service\n`)
    ensureServiceCoreEventHandler()
    serviceCoreStartupActive = true
    try {
      await startServiceCoreEventStream()
      await launchServiceCore(serviceProfile, serviceCoreRunning)
      serviceCoreManaged = true
    } catch (error) {
      if (isServiceUnavailableError(error)) {
        const probe = await waitForServiceCoreConnection(error)
        if (!probe.reachable) {
          return fallbackToElevatedCore(detached, probe.error)
        }
        await startServiceCoreEventStream()
        await launchServiceCore(serviceProfile, probe.running)
        serviceCoreManaged = true
      } else {
        throw error
      }
    } finally {
      serviceCoreStartupActive = false
    }
    await ensureServiceCoreStreamsStarted()
    initialized = true
    return [completeCoreInitialization(logLevel)]
  }

  const providerTracker = createProviderInitializationTracker(await getRuntimeConfig())
  ensureLogDir()
  const stdout = createLogWritable('core', 'info')
  const stderr = createLogWritable('core', 'error')
  directCoreLogLineBuffer = ''

  child = spawn(corePath, spawnArgs, {
    detached: detached,
    stdio: detached ? 'ignore' : undefined,
    env: env
  })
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
    if (retry) {
      await appendAppLog(`[Manager]: Try Restart Core\n`)
      retry--
      await restartCore()
    } else {
      await stopCore()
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
        await stopCore(true)
        const promises = await startCore()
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

export async function stopCore(force = false): Promise<void> {
  try {
    if (!force) {
      await recoverDNS()
    }
  } catch (error) {
    await appendAppLog(`[Manager]: recover dns failed, ${error}\n`)
  }

  stopMihomoTraffic()
  stopMihomoConnections()
  stopMihomoLogs()
  stopMihomoMemory()
  serviceCoreStreamsActive = false
  if (serviceCoreStreamsRestartTimer) {
    clearTimeout(serviceCoreStreamsRestartTimer)
    serviceCoreStreamsRestartTimer = null
  }

  const { corePermissionMode = 'elevated' } = await getAppConfig()
  const shouldStopServiceCore = serviceCoreManaged || corePermissionMode === 'service'
  if (shouldStopServiceCore) {
    try {
      await stopServiceCore()
    } catch (error) {
      await appendAppLog(`[Manager]: stop service core failed, ${error}\n`)
    } finally {
      serviceCoreManaged = false
      stopServiceCoreEventStream()
      releaseServiceCoreEventHandler()
    }
  }

  if (child && !child.killed) {
    await stopChildProcess(child)
    child = undefined as unknown as ChildProcess
  }

  await getAxios(true).catch(() => {})

  if (existsSync(path.join(dataDir(), 'core.pid'))) {
    const pidString = await readFile(path.join(dataDir(), 'core.pid'), 'utf-8')
    const pid = parseInt(pidString.trim())
    if (!isNaN(pid)) {
      try {
        process.kill(pid, 0)
        process.kill(pid, 'SIGINT')
        await delay(1000)
        try {
          process.kill(pid, 0)
          process.kill(pid, 'SIGKILL')
        } catch {
          // ignore
        }
      } catch {
        // ignore
      }
    }
    await rm(path.join(dataDir(), 'core.pid')).catch(() => {})
  }
}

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
      await getAxios(true).catch(() => {})
      mainWindow?.webContents.send('core-started', event)
      mainWindow?.webContents.send('groupsUpdated')
      mainWindow?.webContents.send('rulesUpdated')
      ipcMain.emit('updateTrayMenu')
      void ensureServiceCoreStreamsStarted().catch((error) => {
        appendAppLog(`[Manager]: start service core streams failed, ${error}\n`).catch(() => {})
      })
      break
    case 'takeover':
    case 'ready':
      serviceCoreManaged = true
      await getAxios(true).catch(() => {})
      mainWindow?.webContents.send('core-started', event)
      mainWindow?.webContents.send('groupsUpdated')
      mainWindow?.webContents.send('rulesUpdated')
      ipcMain.emit('updateTrayMenu')
      scheduleServiceCoreStreamsRestart()
      break
    case 'exited':
    case 'failed':
    case 'restart_failed':
      stopMihomoTraffic()
      stopMihomoConnections()
      stopMihomoLogs()
      stopMihomoMemory()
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

function notifyCoreLog(source: CoreLogNotificationSource): void {
  for (const rule of coreLogNotificationRules) {
    const result = rule.match(source)
    if (!result) continue
    if ('closeName' in result) {
      clearTailscaleAuthNotifications(result.closeName)
      continue
    }

    const notification = result
    if (notifiedCoreLogKeys.has(notification.key)) continue

    notifiedCoreLogKeys.add(notification.key)
    if (notification.name) {
      const keys = tailscaleAuthNotificationKeysByName.get(notification.name) ?? new Set<string>()
      keys.add(notification.key)
      tailscaleAuthNotificationKeysByName.set(notification.name, keys)
    }
    const { key: _key, name: _name, ...payload } = notification
    void showNotification(payload)
  }
}

function handleDirectCoreLogData(data: Buffer | string): void {
  const text = data.toString().replaceAll('\r\n', '\n')
  const combined = directCoreLogLineBuffer + text
  const lines = combined.split('\n')

  if (combined.endsWith('\n')) {
    directCoreLogLineBuffer = ''
  } else {
    directCoreLogLineBuffer = lines.pop() ?? ''
    if (directCoreLogLineBuffer.length > directCoreLogLineLimit) {
      directCoreLogLineBuffer = directCoreLogLineBuffer.slice(-directCoreLogLineLimit)
    }
  }

  for (const line of lines) {
    watchTunStartupLogLine(line)
    notifyCoreLog({ text: line })
  }
}

function flushDirectCoreLogNotifications(): void {
  if (!directCoreLogLineBuffer) return

  notifyCoreLog({ text: directCoreLogLineBuffer })
  directCoreLogLineBuffer = ''
}

function clearTailscaleAuthNotifications(name?: string): void {
  const indexedKeys = name ? tailscaleAuthNotificationKeysByName.get(name) : undefined
  const keys =
    indexedKeys ??
    new Set(
      Array.from(notifiedCoreLogKeys).filter((key) =>
        key.startsWith(tailscaleAuthNotificationKeyPrefix)
      )
    )
  if (keys.size === 0) return

  for (const key of keys) {
    notifiedCoreLogKeys.delete(key)
    dismissNotification(key)
  }

  if (name) {
    tailscaleAuthNotificationKeysByName.delete(name)
  } else {
    tailscaleAuthNotificationKeysByName.clear()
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
  const promises = await startCore()
  await Promise.all(promises)
  mainWindow?.webContents.send('core-started')
}

function isDuplicateServiceCoreEvent(event: ServiceCoreEvent): boolean {
  const key =
    event.seq !== undefined
      ? `seq:${event.seq}`
      : [event.type, event.time, event.pid ?? '', event.old_pid ?? '', event.error ?? ''].join('|')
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
      appendAppLog(`[Manager]: restart service core streams failed, ${error}\n`).catch(() => {})
    })
  }, 300)
}

async function restartServiceCoreStreams(): Promise<void> {
  stopMihomoTraffic()
  stopMihomoConnections()
  stopMihomoLogs()
  stopMihomoMemory()
  serviceCoreStreamsActive = false
  await ensureServiceCoreStreamsStarted()
}

async function ensureServiceCoreStreamsStarted(): Promise<void> {
  if (serviceCoreStreamsRestartTimer) {
    clearTimeout(serviceCoreStreamsRestartTimer)
    serviceCoreStreamsRestartTimer = null
  }
  if (serviceCoreStreamsActive) {
    return
  }
  if (serviceCoreStreamsStarting) {
    return serviceCoreStreamsStarting
  }

  serviceCoreStreamsStarting = (async () => {
    await getAxios(true).catch(() => {})
    await startMihomoTraffic()
    await startMihomoConnections()
    await startMihomoLogs()
    await startMihomoMemory()
    setMihomoLogSource('ws')
    retry = 10
    serviceCoreStreamsActive = true
  })()

  try {
    await serviceCoreStreamsStarting
  } finally {
    serviceCoreStreamsStarting = null
  }
}

async function fallbackToElevatedCore(
  detached: boolean,
  reason: unknown
): Promise<Promise<void>[]> {
  await appendAppLog(`[Manager]: Service unavailable, fallback to elevated core, ${reason}\n`)
  stopServiceCoreEventStream()
  releaseServiceCoreEventHandler()
  await patchAppConfig({ corePermissionMode: 'elevated' })
  mainWindow?.webContents.send('appConfigUpdated')
  floatingWindow?.webContents.send('appConfigUpdated')
  void showNotification({ title: '服务不可用，已切换到非服务模式' })
  return startCore(detached)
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
    stopMihomoTraffic()
    stopMihomoConnections()
    stopMihomoLogs()
    stopMihomoMemory()
    serviceCoreStreamsActive = false
    if (serviceCoreStreamsRestartTimer) {
      clearTimeout(serviceCoreStreamsRestartTimer)
      serviceCoreStreamsRestartTimer = null
    }
    stopServiceCoreEventStream()
    releaseServiceCoreEventHandler()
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
      const promises = await startCore()
      await Promise.all(promises)
      mainWindow?.webContents.send('core-started')
    }
    void showNotification({ title: '服务不可用，已切换到非服务模式' })
  } finally {
    mainWindow?.webContents.reload()
    floatingWindow?.webContents.reload()
  }
}

export function restartCore(force = false): Promise<void> {
  return timeSwitchOperation('restartCore', () => restartCoreUntimed(force))
}

async function restartCoreUntimed(force: boolean): Promise<void> {
  try {
    clearTailscaleAuthNotifications()
    await stopCore(force)
    setPendingCoreReadyReason('manual')
    const promises = await startCore()
    await Promise.all(promises)
  } catch (e) {
    void showNotification({ title: '内核启动出错', body: `${e}`, variant: 'danger' })
  }
}

export async function keepCoreAlive(): Promise<void> {
  try {
    const { corePermissionMode = 'elevated' } = await getAppConfig()
    if (corePermissionMode === 'service') {
      return
    }

    await startCore(true)
    if (child && child.pid) {
      await writeFile(path.join(dataDir(), 'core.pid'), child.pid.toString())
    }
  } catch (e) {
    void showNotification({ title: '内核启动出错', body: `${e}`, variant: 'danger' })
  }
}

export async function quitWithoutCore(): Promise<void> {
  await keepCoreAlive()
  await startMonitor(true)
  app.exit()
}

export async function startNetworkDetection(): Promise<void> {
  await startNetworkDetectionWithCore({
    shouldStartCore: (networkDownHandled) =>
      (networkDownHandled && !child) || Boolean(child?.killed),
    startCore: async () => {
      const promises = await startCore()
      await Promise.all(promises)
    },
    stopCore
  })
}

export const stopNetworkDetection = stopNetworkDetectionController
