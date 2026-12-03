// [INPUT] factory::getRuntimeConfig (POS: runtime 配置生成) ·
//         mihomoApi::mihomoProxyProviders (POS: mihomo 控制器访问层) ·
//         service/api::getCoreStatus/startCore/restartCore/ServiceCoreLaunchProfile (POS: service 模式签名 API) ·
//         service/fallback::clearAppUpdateServiceFallbackPause/getServiceFallbackPolicy (POS: service 不可用时的回退策略) ·
//         service/manager::serviceStatus (POS: service 密钥管理与初始化) ·
//         service/serviceErrors::hasServiceRefusalStatus/isServiceConnectionError/isServiceUnavailableSignal (POS: service API 失败的表示与分类) ·
//         serviceCoreProviderParityCore::resolveExpectedProxyProviderIds/collectRunningProxyProviderIds/formatProviderParityMismatchLog/shouldRestartServiceCoreForProviderParity (POS: service 内核 provider 一致性判定) ·
//         utils/delay::delay · utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] probeServiceCoreBeforeStart · waitForServiceCoreConnection · launchServiceCore · probeMihomoCoreLive ·
//          ServiceCoreStartProbe · ServiceCoreConnectionProbe
// [POS] service 内核的启动前探测与拉起（无状态）：探测服务是否可达、内核是否已在运行；服务暂时连不上时按回退策略等待恢复；
//       按「内核已在跑且 provider 一致就接管，否则启动或重启」决定如何拉起。「服务确认不可用后怎么办」不在这里决定。

import {
  restartCore as restartServiceCoreApi,
  startCore as startServiceCore,
  getCoreStatus
} from '../service/api'
import type { ServiceCoreLaunchProfile } from '../service/api'
import { clearAppUpdateServiceFallbackPause, getServiceFallbackPolicy } from '../service/fallback'
import { serviceStatus } from '../service/manager'
import {
  hasServiceRefusalStatus,
  isServiceConnectionError,
  isServiceUnavailableSignal
} from '../service/serviceErrors'
import { delay } from '../utils/delay'
import { appendAppLog } from '../utils/log'
import { getRuntimeConfig } from './factory'
import { mihomoProxyProviders } from './mihomoApi'

const serviceConnectionRetryInterval = 500

export type ServiceCoreConnectionProbe = {
  reachable: boolean
  running: boolean
  error: unknown
}

export type ServiceCoreStartProbe =
  | { available: true; running: boolean }
  | { available: false; error: unknown }

/**
 * 启动前探测 service 内核：服务可达则报告内核是否已在运行；服务失败时按回退策略等它恢复，等不到才报不可用。
 * 「服务不可用」以外的错误视为内核没在运行，照常走启动流程，由后面的启动步骤暴露真正的问题。
 */
export async function probeServiceCoreBeforeStart(): Promise<ServiceCoreStartProbe> {
  try {
    await getCoreStatus()
    return { available: true, running: await probeMihomoCoreLive() }
  } catch (error) {
    if (!isServiceUnavailableSignal(error)) {
      return { available: true, running: false }
    }
    const probe = await waitForServiceCoreConnection(error)
    return probe.reachable
      ? { available: true, running: probe.running }
      : { available: false, error: probe.error }
  }
}

export async function waitForServiceCoreConnection(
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
      if (hasServiceRefusalStatus(error) && !isServiceConnectionError(error)) {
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
export async function probeMihomoCoreLive(maxWaitMs = 800): Promise<boolean> {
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

export async function launchServiceCore(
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
