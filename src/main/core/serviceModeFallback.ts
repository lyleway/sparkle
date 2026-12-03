// [INPUT] index::mainWindow · config::getAppConfig/patchAppConfig (POS: 应用 / 内核 / 订阅 / 覆写配置读写) ·
//         resolve/floatingWindow::floatingWindow (POS: 悬浮窗) ·
//         service/fallback::shouldSkipServiceUnavailableFallback (POS: service 不可用时的回退策略) ·
//         service/serviceAvailabilityMonitorCore::ServiceUnavailableReport (POS: 「服务可能不可用」的取证流程) ·
//         service/serviceEventStreams::stopServiceSysproxyEventStream (POS: service 事件流) ·
//         serviceCoreSession::ServiceCoreSession (POS: service 内核的会话) ·
//         serviceFallbackDecisionLogCore::describeServiceFallbackTrigger/formatServiceFallbackDecisionLog (POS: 「服务不可用后怎么办」的决策日志) ·
//         serviceFallbackPolicyCore::decideServiceFallback/ServiceFallbackInput/ServiceFallbackRefusalReason (POS: 「service 不可用时能否改回非服务模式」的政策) ·
//         tunStartupGuardCore::ElevatedCorePermission (POS: TUN 启动守卫的纯判定层) ·
//         utils/log::appendAppLog/setMihomoLogSource (POS: 应用日志与内核日志) ·
//         utils/notification::showNotification (POS: 应用通知)
// [OUTPUT] createServiceModeFallback · ignoreServiceFallbackRefusal · ServiceFallbackRefusedError · ServiceModeFallback ·
//          ServiceModeFallbackHost
// [POS] 「服务不可用」之后的执行者：先按政策判断能不能改回非服务模式，能才把仍指向服务的内核、系统代理、DNS 模式改回非服务模式并重启内核，
//       通知并重载窗口；不能就保持服务模式，启动路径下先建好恢复通道再抛出面向用户的拒绝错误，确认路径下只记日志。
//       确认路径要顶替一个仍在服务的内核时，先取得 elevated 内核所需的授权，授权被拒绝同样保持原样：授权框可能无人应答，
//       在用户回应之前旧内核与配置都不能动。服务是否真的不可用由 service/ 的取证流程判定，本模块只执行。

import { mainWindow } from '..'
import { getAppConfig, patchAppConfig } from '../config'
import { floatingWindow } from '../resolve/floatingWindow'
import { shouldSkipServiceUnavailableFallback } from '../service/fallback'
import type { ServiceUnavailableReport } from '../service/serviceAvailabilityMonitorCore'
import { stopServiceSysproxyEventStream } from '../service/serviceEventStreams'
import { appendAppLog, setMihomoLogSource } from '../utils/log'
import { showNotification } from '../utils/notification'
import type { ServiceCoreSession } from './serviceCoreSession'
import {
  describeServiceFallbackTrigger,
  formatServiceFallbackDecisionLog
} from './serviceFallbackDecisionLogCore'
import {
  decideServiceFallback,
  type ServiceFallbackInput,
  type ServiceFallbackRefusalReason
} from './serviceFallbackPolicyCore'
import type { ElevatedCorePermission } from './tunStartupGuardCore'

/** 同一个拒绝结论的有效期：期间的重复确认直接跳过，不再读环境、不再写日志、不再弹授权框。 */
const refusalCooldownMs = 10 * 60_000

/** 拒绝改回非服务模式。文案会被调用方原样拼进通知，所以 toString 只给用户看的那句话。 */
export class ServiceFallbackRefusedError extends Error {
  constructor(readonly reason: ServiceFallbackRefusalReason) {
    super(
      '服务暂时无法连接，已保持服务模式；服务恢复后会自动重新连接。如长时间未恢复，请检查 Sparkle 服务是否在运行'
    )
    this.name = 'ServiceFallbackRefusedError'
  }

  override toString(): string {
    return this.message
  }
}

/**
 * 被拒绝改回非服务模式，意味着服务模式保持、恢复通道已建好：服务回来后内核由会话自动拉起。
 * 自动重试的调用方（网络恢复探测）不该把它当作失败，也不必再试——再试只会得到同一个拒绝。
 */
export async function ignoreServiceFallbackRefusal(start: () => Promise<void>): Promise<void> {
  try {
    await start()
  } catch (error) {
    if (!(error instanceof ServiceFallbackRefusedError)) {
      throw error
    }
  }
}

export interface ServiceModeFallbackHost {
  startCore(detached?: boolean): Promise<Promise<void>[]>
  session: Pick<ServiceCoreSession, 'suspendStreams' | 'releaseChannel' | 'openRecoveryChannel'>
  /** 做政策判断所需的环境：系统版本与服务安装状态。 */
  environment(): Promise<ServiceFallbackInput>
  /** 服务内核是否仍在响应：只有仍在服务的内核才值得在降级前保护。 */
  isCoreServing(): Promise<boolean>
  /** 取得 elevated 内核所需的权限；被拒绝、超时或失败返回 `declined`，且不改任何配置。 */
  authorizeElevatedCore(): Promise<ElevatedCorePermission>
}

export interface ServiceModeFallback {
  /**
   * 启动内核时发现 service 连不上：政策允许就改为非服务模式并以 elevated 重新启动；
   * 不允许就保持服务模式、建好恢复通道，并抛出 ServiceFallbackRefusedError。
   */
  fallbackToElevatedCore(detached: boolean, reason: unknown): Promise<Promise<void>[]>
  /**
   * 取证确认服务不可用后的处理器：政策允许、且（要顶替仍在服务的内核时）授权通过，
   * 才把所有仍指向服务的模式改回非服务模式；同一时刻只执行一次。
   */
  handleServiceUnavailable(report: ServiceUnavailableReport): Promise<void>
}

export function createServiceModeFallback(host: ServiceModeFallbackHost): ServiceModeFallback {
  let serviceUnavailableModeFallbackPromise: Promise<void> | null = null
  let refusalCooldown: { until: number; suppressed: number } | null = null

  async function fallbackToElevatedCore(
    detached: boolean,
    reason: unknown
  ): Promise<Promise<void>[]> {
    const environment = await host.environment()
    const verdict = decideServiceFallback(environment)
    const entry = { source: 'start-core', trigger: reason, environment } as const

    if (!verdict.allowed) {
      await appendAppLog(
        formatServiceFallbackDecisionLog({ ...entry, decision: 'refuse', reason: verdict.reason })
      )
      await host.session
        .openRecoveryChannel()
        .catch((error) => appendAppLog(`[Manager]: open recovery channel failed, ${error}\n`))
      throw new ServiceFallbackRefusedError(verdict.reason)
    }

    await appendAppLog(formatServiceFallbackDecisionLog({ ...entry, decision: 'fallback' }))
    await appendAppLog(
      `[Manager]: Service unavailable, fallback to elevated core, ${describeServiceFallbackTrigger(reason)}\n`
    )
    host.session.releaseChannel()
    await patchAppConfig({ corePermissionMode: 'elevated' })
    mainWindow?.webContents.send('appConfigUpdated')
    floatingWindow?.webContents.send('appConfigUpdated')
    void showNotification({ title: '服务不可用，已切换到非服务模式' })
    return host.startCore(detached)
  }

  /**
   * 要顶替一个仍在服务的内核时，先让用户完成 elevated 内核所需的授权：授权框可能无人应答，
   * 在用户回应之前旧内核必须还在、配置必须没动。没有仍在服务的内核就没有要保护的东西，
   * 此时授权留给之后启动内核的 TUN 守卫。
   */
  async function authorizationRefusal(
    replacesServiceCore: boolean
  ): Promise<'authorization-declined' | null> {
    if (!replacesServiceCore || !(await host.isCoreServing())) {
      return null
    }
    return (await host.authorizeElevatedCore()) === 'ready' ? null : 'authorization-declined'
  }

  /**
   * 确认路径的关口：返回 true 才允许继续降级。依次过政策与授权两关，任何一关拒绝都进入冷却期：
   * 期间的重复确认不再评估、不再记录，也不再弹授权框。放行结论在授权通过之后才记录。
   */
  async function isFallbackAllowed(
    report: ServiceUnavailableReport,
    replacesServiceCore: boolean
  ): Promise<boolean> {
    if (refusalCooldown && Date.now() < refusalCooldown.until) {
      refusalCooldown.suppressed++
      return false
    }

    const environment = await host.environment()
    const verdict = decideServiceFallback(environment)
    const entry = {
      source: 'async',
      trigger: report.trigger,
      probes: report.probes,
      elapsedMs: report.elapsedMs,
      environment
    } as const
    const refusal = verdict.allowed
      ? await authorizationRefusal(replacesServiceCore)
      : verdict.reason

    if (!refusal) {
      refusalCooldown = null
      await appendAppLog(formatServiceFallbackDecisionLog({ ...entry, decision: 'fallback' }))
      return true
    }

    await appendAppLog(
      formatServiceFallbackDecisionLog({
        ...entry,
        decision: 'refuse',
        reason: refusal,
        suppressed: refusalCooldown?.suppressed
      })
    )
    refusalCooldown = { until: Date.now() + refusalCooldownMs, suppressed: 0 }
    return false
  }

  async function fallbackUnavailableServiceModes(report: ServiceUnavailableReport): Promise<void> {
    const appConfig = await getAppConfig()
    const { sysProxy, corePermissionMode = 'elevated', autoSetDNSMode = 'none' } = appConfig
    const useServiceCore = corePermissionMode === 'service'
    const useServiceSysProxy = sysProxy?.settingMode === 'service'
    const useServiceDNS = autoSetDNSMode === 'service'

    if (!useServiceCore && !useServiceSysProxy && !useServiceDNS) {
      return
    }

    if (!(await isFallbackAllowed(report, useServiceCore))) {
      return
    }

    await appendAppLog(
      `[Manager]: Service unavailable, fallback service modes, ${describeServiceFallbackTrigger(report.trigger)}\n`
    )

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

  async function handleServiceUnavailable(report: ServiceUnavailableReport): Promise<void> {
    if (shouldSkipServiceUnavailableFallback()) {
      await appendAppLog(
        `[Manager]: skip service unavailable fallback during app update, ${describeServiceFallbackTrigger(report.trigger)}\n`
      )
      return
    }

    if (!serviceUnavailableModeFallbackPromise) {
      serviceUnavailableModeFallbackPromise = fallbackUnavailableServiceModes(report).finally(
        () => {
          serviceUnavailableModeFallbackPromise = null
        }
      )
    }

    return serviceUnavailableModeFallbackPromise
  }

  return { fallbackToElevatedCore, handleServiceUnavailable }
}
