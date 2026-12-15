// [INPUT] cursorStablePoolMaintainer::maintainCursorStablePool/INITIAL_POOL_MEMORY/PoolPorts/PoolLivenessProbe (POS: Cursor 稳定池的维护编排) ·
//         cursorStablePoolCore::CURSOR_POOL_MIN_THROUGHPUT_KBPS/POOL_HEALTH_CHECK/CursorProbeOutcome/CursorThroughputOutcome/selectPoolCatalog/resolvePoolLiveness/walkCursorPoolCandidates (POS: Cursor 稳定池的纯逻辑) ·
//         cursorProxyGroup::CURSOR_DELAY_TEST_URL (POS: Sparkle 分组名与目标地址常量) ·
//         cursorStablePoolPinRuntime::pollStablePoolPinNow (POS: Cursor 稳定池粘性固定接线) ·
//         cursorStablePoolStore::loadCursorStablePoolState/saveCursorStablePoolState (POS: 稳定池状态的落盘) ·
//         cursorNodeEvidenceStore::refreshCursorNodeEvidence · cursorNodeEvidenceCore::GOOD_MAX_FAILURE_RATE/rankByEvidence/NodeEvidence (POS: 节点稳定度台账) ·
//         defaultAutoSwitchProxy::AUTO_SELECT_DELAY_PROBE_URL (POS: 自动选择测速目标) ·
//         sparkleFastLatencyOrder::loadSparkleFastDelaySnapshot (POS: sparkle-fast 延迟序) ·
//         sparkleFastLatencyOrderCore::collectNodeDelays (POS: 历史折算与迟滞) ·
//         sparkleFastProviderCore::FAST_NODE_PROVIDER_FILENAME/FAST_NODE_PROVIDER_ID/NodeDelayMap (POS: sparkle-fast provider 文件生成) ·
//         sparkleThroughputProbe::measureNodeThroughput/GOOGLE_TARGET/CONTROL_TARGET/ThroughputTarget (POS: 单节点下载吞吐实测) ·
//         sparkleNodeQualityCore::ADMISSION_KBPS/ThroughputReading (POS: 节点质量闸门纯决策层) ·
//         nodeThroughputMemory::rememberHealthyThroughputNode (POS: 跨组健康吞吐缓存) ·
//         subscriptionQuotaCore::filterHealthySubscriptionEntries/formatExcludedSubscriptions/resolveSubscriptionOwners (POS: 订阅余量与到期健康判定) ·
//         overrideProfile::overrideProfile (POS: 覆写层) · provider::extractProxies (POS: provider 文件热刷新) ·
//         mihomoApi::mihomoProxies/mihomoProxyProviders/mihomoProviderLeafDelay (POS: mihomo 控制器访问层) ·
//         mihomoProbeCoordinator::withMihomoDelayProbeSlot (POS: 全局 delay 并发槽) ·
//         mihomoProxyDelayCore::isMihomoApiResourceNotFoundError (POS: 节点延迟探测错误判定) ·
//         service/serviceErrors::ServiceAPIError/isServiceConnectionError (POS: service API 连接/拒绝错误分类) ·
//         runtimeConfigSync::regenerateAndSyncProfile (POS: 运行时配置对齐接线) · utils/dirs::profilesDir · utils/yaml::parseYaml · utils/log::appendAppLog
// [OUTPUT] RankCandidateDeps · classifyCursorProbeError · probeCursorThroughput · loadFastDelays · rankPoolCandidates · runCursorStablePoolMaintenance · startCursorStablePoolLoop
// [POS] Cursor 稳定池维护的运行时接线：把订阅、主 provider 双次直测 api2.cursor.sh + 独立下载吞吐底线（≥150 KB/s，仅入池把关、不读写自动选择沉底与 Gemini 地区锁）、控制器与配置对齐装配成维护编排的端口；
// 排序严格以稳定度台账优先、延迟次之，严禁按地区选优；延迟样本优先合并主订阅 provider 与 sparkle-fast 的实时内存记录，回退磁盘快照时按 sparkle-fast-proxies.yaml 原集校验指纹。
// 开关与 Cursor 规则注入同源：`cursorBidiOptimize` 关闭时规则不会把 Cursor 流量引向专用组，池既不注入也不维护。

import { readFile } from 'fs/promises'
import path from 'path'
import { getAppConfig, getProfile, getProfileConfig } from '../config'
import { isServiceConnectionError, ServiceAPIError } from '../service/serviceErrors'
import { profilesDir } from '../utils/dirs'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { parseYaml } from '../utils/yaml'
import { GOOD_MAX_FAILURE_RATE, rankByEvidence, type NodeEvidence } from './cursorNodeEvidenceCore'
import { refreshCursorNodeEvidence } from './cursorNodeEvidenceStore'
import { CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import {
  CURSOR_POOL_MIN_THROUGHPUT_KBPS,
  POOL_HEALTH_CHECK,
  resolvePoolLiveness,
  selectPoolCatalog,
  walkCursorPoolCandidates,
  type CursorProbeOutcome,
  type CursorThroughputOutcome
} from './cursorStablePoolCore'
import {
  INITIAL_POOL_MEMORY,
  maintainCursorStablePool,
  type PoolCatalog,
  type PoolLivenessProbe,
  type PoolPorts,
  type PoolRuntimeMemory
} from './cursorStablePoolMaintainer'
import { pollStablePoolPinNow } from './cursorStablePoolPinRuntime'
import { loadCursorStablePoolState, saveCursorStablePoolState } from './cursorStablePoolStore'
import { AUTO_SELECT_DELAY_PROBE_URL } from './defaultAutoSwitchProxy'
import { mihomoProviderLeafDelay, mihomoProxies, mihomoProxyProviders } from './mihomoApi'
import { withMihomoDelayProbeSlot } from './mihomoProbeCoordinator'
import { isMihomoApiResourceNotFoundError } from './mihomoProxyDelayCore'
import { overrideProfile } from './overrideProfile'
import { extractProxies } from './provider'
import { loadSparkleFastDelaySnapshot } from './sparkleFastLatencyOrder'
import { collectNodeDelays } from './sparkleFastLatencyOrderCore'
import {
  FAST_NODE_PROVIDER_FILENAME,
  FAST_NODE_PROVIDER_ID,
  type NodeDelayMap
} from './sparkleFastProviderCore'
import { ADMISSION_KBPS, type ThroughputReading } from './sparkleNodeQualityCore'
import { rememberHealthyThroughputNode } from './nodeThroughputMemory'
import {
  CONTROL_TARGET,
  GOOGLE_TARGET,
  measureNodeThroughput,
  type ThroughputTarget
} from './sparkleThroughputProbe'
import {
  filterHealthySubscriptionEntries,
  formatExcludedSubscriptions,
  resolveSubscriptionOwners
} from './subscriptionQuotaCore'

/** 节点质量以小时级速度变化，半小时一轮足够及时；更密只会多做无意义的重载与探测。 */
const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000

/** 首轮极速启动延迟：已有台账或磁盘快照时 2 秒内即刻建池（~15 秒完成），不再盲等 90 秒。 */
const FIRST_RUN_DELAY_MS = 2_000
/** 首次全新安装既无台账又无延迟快照时，短间隔复试等待后台延迟样本落入，不空等 30 分钟。 */
const BOOTSTRAP_RETRY_DELAY_MS = 15_000
const MAX_BOOTSTRAP_RETRIES = 12

const log = (message: string): Promise<void> => appendAppLog(`[CursorStablePool]: ${message}\n`)

async function readSourceProxyNames(sourceId: string): Promise<string[]> {
  const sourceProfile = await getProfile(sourceId).catch(() => undefined)
  if (!sourceProfile) {
    return []
  }
  return extractProxies(sourceProfile).flatMap((proxy) => {
    const name = (proxy as Record<string, unknown> | null)?.name
    return typeof name === 'string' && name.length > 0 ? [name] : []
  })
}

async function loadCatalog(): Promise<PoolCatalog | undefined> {
  const { current, items } = await getProfileConfig()
  // 探测通道按 provider 节点名工作，没有订阅 provider 时池无从验证成员
  if (!current || current === 'default') {
    return undefined
  }
  const profile = await overrideProfile(current, await getProfile(current))
  const entries = selectPoolCatalog(extractProxies(profile))
  const currentItem = items.find((item) => item.id === current)
  const owners = await resolveSubscriptionOwners(
    currentItem,
    items,
    entries.map((entry) => entry.candidate.name),
    readSourceProxyNames
  )
  const { kept, excludedSources, fallbackKeptAll } = filterHealthySubscriptionEntries(
    entries,
    (entry) => entry.candidate.name,
    owners,
    Date.now()
  )
  if (excludedSources.length > 0) {
    const summary = formatExcludedSubscriptions(excludedSources)
    await log(
      fallbackKeptAll
        ? `all subscriptions are low-quota or expiring (${summary}); keeping nodes to avoid empty pool`
        : `excluded nodes from low-quota/expiring subscriptions: ${summary}`
    )
  }
  return { profileId: current, entries: [...kept] }
}

/**
 * 优先直接读内核实时延迟样本：先读主订阅 provider（涵盖全部商用节点，不受 Gemini 锁区或自动选择沉底裁剪），
 * 再用 `sparkle-fast` 补齐尚无主 provider 样本的节点；仅当内存样本为空时回退磁盘快照。
 */
export async function loadFastDelays(profileId?: string): Promise<NodeDelayMap> {
  try {
    const { providers } = await mihomoProxyProviders()
    const merged = new Map<string, number>()
    if (profileId) {
      const mainDelays = collectNodeDelays(
        providers[profileId]?.proxies ?? [],
        CURSOR_DELAY_TEST_URL
      )
      for (const [name, delay] of mainDelays) {
        merged.set(name, delay)
      }
    }
    const fastDelays = collectNodeDelays(
      providers[FAST_NODE_PROVIDER_ID]?.proxies ?? [],
      AUTO_SELECT_DELAY_PROBE_URL
    )
    for (const [name, delay] of fastDelays) {
      if (!merged.has(name)) {
        merged.set(name, delay)
      }
    }
    if (merged.size > 0) {
      return merged
    }
  } catch {
    // 控制器暂不可达时退回磁盘快照
  }
  try {
    const filePath = path.join(profilesDir(), FAST_NODE_PROVIDER_FILENAME)
    const document = parseYaml<{ proxies?: Record<string, unknown>[] }>(
      await readFile(filePath, 'utf8')
    )
    return await loadSparkleFastDelaySnapshot(document.proxies ?? [])
  } catch {
    return new Map()
  }
}

export interface RankCandidateDeps {
  loadDelays: (profileId: string) => Promise<NodeDelayMap>
  loadEvidence: () => Promise<ReadonlyMap<string, NodeEvidence>>
  log: (message: string) => Promise<void>
}

function hasPositiveStabilityEvidence(ev: NodeEvidence | undefined): boolean {
  if (!ev) {
    return false
  }
  return ev.tier === 'proven' || ev.upperBound <= GOOD_MAX_FAILURE_RATE
}

/**
 * 候选排序：严禁按地区选优，先按实测延迟升序（无样本的稳健节点附在末尾），再交由台账按 Wilson 上界四档重排：
 * proven（上界 ≤ 0.2%）→ 准稳健（上界 ≤ 0.5%）→ 未测或样本不足的零失败节点（按延迟升序）→ 已有失败且上界 > 0.5%；bad 直接剔除。
 */
export async function rankPoolCandidates(
  catalog: PoolCatalog,
  deps: RankCandidateDeps
): Promise<string[]> {
  const [delays, evidence] = await Promise.all([
    deps.loadDelays(catalog.profileId),
    deps.loadEvidence()
  ])
  const eligible = catalog.entries
    .map((entry, index) => ({
      name: entry.candidate.name,
      index,
      delay: delays.get(entry.candidate.name) ?? Number.POSITIVE_INFINITY
    }))
    .filter(
      (item) => Number.isFinite(item.delay) || hasPositiveStabilityEvidence(evidence.get(item.name))
    )
    .sort((a, b) => (a.delay !== b.delay ? a.delay - b.delay : a.index - b.index))
    .map((item) => item.name)
  const names = rankByEvidence(eligible, evidence)
  if (evidence.size > 0) {
    const provenCount = names.filter((name) => evidence.get(name)?.tier === 'proven').length
    const solidCount = names.filter((name) => {
      const ev = evidence.get(name)
      return ev?.tier === 'unknown' && ev.upperBound <= GOOD_MAX_FAILURE_RATE
    }).length
    await deps.log(
      `candidates ranked by stability: ${provenCount} proven, ${solidCount} solid, ${eligible.length - names.length} excluded as unstable`
    )
  }
  return names
}

const runtimeRankDeps: RankCandidateDeps = {
  loadDelays: loadFastDelays,
  loadEvidence: () => refreshCursorNodeEvidence(),
  log
}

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
  const primary = await measure(node, GOOGLE_TARGET)
  if (primary.kind === 'unavailable') {
    return { kind: 'unavailable', reason: 'throughput probe channel unavailable' }
  }
  if (primary.kind === 'measured') {
    return { kind: 'measured', kbps: primary.kbps }
  }
  const control = await measure(node, CONTROL_TARGET)
  if (control.kind === 'unavailable') {
    return { kind: 'unavailable', reason: 'throughput probe channel unavailable' }
  }
  return control.kind === 'measured' ? { kind: 'measured', kbps: control.kbps } : { kind: 'failed' }
}

async function probeCursorThroughputWithLog(node: string): Promise<CursorThroughputOutcome> {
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

async function probeCursorCandidate(profileId: string, node: string): Promise<CursorProbeOutcome> {
  try {
    const result = await withMihomoDelayProbeSlot(() =>
      mihomoProviderLeafDelay(profileId, node, CURSOR_DELAY_TEST_URL, POOL_HEALTH_CHECK.timeout)
    )
    if (typeof result.delay === 'number' && Number.isFinite(result.delay) && result.delay > 0) {
      return { kind: 'ok', delayMs: result.delay }
    }
    await log(`skipped ${node} (api2.cursor.sh probe returned no delay)`)
    return { kind: 'failed' }
  } catch (error) {
    if (classifyCursorProbeError(error) === 'unavailable') {
      return { kind: 'unavailable', reason: describeError(error) }
    }
    await log(`skipped ${node} (api2.cursor.sh probe failed)`)
    return { kind: 'failed' }
  }
}

async function applyMembership(profileId: string): Promise<void> {
  const { regenerateAndSyncProfile } = await import('./runtimeConfigSync')
  await regenerateAndSyncProfile(profileId)
  // 成员被移出并重载后可能从 cache.db 还原出孤儿固定：立即清理，不等下一个 3 秒节拍
  await pollStablePoolPinNow()
}

function createPorts(): PoolPorts {
  return {
    now: Date.now,
    loadCatalog,
    rankCandidates: (catalog) => rankPoolCandidates(catalog, runtimeRankDeps),
    loadState: loadCursorStablePoolState,
    saveState: saveCursorStablePoolState,
    readLiveness: async (): Promise<PoolLivenessProbe> => {
      try {
        const liveness = resolvePoolLiveness((await mihomoProxies()).proxies)
        return liveness ? { kind: 'ok', liveness } : { kind: 'missing' }
      } catch {
        return { kind: 'unreachable' }
      }
    },
    walk: (candidates, profileId, options) =>
      walkCursorPoolCandidates(
        candidates,
        (node) => probeCursorCandidate(profileId, node),
        probeCursorThroughputWithLog,
        {
          maxDelayMs: options?.maxDelayMs,
          onSlowDeferred: (node, delays) => {
            const rttText = delays.map((ms) => `${Math.round(ms)}ms`).join(' / ')
            return log(`deferred ${node} (api2.cursor.sh ${rttText} > ${options?.maxDelayMs}ms)`)
          }
        }
      ),
    applyMembership,
    log
  }
}

let memory: PoolRuntimeMemory = INITIAL_POOL_MEMORY
let running = false
let loopTimer: NodeJS.Timeout | undefined
let bootstrapRetryTimer: NodeJS.Timeout | undefined
let bootstrapRetries = 0

function scheduleBootstrapRetry(): void {
  if (bootstrapRetryTimer || bootstrapRetries >= MAX_BOOTSTRAP_RETRIES) {
    return
  }
  bootstrapRetries += 1
  bootstrapRetryTimer = setTimeout(() => {
    bootstrapRetryTimer = undefined
    void runCursorStablePoolMaintenance()
  }, BOOTSTRAP_RETRY_DELAY_MS)
  bootstrapRetryTimer.unref()
}

/** 重入时直接跳过：一轮可能含探测等待，长于周期时下一个周期不应叠加。永不抛出。 */
export async function runCursorStablePoolMaintenance(): Promise<void> {
  if (running) {
    return
  }
  running = true
  try {
    const { cursorBidiOptimize = true } = await getAppConfig()
    if (cursorBidiOptimize === false) {
      return
    }
    const outcome = await maintainCursorStablePool(createPorts(), memory)
    memory = outcome.memory
    if (outcome.needsBootstrapRetry) {
      scheduleBootstrapRetry()
    } else {
      bootstrapRetries = 0
    }
  } catch (error) {
    await log(`maintenance failed: ${describeError(error)}`).catch(() => undefined)
  } finally {
    running = false
  }
}

/** 幂等：内核重启后无需重复注册；首轮 2 秒极速启动，若全新冷启动尚缺样本则自动短重试。 */
export function startCursorStablePoolLoop(): void {
  if (loopTimer) {
    return
  }
  setTimeout(() => {
    void runCursorStablePoolMaintenance()
  }, FIRST_RUN_DELAY_MS).unref()
  loopTimer = setInterval(() => {
    void runCursorStablePoolMaintenance()
  }, MAINTENANCE_INTERVAL_MS)
  loopTimer.unref()
}
