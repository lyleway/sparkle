// [INPUT] config::getAppConfig/getControledMihomoConfig/getProfileConfig/patchAppConfig (POS: 应用 / 内核 / 订阅 / 覆写配置读写) ·
//         coreInitialization::completeCoreInitialization (POS: 内核就绪后的初始化步骤) ·
//         coreLifecycle::setPendingCoreReadyReason (POS: 内核就绪后的卫生操作（fake-ip 缓存清理）) ·
//         coreLogNotifications::clearTailscaleAuthNotifications (POS: 内核日志驱动的用户通知) ·
//         directCoreProcess::createDirectCoreProcess (POS: 非 service 模式的 mihomo 子进程) ·
//         factory::generateProfile (POS: runtime 配置生成) ·
//         mihomoApi::getAxios (POS: mihomo 控制器访问层) ·
//         network::recoverDNS/setPublicDNS/startNetworkDetection/stopNetworkDetection (POS: 默认网卡、公共 DNS 与网络状态检测) ·
//         profileCheckRetry::checkProfileWithRetry (POS: 内核启动前的配置校验重试) ·
//         resolve/trafficMonitor::startMonitor (POS: 流量监视子进程) ·
//         service/api::ServiceCoreLaunchProfile (POS: service 模式签名 API) ·
//         service/manager::serviceStatus (POS: service 密钥管理与初始化) ·
//         service/serviceAvailability::setServiceUnavailableFallbackHandler (POS: 服务不可用的触发与探测) ·
//         serviceCoreLauncher::probeServiceCoreBeforeStart/probeMihomoCoreLive (POS: service 内核的启动前探测与拉起) ·
//         serviceCoreSession::createServiceCoreSession (POS: service 内核的会话) ·
//         serviceModeFallback::createServiceModeFallback/ignoreServiceFallbackRefusal (POS: 「服务不可用」之后的执行者) ·
//         startup-chain::createCoreEnvironment/createCoreSpawnArgs (POS: 内核启动参数、环境与启动日志判定) ·
//         startupHook::createCoreHookWaiter/createCoreStartupHook (POS: 内核启动钩子文件) ·
//         tunRouteGuard::stopTunRouteGuard (POS: macOS 运行期 TUN 路由自愈守卫) ·
//         tunStartupGuard::ensureTunCorePermissionBeforeStart/requestElevatedCorePermission/resetTunStartupGuardState (POS: TUN 启动守卫) ·
//         utils/delay::delay · utils/dirs::dataDir/coreLogPath/ensureLogDir/mihomoCorePath… (POS: 应用目录与路径常量) ·
//         utils/log::appendAppLog/setMihomoLogSource (POS: 应用日志与内核日志) ·
//         utils/notification::showNotification (POS: 应用通知) ·
//         utils/switchTiming::timeSwitchOperation (POS: 切换类操作耗时日志)
// [OUTPUT] startCore · stopCore · restartCore · keepCoreAlive · quitWithoutCore · startNetworkDetection
// [POS] mihomo 内核生命周期的编排与装配：启动（先生成配置并校验通过才停旧核）、停止、重启、守护与退出；
//       service 内核的会话、服务不可用后的回退、直启子进程各由独立模块负责，这里只定顺序、做装配。

import { dataDir, coreLogPath, ensureLogDir, mihomoCorePath } from '../utils/dirs'
import { generateProfile } from './factory'
import { getAppConfig, getControledMihomoConfig, getProfileConfig, patchAppConfig } from '../config'
import { app } from 'electron'
import { getAxios } from './mihomoApi'
import { readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { existsSync } from 'fs'
import { startMonitor } from '../resolve/trafficMonitor'
import type { ServiceCoreLaunchProfile } from '../service/api'
import { serviceStatus } from '../service/manager'
import { setServiceUnavailableFallbackHandler } from '../service/serviceAvailability'
import { delay } from '../utils/delay'
import { appendAppLog, setMihomoLogSource } from '../utils/log'
import { showNotification } from '../utils/notification'
import { timeSwitchOperation } from '../utils/switchTiming'
import {
  recoverDNS,
  setPublicDNS,
  startNetworkDetection as startNetworkDetectionWithCore,
  stopNetworkDetection as stopNetworkDetectionController
} from './network'
import { checkProfileWithRetry } from './profileCheckRetry'
import { createCoreHookWaiter, createCoreStartupHook } from './startupHook'
import { setPendingCoreReadyReason } from './coreLifecycle'
import { completeCoreInitialization } from './coreInitialization'
import { clearTailscaleAuthNotifications } from './coreLogNotifications'
import { createDirectCoreProcess } from './directCoreProcess'
import { probeMihomoCoreLive, probeServiceCoreBeforeStart } from './serviceCoreLauncher'
import { createServiceCoreSession } from './serviceCoreSession'
import { createServiceModeFallback, ignoreServiceFallbackRefusal } from './serviceModeFallback'
import { createCoreEnvironment, createCoreSpawnArgs } from './startup-chain'
import { stopTunRouteGuard } from './tunRouteGuard'
import {
  ensureTunCorePermissionBeforeStart,
  requestElevatedCorePermission,
  resetTunStartupGuardState
} from './tunStartupGuard'
export {
  checkCorePermission,
  checkCorePermissionSync,
  manualGrantCorePermition,
  revokeCorePermission
} from './permission'
export { getDefaultDevice } from './network'

const ctlParam = process.platform === 'win32' ? '-ext-ctl-pipe' : '-ext-ctl-unix'

/** 回退前判断旧内核是否仍在服务：漏判会让回退退回「先停内核再弹授权框」的旧顺序，所以比启动前探测等得更久。 */
const coreServingProbeMs = 3_000

const session = createServiceCoreSession({ startCore: () => startCore() })
const serviceModeFallback = createServiceModeFallback({
  startCore: (detached) => startCore(detached),
  session,
  environment: async () => ({
    platform: process.platform,
    osRelease: os.release(),
    installState: await serviceStatus().catch((): 'unknown' => 'unknown')
  }),
  isCoreServing: () => probeMihomoCoreLive(coreServingProbeMs),
  authorizeElevatedCore: requestElevatedCorePermission
})
const directCore = createDirectCoreProcess({
  startCore: () => startCore(),
  stopCore,
  restartCore: () => restartCore()
})
setServiceUnavailableFallbackHandler((report) =>
  serviceModeFallback.handleServiceUnavailable(report)
)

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
    const probe = await probeServiceCoreBeforeStart()
    if (!probe.available) {
      return serviceModeFallback.fallbackToElevatedCore(detached, probe.error)
    }
    serviceCoreRunning = probe.running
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
    const started = await session.start(serviceProfile, serviceCoreRunning)
    if (!started.started) {
      return serviceModeFallback.fallbackToElevatedCore(detached, started.error)
    }
    return [completeCoreInitialization(logLevel)]
  }

  return directCore.launch({
    corePath,
    spawnArgs,
    env,
    detached,
    mihomoCpuPriority,
    coreStartupMode,
    hookWaiter,
    logLevel
  })
}

export async function stopCore(force = false): Promise<void> {
  stopTunRouteGuard()
  try {
    if (!force) {
      await recoverDNS()
    }
  } catch (error) {
    await appendAppLog(`[Manager]: recover dns failed, ${error}\n`)
  }

  session.suspendStreams()
  await session.stopManagedCore()
  await directCore.stop()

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
    const child = directCore.current()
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
    shouldStartCore: (networkDownHandled) => {
      const child = directCore.current()
      return (networkDownHandled && !child) || Boolean(child?.killed)
    },
    startCore: () =>
      ignoreServiceFallbackRefusal(async () => {
        const promises = await startCore()
        await Promise.all(promises)
      }),
    stopCore
  })
}

export const stopNetworkDetection = stopNetworkDetectionController
