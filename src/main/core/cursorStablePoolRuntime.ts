// [INPUT] cursorStablePoolMaintainer::maintainCursorStablePool/INITIAL_POOL_MEMORY/PoolPorts (POS: Cursor 稳定池的维护编排) ·
//         cursorStablePoolCore::selectPoolCatalog/resolvePoolLiveness (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolStore::loadCursorStablePoolState/saveCursorStablePoolState (POS: 稳定池状态的落盘) ·
//         cursorNodeEvidenceStore::refreshCursorNodeEvidence · cursorNodeEvidenceCore::rankByEvidence (POS: 节点稳定度台账) ·
//         autoSelectQualityWalk::walkForQualifiedNode (POS: 候选遍历) ·
//         sparkleThroughputProbe::measureNodeThroughput/GOOGLE_TARGET/CONTROL_TARGET (POS: 单节点下载吞吐实测) ·
//         sparkleGeminiProbe::verifyNodeGeminiRegion (POS: Gemini 地区探测与缓存) ·
//         sparkleNodeQualityCache::markNodesSunk (POS: 吞吐判劣节点的沉底记录) ·
//         sparkleFastLatencyOrder::loadSparkleFastDelaySnapshot (POS: sparkle-fast 延迟序) ·
//         sparkleFastProviderExclusions::loadFastProviderExclusions (POS: sparkle-fast 剔除/沉底依据) ·
//         sparkleFastProviderCore::orderProxiesByRegionPriority (POS: sparkle-fast provider 文件生成) ·
//         regionPriority::resolveAiDedicatedRegionPriority (POS: 地区优先级与地区匹配) ·
//         overrideProfile::overrideProfile (POS: 覆写层) · provider::extractProxies (POS: provider 文件热刷新) ·
//         mihomoApi::mihomoProxies (POS: mihomo 控制器访问层) · networkStartupGraceCore::NETWORK_MONITOR_STARTUP_GRACE_MS (POS: 内核就绪后的启动宽限常量) ·
//         runtimeConfigSync::regenerateAndSyncProfile (POS: 运行时配置对齐接线) · utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] runCursorStablePoolMaintenance · startCursorStablePoolLoop
// [POS] Cursor 稳定池维护的运行时接线：把真实的订阅、探测、控制器与配置对齐能力装配成维护编排的端口，并按固定周期驱动；自身不含决策逻辑。
// 开关与 Cursor 规则注入同源：`cursorBidiOptimize` 关闭时规则不会把 Cursor 流量引向专用组，池既不注入也不维护。

import { getAppConfig, getProfile, getProfileConfig } from '../config'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { walkForQualifiedNode } from './autoSelectQualityWalk'
import { rankByEvidence } from './cursorNodeEvidenceCore'
import { refreshCursorNodeEvidence } from './cursorNodeEvidenceStore'
import { resolvePoolLiveness, selectPoolCatalog } from './cursorStablePoolCore'
import {
  INITIAL_POOL_MEMORY,
  maintainCursorStablePool,
  type PoolCatalog,
  type PoolPorts,
  type PoolRuntimeMemory
} from './cursorStablePoolMaintainer'
import { loadCursorStablePoolState, saveCursorStablePoolState } from './cursorStablePoolStore'
import { mihomoProxies } from './mihomoApi'
import { NETWORK_MONITOR_STARTUP_GRACE_MS } from './networkStartupGraceCore'
import { overrideProfile } from './overrideProfile'
import { extractProxies } from './provider'
import { resolveAiDedicatedRegionPriority } from './regionPriority'
import { loadSparkleFastDelaySnapshot } from './sparkleFastLatencyOrder'
import { orderProxiesByRegionPriority } from './sparkleFastProviderCore'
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

async function rankCandidates(catalog: PoolCatalog): Promise<readonly string[]> {
  const records = catalog.entries.map((entry) => entry.record)
  const [{ proxySwitchPriority = [] }, delays, exclusions, evidence] = await Promise.all([
    getAppConfig(),
    loadSparkleFastDelaySnapshot(records),
    loadFastProviderExclusions(records),
    refreshCursorNodeEvidence()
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
  const ranked = rankByEvidence(alive, evidence)
  if (evidence.size > 0) {
    const proven = ranked.filter((name) => evidence.get(name)?.tier === 'proven').length
    await log(
      `candidates ranked by stability evidence: ${proven} proven first, ${alive.length - ranked.length} excluded as unstable`
    )
  }
  return ranked
}

async function applyMembership(profileId: string): Promise<void> {
  const { regenerateAndSyncProfile } = await import('./runtimeConfigSync')
  await regenerateAndSyncProfile(profileId)
}

function createPorts(): PoolPorts {
  return {
    now: Date.now,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms)
      }),
    loadCatalog,
    rankCandidates,
    loadState: loadCursorStablePoolState,
    saveState: saveCursorStablePoolState,
    readLiveness: async () => {
      try {
        return resolvePoolLiveness((await mihomoProxies()).proxies)
      } catch {
        return undefined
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
        isCancelled: () => false
      }),
    markSunk: (names) => markNodesSunk(names),
    measureActive: (node) => measureNodeThroughput(node, GOOGLE_TARGET),
    applyMembership,
    log
  }
}

let memory: PoolRuntimeMemory = INITIAL_POOL_MEMORY
let running = false
let loopTimer: NodeJS.Timeout | undefined

/** 重入时直接跳过：一轮可能含探测与复测等待，长于周期时下一个周期不应叠加。永不抛出。 */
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
