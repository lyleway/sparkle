// [INPUT] 一轮巡检上下文 · agy 组操作 · 探测缓存 ·
//         sparkleAgyGroupControl::probeSingleNode (POS: agy 组操作) ·
//         sparkleAgyProbeCache::saveSparkleAgyProbeCache (POS: agy 探测缓存读写) ·
//         sparkleAgyProbeCore::resolveProbeTimeoutMs/runAgyAudit/AgyAuditResult (POS: agy 巡检状态机) ·
//         sparkleAgyProbeSnapshot::syncAgyProbeSnapshot (POS: agy 展示快照) ·
//         proxyTransportHealthView::getDegradedTransportNodeNamesSnapshot (POS: 全系统传输层宕机与物理入口熔断只读视图) ·
//         sparkleAgyOrderCore::orderAgyRepairProxies (POS: agy 节点的成员与顺序规则) ·
//         sparkleAgyProviderCore::agyProxyName/AgyProxyRecord (POS: agy provider 与分组配置) ·
//         sparkleAgyReputation::partitionByReputation (POS: agy 节点声誉) ·
//         sparkleAgyRound::AgyRound/roundRejections (POS: agy 一轮巡检上下文)
// [OUTPUT] pickScanCandidates · hasTimeToScan · scanCandidates
// [POS] 候选节点扫描的共用原语：修复扫描（pin 不可用）与首选地区升级扫描（pin 健康）都按它挑候选、逐个实测。
// 探测走隐藏通道，线上出口全程不变；扫描之后是否切换、怎么记账由各自的调用方决定。

import { getDegradedTransportNodeNamesSnapshot } from './proxyTransportHealthView'
import { probeSingleNode } from './sparkleAgyGroupControl'
import { saveSparkleAgyProbeCache } from './sparkleAgyProbeCache'
import { resolveProbeTimeoutMs, runAgyAudit, type AgyAuditResult } from './sparkleAgyProbeCore'
import { syncAgyProbeSnapshot } from './sparkleAgyProbeSnapshot'
import { orderAgyRepairProxies } from './sparkleAgyOrderCore'
import { agyProxyName, type AgyProxyRecord } from './sparkleAgyProviderCore'
import { partitionByReputation } from './sparkleAgyReputation'
import { roundRejections, type AgyRound } from './sparkleAgyRound'

/** 单轮扫描最多探测多少个节点：避免一次把过多请求打给 Google 触发风控。 */
const MAX_PROBES_PER_SCAN = 6
/** 扫描预算：超时节点会逐个吃掉探测超时，不能让「候选节点轮转」的窗口无限拉长。 */
const SCAN_BUDGET_MS = 5 * 60 * 1000
/** 扫描的探测超时；慢 ≠ 坏，超时只记 unknown，不把节点判死。 */
const SCAN_PROBE_TIMEOUT_MS = 60_000

/**
 * 从 `pool` 里挑出本轮要实测的候选，顺序见 `orderAgyRepairProxies`。
 * `strict` 时最近出过问题的节点连候选都不是：没有证据表明 pin 不可用时，宁可留在 pin 上。
 */
export function pickScanCandidates(
  round: AgyRound,
  pool: readonly AgyProxyRecord[],
  strict: boolean,
  nowMs: number
): AgyProxyRecord[] {
  const { regionPriority, cache, state } = round
  const rejections = roundRejections(round)
  const base = strict ? partitionByReputation(pool, cache, rejections, nowMs).clean : pool
  const transportDegraded = getDegradedTransportNodeNamesSnapshot(nowMs)
  if (transportDegraded.size === 0) {
    return orderAgyRepairProxies(
      base,
      regionPriority,
      cache,
      MAX_PROBES_PER_SCAN,
      nowMs,
      state.attempts,
      rejections,
      state.proofs
    )
  }
  const healthy = base.filter((proxy) => !transportDegraded.has(agyProxyName(proxy)))
  const degraded = strict
    ? []
    : base.filter((proxy) => transportDegraded.has(agyProxyName(proxy)))
  return [
    ...orderAgyRepairProxies(
      healthy,
      regionPriority,
      cache,
      MAX_PROBES_PER_SCAN,
      nowMs,
      state.attempts,
      rejections,
      state.proofs
    ),
    ...orderAgyRepairProxies(
      degraded,
      regionPriority,
      cache,
      MAX_PROBES_PER_SCAN,
      nowMs,
      state.attempts,
      rejections,
      state.proofs
    )
  ].slice(0, MAX_PROBES_PER_SCAN)
}

/** 离截止时间太近、发不出一次有意义的探测时返回 false。 */
export function hasTimeToScan(deadlineAtMs: number): boolean {
  return resolveProbeTimeoutMs(SCAN_PROBE_TIMEOUT_MS, deadlineAtMs, Date.now()) !== undefined
}

/** 按序实测候选，拿到第一个可用节点就停：探测走隐藏通道，任何订阅节点都能测、线上出口全程不变。 */
export async function scanCandidates(
  round: AgyRound,
  candidates: readonly AgyProxyRecord[],
  deadlineAtMs: number
): Promise<AgyAuditResult> {
  const { proxies, cache, state } = round
  const audit = await runAgyAudit(
    {
      pending: candidates,
      cache,
      budgetMs: SCAN_BUDGET_MS,
      probeTimeoutMs: SCAN_PROBE_TIMEOUT_MS,
      deadlineAtMs,
      stopOnUsable: true,
      attempted: state.attempts,
      reputation: state
    },
    { probeNode: probeSingleNode }
  )

  if (audit.probed > 0) {
    await saveSparkleAgyProbeCache(cache)
  }
  // 失败（unknown）不写缓存，但必须反映到 UI，避免整页"未测"造成误解。
  syncAgyProbeSnapshot(cache, proxies)
  return audit
}
