// [INPUT] cursorStablePoolMaintainer::maintainCursorStablePool/INITIAL_POOL_MEMORY/PoolPorts/PoolLivenessProbe/RankedCandidates (POS: Cursor 稳定池的维护编排) ·
//         cursorStablePoolCore::CURSOR_POOL_ADMISSION_KBPS/selectPoolCatalog/resolvePoolLiveness (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolPinRuntime::pollStablePoolPinNow (POS: Cursor 稳定池粘性固定接线) ·
//         cursorStablePoolStore::loadCursorStablePoolState/saveCursorStablePoolState (POS: 稳定池状态的落盘) ·
//         cursorNodeEvidenceStore::refreshCursorNodeEvidence · cursorNodeEvidenceCore::rankByEvidence/NodeEvidence (POS: 节点稳定度台账) ·
//         autoSelectQualityWalk::walkForQualifiedNode (POS: 候选遍历) ·
//         defaultAutoSwitchProxy::AUTO_SELECT_DELAY_PROBE_URL (POS: 自动选择测速目标) ·
//         sparkleThroughputProbe::measureNodeThroughput/GOOGLE_TARGET/CONTROL_TARGET (POS: 单节点下载吞吐实测) ·
//         sparkleGeminiProbe::verifyNodeGeminiRegion (POS: Gemini 地区探测与缓存) ·
//         sparkleNodeQualityCache::markNodesSunk (POS: 吞吐判劣节点的沉底记录) ·
//         sparkleFastLatencyOrder::loadSparkleFastDelaySnapshot (POS: sparkle-fast 延迟序) ·
//         sparkleFastLatencyOrderCore::collectNodeDelays (POS: 历史折算与迟滞) ·
//         sparkleFastProviderExclusions::loadFastProviderExclusions (POS: sparkle-fast 剔除/沉底依据) ·
//         sparkleFastProviderCore::FAST_NODE_PROVIDER_FILENAME/FAST_NODE_PROVIDER_ID/orderProxiesByRegionPriority/NodeDelayMap/FastProviderExclusions (POS: sparkle-fast provider 文件生成) ·
//         regionPriority::resolveAiDedicatedRegionPriority (POS: 地区优先级与地区匹配) ·
//         overrideProfile::overrideProfile (POS: 覆写层) · provider::extractProxies (POS: provider 文件热刷新) ·
//         mihomoApi::mihomoProxies/mihomoProxyProviders (POS: mihomo 控制器访问层) · networkStartupGraceCore::NETWORK_MONITOR_STARTUP_GRACE_MS (POS: 内核就绪后的启动宽限常量) ·
//         runtimeConfigSync::regenerateAndSyncProfile (POS: 运行时配置对齐接线) · utils/dirs::profilesDir · utils/yaml::parseYaml · utils/log::appendAppLog
// [OUTPUT] RankCandidateDeps · loadFastDelays · rankPoolCandidates · runCursorStablePoolMaintenance · startCursorStablePoolLoop
// [POS] Cursor 稳定池维护的运行时接线：把真实的订阅、探测、控制器与配置对齐能力装配成维护编排的端口，并按固定周期驱动；
// 延迟样本优先直读内核 `sparkle-fast` provider 实时内存记录，回退磁盘快照时按 `sparkle-fast-proxies.yaml` 原集校验指纹（避免全量商用目录与裁剪后的 fast provider 指纹错配导致候选恒为空）。
// 开关与 Cursor 规则注入同源：`cursorBidiOptimize` 关闭时规则不会把 Cursor 流量引向专用组，池既不注入也不维护。

import { readFile } from 'fs/promises'
import path from 'path'
import { getAppConfig, getProfile, getProfileConfig } from '../config'
import { profilesDir } from '../utils/dirs'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { parseYaml } from '../utils/yaml'
import { walkForQualifiedNode } from './autoSelectQualityWalk'
import { rankByEvidence, type NodeEvidence } from './cursorNodeEvidenceCore'
import { refreshCursorNodeEvidence } from './cursorNodeEvidenceStore'
import {
  CURSOR_POOL_ADMISSION_KBPS,
  resolvePoolLiveness,
  selectPoolCatalog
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
import { mihomoProxies, mihomoProxyProviders } from './mihomoApi'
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
  type FastProviderExclusions,
  type NodeDelayMap
} from './sparkleFastProviderCore'
import { loadFastProviderExclusions } from './sparkleFastProviderExclusions'
import { verifyNodeGeminiRegion } from './sparkleGeminiProbe'
import { markNodesSunk } from './sparkleNodeQualityCache'
import { CONTROL_TARGET, GOOGLE_TARGET, measureNodeThroughput } from './sparkleThroughputProbe'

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
 * 优先直接读内核 `sparkle-fast` provider 里的实时延迟样本；
 * 仅在内存样本为空时回退磁盘快照，并用 `sparkle-fast-proxies.yaml` 自身的节点集合校验指纹。
 */
export async function loadFastDelays(): Promise<NodeDelayMap> {
  try {
    const provider = (await mihomoProxyProviders()).providers[FAST_NODE_PROVIDER_ID]
    const live = collectNodeDelays(provider?.proxies ?? [], AUTO_SELECT_DELAY_PROBE_URL)
    if (live.size > 0) {
      return live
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
  loadDelays: () => Promise<NodeDelayMap>
  loadExclusions: (records: readonly Record<string, unknown>[]) => Promise<FastProviderExclusions>
  loadEvidence: () => Promise<ReadonlyMap<string, NodeEvidence>>
  log: (message: string) => Promise<void>
}

export async function rankPoolCandidates(
  catalog: PoolCatalog,
  deps: RankCandidateDeps
): Promise<RankedCandidates> {
  const records = catalog.entries.map((entry) => entry.record)
  const [proxySwitchPriority, delays, exclusions, evidence] = await Promise.all([
    deps.getRegionPriority(),
    deps.loadDelays(),
    deps.loadExclusions(records),
    deps.loadEvidence()
  ])
  const ordered = orderProxiesByRegionPriority(
    records,
    resolveAiDedicatedRegionPriority(proxySwitchPriority),
    { delayMs: delays, ...exclusions }
  )
  // 没有延迟样本的节点存活未知：为凑候选逐个实测的代价远大于收益
  const alive = ordered
    .map((record) => String(record.name))
    .filter(
      (name) =>
        delays.has(name) &&
        !exclusions.sunkNodeNames.has(name) &&
        !exclusions.blockedNodeNames.has(name)
    )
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
  loadExclusions: loadFastProviderExclusions,
  loadEvidence: () => refreshCursorNodeEvidence(),
  log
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
    walk: (candidates) =>
      walkForQualifiedNode(candidates, {
        measure: (node, role) =>
          measureNodeThroughput(node, role === 'primary' ? GOOGLE_TARGET : CONTROL_TARGET),
        isRegionEligible: async (node) => {
          const verdict = await verifyNodeGeminiRegion(node)
          return !(verdict.definitive && !verdict.eligible)
        },
        isAdmittedRecently: () => false,
        isCancelled: () => false,
        admissionKbps: CURSOR_POOL_ADMISSION_KBPS
      }),
    markSunk: (names) => markNodesSunk(names),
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
