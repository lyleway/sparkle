// [INPUT] cursorStablePoolMaintainer::maintainCursorStablePool/INITIAL_POOL_MEMORY/PoolPorts/PoolLivenessProbe (POS: Cursor 稳定池的维护编排) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/CursorProbeOutcome/originalNodeNameOf/selectPoolCatalog/resolvePoolLiveness/walkCursorPoolCandidates (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolDns::resolvePoolServerDomains (POS: 真实 IP 故障域解析) ·
//         cursorStablePoolProbe::classifyCursorProbeError/probeCursorThroughput/probeCursorThroughputWithLog/probeLoadedPoolLiveness (POS: 准入带宽实测、维护轮在位/热备存活直测与探测错误分类) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME/CURSOR_DELAY_TEST_URL (POS: Sparkle 分组名与目标地址常量) ·
//         cursorStablePoolPinRuntime::pollStablePoolPinNow (POS: Cursor 稳定池粘性固定接线) ·
//         cursorStablePoolStore::loadCursorStablePoolState/saveCursorStablePoolState (POS: 稳定池状态的落盘) ·
//         cursorNodeEvidenceStore::refreshCursorNodeEvidence · cursorNodeEvidenceCore::isSolidEvidence/rankByEvidence/NodeEvidence (POS: 节点稳定度台账) ·
//         defaultAutoSwitchProxy::AUTO_SELECT_DELAY_PROBE_URL (POS: 自动选择测速目标) ·
//         sparkleFastLatencyOrder::loadSparkleFastDelaySnapshot (POS: sparkle-fast 延迟序) ·
//         sparkleFastLatencyOrderCore::collectNodeDelays (POS: 历史折算与迟滞) ·
//         sparkleFastProviderCore::FAST_NODE_PROVIDER_FILENAME/FAST_NODE_PROVIDER_ID/NodeDelayMap (POS: sparkle-fast provider 文件生成) ·
//         subscriptionQuotaCore::filterHealthySubscriptionEntries/formatExcludedSubscriptions/resolveSubscriptionOwners (POS: 订阅余量与到期健康判定) ·
//         systemPowerGuard::isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         overrideProfile::overrideProfile (POS: 覆写层) · provider::extractProxies (POS: provider 文件热刷新) ·
//         mihomoApi::mihomoGetConnections/mihomoGroupDetail/mihomoProxies/mihomoProxyDelay/mihomoProxyProviders/mihomoProviderLeafDelay (POS: mihomo 控制器访问层) ·
//         mihomoProbeCoordinator::withMihomoDelayProbeSlot (POS: 全局 delay 并发槽) ·
//         runtimeConfigSync::regenerateAndSyncProfile (POS: 运行时配置对齐接线) · utils/dirs::profilesDir · utils/yaml::parseYaml · utils/log::appendAppLog
// [OUTPUT] RankCandidateDeps · classifyCursorProbeError · probeCursorThroughput · loadFastDelays · rankPoolCandidates · readProtectedCursorPoolMembers · runCursorStablePoolMaintenance · startCursorStablePoolLoop
// [POS] Cursor 稳定池维护的运行时接线：把订阅、真实 IP 故障域 DNS 解析、活跃连接保护、台账刷新、主 provider 双次直测 api2.cursor.sh + 独立下载吞吐底线、控制器与配置对齐装配成维护编排的端口；
// 排序严格以稳定度台账优先、延迟次之，严禁按地区或协议偏置；常规 30 分钟一轮，冷启动缺实测样本 15 秒补查、成员首次判死 5 分钟复核淘汰；`cursorBidiOptimize` 关闭时池既不注入也不维护。

import { readFile } from 'fs/promises'
import path from 'path'
import { getAppConfig, getProfile, getProfileConfig } from '../config'
import { profilesDir } from '../utils/dirs'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { parseYaml } from '../utils/yaml'
import { isSolidEvidence, rankByEvidence, type NodeEvidence } from './cursorNodeEvidenceCore'
import { refreshCursorNodeEvidence } from './cursorNodeEvidenceStore'
import { CURSOR_DEDICATED_GROUP_NAMES, CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import {
  originalNodeNameOf,
  POOL_HEALTH_CHECK,
  resolvePoolLiveness,
  selectPoolCatalog,
  walkCursorPoolCandidates,
  type CursorProbeOutcome
} from './cursorStablePoolCore'
import { resolvePoolServerDomains } from './cursorStablePoolDns'
import {
  INITIAL_POOL_MEMORY,
  maintainCursorStablePool,
  type PoolCatalog,
  type PoolLivenessProbe,
  type PoolPorts,
  type PoolRuntimeMemory
} from './cursorStablePoolMaintainer'
import { pollStablePoolPinNow } from './cursorStablePoolPinRuntime'
import {
  classifyCursorProbeError,
  probeCursorThroughput,
  probeCursorThroughputWithLog,
  probeLoadedPoolLiveness
} from './cursorStablePoolProbe'
import { loadCursorStablePoolState, saveCursorStablePoolState } from './cursorStablePoolStore'
import { AUTO_SELECT_DELAY_PROBE_URL } from './defaultAutoSwitchProxy'
import {
  mihomoGetConnections,
  mihomoGroupDetail,
  mihomoProviderLeafDelay,
  mihomoProxies,
  mihomoProxyDelay,
  mihomoProxyProviders
} from './mihomoApi'
import { withMihomoDelayProbeSlot } from './mihomoProbeCoordinator'
import { overrideProfile } from './overrideProfile'
import { extractProxies } from './provider'
import { loadSparkleFastDelaySnapshot } from './sparkleFastLatencyOrder'
import { collectNodeDelays } from './sparkleFastLatencyOrderCore'
import {
  FAST_NODE_PROVIDER_FILENAME,
  FAST_NODE_PROVIDER_ID,
  type NodeDelayMap
} from './sparkleFastProviderCore'
import {
  filterHealthySubscriptionEntries,
  formatExcludedSubscriptions,
  resolveSubscriptionOwners
} from './subscriptionQuotaCore'
import { isSystemPowerReady } from './systemPowerGuard'

export { classifyCursorProbeError, probeCursorThroughput }

/** 节点质量以小时级速度变化，半小时一轮足够及时；更密只会多做无意义的重载与探测。 */
const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000

/** 首轮极速启动延迟：已有台账或磁盘快照时 2 秒内即刻建池（~15 秒完成），不再盲等 90 秒。 */
const FIRST_RUN_DELAY_MS = 2_000
/** 首次全新安装既无台账又无延迟快照时，短间隔复试等待后台延迟样本落入，不空等 30 分钟。 */
const BOOTSTRAP_RETRY_DELAY_MS = 15_000
const MAX_BOOTSTRAP_RETRIES = 12
/** 冷启动首轮维护在首次 5 秒体检返回前跑完时，短间隔补查一次（最多 2 次）以尽早拿到真实判活。 */
const LIVENESS_RECHECK_DELAY_MS = 15_000
const MAX_LIVENESS_RECHECKS = 2
/** 池内成员首次被内核判死（deadStrikes === 1）后 5 分钟自动复核（20 次 15s 体检全死即淘汰，不再干晾 1 小时）。 */
const DEAD_RECHECK_DELAY_MS = 5 * 60 * 1000
/** 空池冷建前最多等待这么多轮（≈60 秒）延迟样本，防止少量节点先返回延迟时半盲抽抢占第 1 席。 */
const BOOTSTRAP_DELAY_WAIT_RETRIES = 4
/** 空池冷建要求达到的最低延迟样本覆盖数上限与目录占比（满 60 秒后仍不足则自动放行兜底）。 */
const BOOTSTRAP_MIN_DELAY_SAMPLES = 20
const BOOTSTRAP_MIN_DELAY_RATIO = 0.3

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
  return ev !== undefined && (ev.tier === 'proven' || isSolidEvidence(ev))
}

/**
 * 候选排序：严禁按地区选优，先按实测延迟升序（无样本的稳健节点附在末尾），再交由台账按 Wilson 上界四档重排：
 * proven（上界 ≤ 0.2%）→ 准稳健（上界 ≤ 0.5%）→ 未测或样本不足的零失败节点（按延迟升序）→ 已有失败且上界 > 0.5%；bad 直接剔除。
 */
export async function rankPoolCandidates(
  catalog: PoolCatalog,
  deps: RankCandidateDeps,
  preloadedEvidence?: ReadonlyMap<string, NodeEvidence>,
  options?: { readonly waitForDelays?: boolean }
): Promise<string[]> {
  const [delays, evidence] = await Promise.all([
    deps.loadDelays(catalog.profileId),
    preloadedEvidence ? Promise.resolve(preloadedEvidence) : deps.loadEvidence()
  ])
  if (options?.waitForDelays && catalog.entries.length > 0) {
    const required = Math.min(
      BOOTSTRAP_MIN_DELAY_SAMPLES,
      Math.max(1, Math.ceil(catalog.entries.length * BOOTSTRAP_MIN_DELAY_RATIO))
    )
    const covered = catalog.entries.filter((entry) =>
      Number.isFinite(delays.get(entry.candidate.name))
    ).length
    if (covered < required) {
      await deps.log(
        `waiting for initial delay samples (${covered}/${required}) before building empty pool`
      )
      return []
    }
  }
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
      return ev?.tier === 'unknown' && isSolidEvidence(ev)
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
 * 读取当前受活跃 Cursor 连接保护的原始节点名集合：
 * - 任何正在承载任一 Cursor 专用组活跃连接的池成员一律受保护，严禁频死在位淘汰引发整配置重载连坐其它健康组；
 * - 若连接接口短暂失败，保守保护所有可读分组的当前出口（`now` / `fixed`）；若连分组详情都不可读则返回 undefined（整步跳过）。
 */
export async function readProtectedCursorPoolMembers(
  deps: {
    loadGroups?: () => Promise<readonly ({ now?: string; fixed?: string } | undefined)[]>
    loadGroup?: () => Promise<{ now?: string; fixed?: string } | undefined>
    loadConnections?: () => Promise<ControllerConnections>
  } = {}
): Promise<ReadonlySet<string> | undefined> {
  const rawGroups = deps.loadGroups
    ? await deps.loadGroups().catch(() => [])
    : deps.loadGroup
      ? [await deps.loadGroup().catch(() => undefined)]
      : await Promise.all(
          CURSOR_DEDICATED_GROUP_NAMES.map((name) => mihomoGroupDetail(name).catch(() => undefined))
        )
  const loadedGroups = rawGroups.filter(
    (item): item is { now?: string; fixed?: string } => item !== undefined
  )
  if (loadedGroups.length === 0) {
    return undefined
  }
  const cursorGroupSet = new Set<string>(CURSOR_DEDICATED_GROUP_NAMES)
  const protectedMembers = new Set<string>()
  const protect = (poolName: string | undefined): void => {
    if (!poolName) {
      return
    }
    const original = originalNodeNameOf(poolName)
    if (original) {
      protectedMembers.add(original)
    }
  }
  try {
    const { connections } = await (deps.loadConnections ?? mihomoGetConnections)()
    for (const conn of connections ?? []) {
      if (!conn.chains?.some((hop) => cursorGroupSet.has(hop))) {
        continue
      }
      for (const hop of conn.chains) {
        protect(hop)
      }
    }
    return protectedMembers
  } catch {
    for (const group of loadedGroups) {
      protect(group.now)
      protect(group.fixed)
    }
    return protectedMembers
  }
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
    loadEvidence: () => refreshCursorNodeEvidence(),
    rankCandidates: (catalog, evidence, options) =>
      rankPoolCandidates(catalog, runtimeRankDeps, evidence, {
        waitForDelays:
          options?.isEmptyPool === true && bootstrapRetries < BOOTSTRAP_DELAY_WAIT_RETRIES
      }),
    resolveDomains: (servers) => resolvePoolServerDomains(servers),
    readProtectedMembers: () => readProtectedCursorPoolMembers(),
    loadState: loadCursorStablePoolState,
    saveState: saveCursorStablePoolState,
    readLiveness: async (): Promise<PoolLivenessProbe> => {
      try {
        const initial = resolvePoolLiveness((await mihomoProxies()).proxies)
        if (!initial) {
          return { kind: 'missing' }
        }
        const loaded = initial.loaded ?? new Set<string>()
        const liveness = await probeLoadedPoolLiveness(loaded, (poolName) =>
          mihomoProxyDelay(poolName, CURSOR_DELAY_TEST_URL, {
            timeoutMs: POOL_HEALTH_CHECK.timeout
          })
        )
        return liveness ? { kind: 'ok', liveness } : { kind: 'unreachable' }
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
let livenessRecheckTimer: NodeJS.Timeout | undefined
let livenessRechecks = 0
let deadRecheckTimer: NodeJS.Timeout | undefined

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

function scheduleLivenessRecheck(): void {
  if (livenessRecheckTimer || livenessRechecks >= MAX_LIVENESS_RECHECKS) {
    return
  }
  livenessRechecks += 1
  livenessRecheckTimer = setTimeout(() => {
    livenessRecheckTimer = undefined
    void runCursorStablePoolMaintenance()
  }, LIVENESS_RECHECK_DELAY_MS)
  livenessRecheckTimer.unref()
}

function scheduleDeadRecheck(): void {
  if (deadRecheckTimer) {
    return
  }
  deadRecheckTimer = setTimeout(() => {
    deadRecheckTimer = undefined
    void runCursorStablePoolMaintenance()
  }, DEAD_RECHECK_DELAY_MS)
  deadRecheckTimer.unref()
}

function clearDeadRecheck(): void {
  if (deadRecheckTimer) {
    clearTimeout(deadRecheckTimer)
    deadRecheckTimer = undefined
  }
}

/** 重入时直接跳过：一轮可能含探测等待，长于周期时下一个周期不应叠加。永不抛出。 */
export async function runCursorStablePoolMaintenance(): Promise<void> {
  if (running || !isSystemPowerReady()) {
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
    if (outcome.needsLivenessRecheck) {
      scheduleLivenessRecheck()
    } else {
      livenessRechecks = 0
    }
    if (outcome.hasPendingDeadCheck) {
      scheduleDeadRecheck()
    } else {
      clearDeadRecheck()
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
