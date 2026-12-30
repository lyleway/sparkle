// [INPUT] cursorStablePoolCore::CURSOR_POOL_MIN_THROUGHPUT_KBPS/CursorThroughputOutcome/PoolLiveness/poolNodeNameOf (POS: Cursor 稳定池的纯逻辑) ·
//         mihomoApi::mihomoProxies/mihomoProxyProviders (POS: mihomo 控制器只读查询) ·
//         mihomoProxyDelayCore::isMihomoApiResourceNotFoundError (POS: 节点延迟探测错误判定) ·
//         nodeThroughputMemory::rememberHealthyThroughputNode (POS: 跨组健康吞吐缓存) ·
//         proxyProbeQualityCore::collectPoolInlineProbeQuality/collectProviderProbeQuality/mergeProbeQualityMaps/ProbeQualitySummary (POS: 节点准入前按目标 URL 隔离的实时探活历史质量评估纯逻辑) ·
//         service/serviceErrors::ServiceAPIError/isServiceConnectionError (POS: service API 连接/拒绝错误分类) ·
//         sparkleFastProviderCore::FAST_NODE_PROVIDER_ID (POS: sparkle-fast provider ID) ·
//         sparkleNodeQualityCore::ADMISSION_KBPS/ThroughputReading (POS: 节点质量闸门纯决策层) ·
//         sparkleThroughputProbe::measureNodeThroughput/GOOGLE_TARGET/CONTROL_TARGET/ThroughputTarget (POS: 单节点下载吞吐实测) ·
//         systemPowerGuard::getSystemPowerEpoch/isPowerEpochStillValid (POS: 全局电源与网络就绪守卫) ·
//         utils/errorMessage::describeError (POS: 错误文案提取) ·
//         utils/log::appendAppLog (POS: 应用日志)
// [OUTPUT] probeCursorCandidate · probeCursorThroughput · probeCursorThroughputWithLog · classifyCursorProbeError · probeLoadedPoolLiveness · loadLivePoolProbeQuality
// [POS] Cursor 稳定池探测辅助：封装独立带宽实测（不读写自动选择沉底）、mihomo 单点延迟探测错误分类（区分节点失败与设施不可用）、`select` 模式下维护轮按需并发直测已载入池席位存活，以及 `loadLivePoolProbeQuality` 按需聚合主订阅/`sparkle-fast` 与池内联副本近 6 小时准入探活质量。

import { isServiceConnectionError, ServiceAPIError } from '../service/serviceErrors'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import {
  CURSOR_POOL_MIN_THROUGHPUT_KBPS,
  poolNodeNameOf,
  type CursorProbeOutcome,
  type CursorThroughputOutcome,
  type PoolLiveness
} from './cursorStablePoolCore'
import { mihomoProxies, mihomoProxyProviders } from './mihomoApi'
import { isMihomoApiResourceNotFoundError } from './mihomoProxyDelayCore'
import { rememberHealthyThroughputNode } from './nodeThroughputMemory'
import {
  collectPoolInlineProbeQuality,
  collectProviderProbeQuality,
  mergeProbeQualityMaps,
  type ProbeQualitySummary
} from './proxyProbeQualityCore'
import { FAST_NODE_PROVIDER_ID } from './sparkleFastProviderCore'
import { ADMISSION_KBPS, type ThroughputReading } from './sparkleNodeQualityCore'
import {
  CONTROL_TARGET,
  GOOGLE_TARGET,
  measureNodeThroughput,
  type ThroughputTarget
} from './sparkleThroughputProbe'
import { getSystemPowerEpoch, isPowerEpochStillValid } from './systemPowerGuard'

const log = (message: string): Promise<void> => appendAppLog(`[CursorStablePool]: ${message}\n`)

/**
 * 单节点准入带宽实测（完全不读不写 `自动选择` 沉底缓存）：
 * 先测 `GOOGLE_TARGET`（128 KiB）：测出速率即直接回报（低速立即拦截，不给本地 CDN 边缘绕过漏洞）；
 * 仅在主目标零数据失败时再测 `CONTROL_TARGET`，避免仅屏蔽 Google 的高速节点被误杀。
 */
export async function probeCursorThroughput(
  node: string,
  measure: (
    name: string,
    target: ThroughputTarget
  ) => Promise<ThroughputReading> = measureNodeThroughput
): Promise<CursorThroughputOutcome> {
  const startEpoch = getSystemPowerEpoch()
  if (!isPowerEpochStillValid(startEpoch)) {
    return { kind: 'unavailable', reason: 'system power/network settling' }
  }
  const primary = await measure(node, GOOGLE_TARGET)
  if (!isPowerEpochStillValid(startEpoch)) {
    return { kind: 'unavailable', reason: 'system power/network settling' }
  }
  if (primary.kind === 'unavailable') {
    return { kind: 'unavailable', reason: 'throughput probe channel unavailable' }
  }
  if (primary.kind === 'measured') {
    return { kind: 'measured', kbps: primary.kbps }
  }
  const control = await measure(node, CONTROL_TARGET)
  if (!isPowerEpochStillValid(startEpoch)) {
    return { kind: 'unavailable', reason: 'system power/network settling' }
  }
  if (control.kind === 'unavailable') {
    return { kind: 'unavailable', reason: 'throughput probe channel unavailable' }
  }
  return control.kind === 'measured' ? { kind: 'measured', kbps: control.kbps } : { kind: 'failed' }
}

export async function probeCursorThroughputWithLog(node: string): Promise<CursorThroughputOutcome> {
  const outcome = await probeCursorThroughput(node)
  if (outcome.kind === 'measured' && outcome.kbps >= ADMISSION_KBPS) {
    rememberHealthyThroughputNode(node)
  }
  if (outcome.kind === 'measured' && outcome.kbps < CURSOR_POOL_MIN_THROUGHPUT_KBPS) {
    await log(
      `skipped ${node} (throughput ${Math.round(outcome.kbps)} KB/s < ${CURSOR_POOL_MIN_THROUGHPUT_KBPS} KB/s)`
    )
  } else if (outcome.kind === 'failed') {
    await log(`skipped ${node} (throughput probe returned no data)`)
  }
  return outcome
}

/**
 * 区分单节点 `api2.cursor.sh` 探测失败与本地探测设施不可用：
 * mihomo 单点延迟测试失败会返回 HTTP 503/504，不能按服务 503 一概视为控制器不可用；
 * 仅连接断联、provider/节点 404、服务鉴权拒绝（401/403/409）或本地并发槽超时判为 unavailable。
 */
export function classifyCursorProbeError(error: unknown): 'failed' | 'unavailable' {
  if (isServiceConnectionError(error) || isMihomoApiResourceNotFoundError(error)) {
    return 'unavailable'
  }
  if (
    error instanceof ServiceAPIError &&
    (error.status === 401 || error.status === 403 || error.status === 409)
  ) {
    return 'unavailable'
  }
  if (error instanceof Error && error.message.includes('delay probe slot wait timeout')) {
    return 'unavailable'
  }
  return 'failed'
}

/**
 * `select` 模式下内核不对空闲热备席做后台体检：每轮维护（默认 30 分钟）对已载入的 6 个池席位按需限并发直测一次（≤2 并发，贴合全局探测槽上限），
 * 准确观测在位与热备席存活；设施/并发槽不可用（`classifyCursorProbeError === 'unavailable'`）绝不记为节点死亡，全部不可用时返回 `undefined`（映射为 `unreachable`）。
 */
/** 单点准入直测 `api2.cursor.sh`：跨休眠/断网或设施不可用一律返 unavailable，绝不误拒健康候选。 */
export async function probeCursorCandidate(
  node: string,
  probeLeaf: () => Promise<{ delay?: number }>
): Promise<CursorProbeOutcome> {
  const startEpoch = getSystemPowerEpoch()
  if (!isPowerEpochStillValid(startEpoch)) {
    return { kind: 'unavailable', reason: 'system power/network settling' }
  }
  try {
    const result = await probeLeaf()
    if (!isPowerEpochStillValid(startEpoch)) {
      return { kind: 'unavailable', reason: 'system power/network settling' }
    }
    if (typeof result.delay === 'number' && Number.isFinite(result.delay) && result.delay > 0) {
      return { kind: 'ok', delayMs: result.delay }
    }
    await log(`skipped ${node} (api2.cursor.sh probe returned no delay)`)
    return { kind: 'failed' }
  } catch (error) {
    if (!isPowerEpochStillValid(startEpoch) || classifyCursorProbeError(error) === 'unavailable') {
      return { kind: 'unavailable', reason: describeError(error) }
    }
    await log(`skipped ${node} (api2.cursor.sh probe failed)`)
    return { kind: 'failed' }
  }
}

export async function probeLoadedPoolLiveness(
  loaded: ReadonlySet<string>,
  probeDelay: (poolName: string) => Promise<{ delay?: number }>
): Promise<PoolLiveness | undefined> {
  const startEpoch = getSystemPowerEpoch()
  if (!isPowerEpochStillValid(startEpoch)) {
    return undefined
  }
  if (loaded.size === 0) {
    return { loaded, observed: new Map() }
  }
  const observed = new Map<string, boolean>()
  let unavailableErrors = 0
  const names = [...loaded]
  const CONCURRENCY = 2
  for (let i = 0; i < names.length; i += CONCURRENCY) {
    if (!isPowerEpochStillValid(startEpoch)) {
      return undefined
    }
    const batch = names.slice(i, i + CONCURRENCY)
    await Promise.all(
      batch.map(async (original) => {
        try {
          const { delay } = await probeDelay(poolNodeNameOf(original))
          observed.set(original, typeof delay === 'number' && Number.isFinite(delay) && delay > 0)
        } catch (error) {
          if (classifyCursorProbeError(error) === 'unavailable') {
            unavailableErrors += 1
          } else {
            observed.set(original, false)
          }
        }
      })
    )
  }
  if (!isPowerEpochStillValid(startEpoch)) {
    return undefined
  }
  return unavailableErrors === loaded.size ? undefined : { loaded, observed }
}

/** 聚合主订阅 provider、`sparkle-fast` 与顶层池副本 `/proxies` 近 6 小时的实时探测历史质量（仅用于准入筛选，失败时返回空映射，永不抛出）。 */
export async function loadLivePoolProbeQuality(
  profileId: string,
  nowMs: number = Date.now()
): Promise<ReadonlyMap<string, ProbeQualitySummary>> {
  const [providersRes, proxiesRes] = await Promise.all([
    mihomoProxyProviders().catch(() => undefined),
    mihomoProxies().catch(() => undefined)
  ])
  const providerQuality = providersRes
    ? collectProviderProbeQuality(providersRes.providers, [profileId, FAST_NODE_PROVIDER_ID], nowMs)
    : new Map<string, ProbeQualitySummary>()
  const poolQuality = proxiesRes
    ? collectPoolInlineProbeQuality(proxiesRes.proxies, nowMs)
    : new Map<string, ProbeQualitySummary>()
  return mergeProbeQualityMaps(providerQuality, poolQuality)
}
