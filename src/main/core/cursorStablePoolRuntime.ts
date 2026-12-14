// [INPUT] cursorStablePoolMaintainer::maintainCursorStablePool/INITIAL_POOL_MEMORY/PoolPorts/PoolLivenessProbe/RankedCandidates (POS: Cursor 稳定池的维护编排) ·
//         cursorStablePoolCore::POOL_HEALTH_CHECK/CursorProbeOutcome/selectPoolCatalog/resolvePoolLiveness/walkCursorPoolCandidates (POS: Cursor 稳定池的纯逻辑) ·
//         cursorProxyGroup::CURSOR_DELAY_TEST_URL (POS: Sparkle 分组名与目标地址常量) ·
//         cursorStablePoolPinRuntime::pollStablePoolPinNow (POS: Cursor 稳定池粘性固定接线) ·
//         cursorStablePoolStore::loadCursorStablePoolState/saveCursorStablePoolState (POS: 稳定池状态的落盘) ·
//         cursorNodeEvidenceStore::refreshCursorNodeEvidence · cursorNodeEvidenceCore::rankByEvidence/NodeEvidence (POS: 节点稳定度台账) ·
//         defaultAutoSwitchProxy::AUTO_SELECT_DELAY_PROBE_URL (POS: 自动选择测速目标) ·
//         sparkleFastLatencyOrder::loadSparkleFastDelaySnapshot (POS: sparkle-fast 延迟序) ·
//         sparkleFastLatencyOrderCore::collectNodeDelays (POS: 历史折算与迟滞) ·
//         sparkleFastProviderCore::FAST_NODE_PROVIDER_FILENAME/FAST_NODE_PROVIDER_ID/orderProxiesByRegionPriority/NodeDelayMap (POS: sparkle-fast provider 与地区排序) ·
//         regionPriority::resolveAiDedicatedRegionPriority (POS: 地区优先级与地区匹配) ·
//         overrideProfile::overrideProfile (POS: 覆写层) · provider::extractProxies (POS: provider 文件热刷新) ·
//         mihomoApi::mihomoProxies/mihomoProxyProviders/mihomoProviderLeafDelay (POS: mihomo 控制器访问层) ·
//         mihomoProbeCoordinator::withMihomoDelayProbeSlot (POS: 全局 delay 并发槽) ·
//         mihomoProxyDelayCore::isMihomoApiResourceNotFoundError (POS: 节点延迟探测错误判定) ·
//         service/serviceErrors::ServiceAPIError/isServiceConnectionError (POS: service API 连接/拒绝错误分类) ·
//         networkStartupGraceCore::NETWORK_MONITOR_STARTUP_GRACE_MS (POS: 内核就绪后的启动宽限常量) ·
//         runtimeConfigSync::regenerateAndSyncProfile (POS: 运行时配置对齐接线) · utils/dirs::profilesDir · utils/yaml::parseYaml · utils/log::appendAppLog
// [OUTPUT] RankCandidateDeps · classifyCursorProbeError · loadFastDelays · rankPoolCandidates · runCursorStablePoolMaintenance · startCursorStablePoolLoop
// [POS] Cursor 稳定池维护的运行时接线：把订阅、主 provider 独立双次直测 api2.cursor.sh、控制器与配置对齐装配成维护编排的端口，完全独立于自动选择吞吐沉底与 Gemini 地区锁；
// 延迟样本优先合并主订阅 provider（覆盖全部商用节点）与 sparkle-fast 的实时内存记录，回退磁盘快照时按 sparkle-fast-proxies.yaml 原集校验指纹。
// 开关与 Cursor 规则注入同源：`cursorBidiOptimize` 关闭时规则不会把 Cursor 流量引向专用组，池既不注入也不维护。

import { readFile } from 'fs/promises'
import path from 'path'
import { getAppConfig, getProfile, getProfileConfig } from '../config'
import { isServiceConnectionError, ServiceAPIError } from '../service/serviceErrors'
import { profilesDir } from '../utils/dirs'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { parseYaml } from '../utils/yaml'
import { rankByEvidence, type NodeEvidence } from './cursorNodeEvidenceCore'
import { refreshCursorNodeEvidence } from './cursorNodeEvidenceStore'
import { CURSOR_DELAY_TEST_URL } from './cursorProxyGroup'
import {
  POOL_HEALTH_CHECK,
  resolvePoolLiveness,
  selectPoolCatalog,
  walkCursorPoolCandidates,
  type CursorProbeOutcome
} from './cursorStablePoolCore'
import {
  INITIAL_POOL_MEMORY,
  maintainCursorStablePool,
  type PoolCatalog,
  type PoolLivenessProbe,
  type PoolPorts,
  type PoolRuntimeMemory,
  type RankedCandidates
} from './cursorStablePoolMaintainer'
import { pollStablePoolPinNow } from './cursorStablePoolPinRuntime'
import { loadCursorStablePoolState, saveCursorStablePoolState } from './cursorStablePoolStore'
import { AUTO_SELECT_DELAY_PROBE_URL } from './defaultAutoSwitchProxy'
import { mihomoProviderLeafDelay, mihomoProxies, mihomoProxyProviders } from './mihomoApi'
import { withMihomoDelayProbeSlot } from './mihomoProbeCoordinator'
import { isMihomoApiResourceNotFoundError } from './mihomoProxyDelayCore'
import { NETWORK_MONITOR_STARTUP_GRACE_MS } from './networkStartupGraceCore'
import { overrideProfile } from './overrideProfile'
import { extractProxies } from './provider'
import { resolveAiDedicatedRegionPriority } from './regionPriority'
import { loadSparkleFastDelaySnapshot } from './sparkleFastLatencyOrder'
import { collectNodeDelays } from './sparkleFastLatencyOrderCore'
import {
  FAST_NODE_PROVIDER_FILENAME,
  FAST_NODE_PROVIDER_ID,
  orderProxiesByRegionPriority,
  type NodeDelayMap
} from './sparkleFastProviderCore'

/** 节点质量以小时级速度变化，半小时一轮足够及时；更密只会多做无意义的重载与探测。 */
const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000

/** 首轮要等延迟快照有了存活样本：内核就绪宽限的两倍给 sparkle-fast 重排与首轮探测留出时间。 */
const FIRST_RUN_DELAY_MS = NETWORK_MONITOR_STARTUP_GRACE_MS * 2

const log = (message: string): Promise<void> => appendAppLog(`[CursorStablePool]: ${message}\n`)

async function loadCatalog(): Promise<PoolCatalog | undefined> {
  const { current } = await getProfileConfig()
  // 探测通道按 provider 节点名工作，没有订阅 provider 时池无从验证成员
  if (!current || current === 'default') {
    return undefined
  }
  const profile = await overrideProfile(current, await getProfile(current))
  return { profileId: current, entries: selectPoolCatalog(extractProxies(profile)) }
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
  getRegionPriority: () => Promise<string[]>
  loadDelays: (profileId: string) => Promise<NodeDelayMap>
  loadEvidence: () => Promise<ReadonlyMap<string, NodeEvidence>>
  log: (message: string) => Promise<void>
}

export async function rankPoolCandidates(
  catalog: PoolCatalog,
  deps: RankCandidateDeps
): Promise<RankedCandidates> {
  const records = catalog.entries.map((entry) => entry.record)
  const [proxySwitchPriority, delays, evidence] = await Promise.all([
    deps.getRegionPriority(),
    deps.loadDelays(catalog.profileId),
    deps.loadEvidence()
  ])
  const ordered = orderProxiesByRegionPriority(
    records,
    resolveAiDedicatedRegionPriority(proxySwitchPriority),
    { delayMs: delays }
  )
  // 没有延迟样本的未证明节点暂不盲测；已被台账证明稳定的节点始终保留，交由双次直测把关
  const alive = ordered
    .map((record) => String(record.name))
    .filter((name) => delays.has(name) || evidence.get(name)?.tier === 'proven')
  const names = rankByEvidence(alive, evidence)
  const proven = new Set(names.filter((name) => evidence.get(name)?.tier === 'proven'))
  if (evidence.size > 0) {
    await deps.log(
      `candidates ranked by stability evidence: ${proven.size} proven first, ${alive.length - names.length} excluded as unstable`
    )
  }
  return { names, proven }
}

const runtimeRankDeps: RankCandidateDeps = {
  getRegionPriority: async () => (await getAppConfig()).proxySwitchPriority ?? [],
  loadDelays: loadFastDelays,
  loadEvidence: () => refreshCursorNodeEvidence(),
  log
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
    return { kind: 'failed' }
  } catch (error) {
    return classifyCursorProbeError(error) === 'unavailable'
      ? { kind: 'unavailable', reason: describeError(error) }
      : { kind: 'failed' }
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
    walk: (candidates, profileId) =>
      walkCursorPoolCandidates(candidates, (node) => probeCursorCandidate(profileId, node)),
    applyMembership,
    log
  }
}

let memory: PoolRuntimeMemory = INITIAL_POOL_MEMORY
let running = false
let loopTimer: NodeJS.Timeout | undefined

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
    memory = (await maintainCursorStablePool(createPorts(), memory)).memory
  } catch (error) {
    await log(`maintenance failed: ${describeError(error)}`).catch(() => undefined)
  } finally {
    running = false
  }
}

/** 幂等：内核重启后无需重复注册；首轮延后，等内核与延迟快照就绪。 */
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
