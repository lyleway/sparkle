// [INPUT] 一轮巡检上下文 · 巡检状态 ·
//         regionPriority::AI_DEDICATED_PREFERRED_REGION/nodeMatchesRegion (POS: 地区优先级与地区匹配) ·
//         sparkleAgyGroupControl::convergeAgyProvider (POS: agy 组操作) ·
//         sparkleAgyProbeCore::isUpgradeScanDue (POS: agy 巡检状态机) ·
//         sparkleAgyProviderCore::agyProxyName (POS: agy provider 与分组配置) ·
//         sparkleAgyRound::AgyRound/isRoundCurrent/selectPin (POS: agy 一轮巡检上下文) ·
//         sparkleAgyScan::hasTimeToScan/pickScanCandidates/scanCandidates (POS: agy 候选节点扫描原语) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] upgradePinToPreferredRegion · AgyUpgradeContext
// [POS] 首选地区升级：pin 健康但不在首选地区（日本）时，限频实测首选地区的候选节点，真实 agy 请求通过的就切过去。
// pin 是粘性的（健康就不换），只靠地区优先级排序，已经健康的 pin 永远等不到换到首选地区的机会。
// 与修复扫描共用扫描原语，但没有「pin 坏了」的紧迫性，所以处处更克制：每 6 小时最多扫一次、
// 最近出过问题的节点不当候选、有 agy 会话在用出口时不动（切换会断开组上的连接）、
// 没有通过的节点就留在原 pin 上，什么都不改。

import { appendAppLog } from '../utils/log'
import { AI_DEDICATED_PREFERRED_REGION, nodeMatchesRegion } from './regionPriority'
import { convergeAgyProvider } from './sparkleAgyGroupControl'
import { isUpgradeScanDue } from './sparkleAgyProbeCore'
import { agyProxyName } from './sparkleAgyProviderCore'
import { isRoundCurrent, selectPin, type AgyRound } from './sparkleAgyRound'
import { hasTimeToScan, pickScanCandidates, scanCandidates } from './sparkleAgyScan'

export interface AgyUpgradeContext {
  /** 绝对截止时间（ms）；没有截止时间的常驻进程传 Infinity。 */
  deadlineAtMs: number
  /** 有 agy 会话正经过出口干活：切换会断开组上的连接，这时不动。 */
  sessionActive: boolean
}

/** 调用方保证 pin 刚刚实测可用；不满足升级条件时什么都不做。 */
export async function upgradePinToPreferredRegion(
  round: AgyRound,
  context: AgyUpgradeContext
): Promise<void> {
  const { proxies, regionPriority, cache, pinName, state } = round
  const nowMs = Date.now()
  if (
    context.sessionActive ||
    pinName === null ||
    nodeMatchesRegion(pinName, AI_DEDICATED_PREFERRED_REGION) ||
    !isUpgradeScanDue(state.lastUpgradeScanMs, nowMs)
  ) {
    return
  }

  const inPreferredRegion = proxies.filter((proxy) =>
    nodeMatchesRegion(agyProxyName(proxy), AI_DEDICATED_PREFERRED_REGION)
  )
  const candidates = pickScanCandidates(round, inPreferredRegion, true, nowMs)
  // 没有候选、或没时间发探测：这一轮没有做任何事，不占限频名额。
  if (candidates.length === 0 || !hasTimeToScan(context.deadlineAtMs)) {
    return
  }

  // 先占名额再扫描：扫描中途抛错也不会逐拍重复整轮探测。
  state.lastUpgradeScanMs = nowMs
  const audit = await scanCandidates(round, candidates, context.deadlineAtMs)
  if (!audit.usableNode) {
    await appendAppLog(
      `[SparkleAgyProbe]: no ${AI_DEDICATED_PREFERRED_REGION} node passed the real agy check (probed=${audit.probed}); keep ${pinName}\n`
    )
    return
  }
  // 扫描跨了几分钟：订阅被切走就不能再用旧订阅的节点写 provider。
  if (!(await isRoundCurrent(round))) {
    return
  }

  const ordered = await convergeAgyProvider(proxies, regionPriority, cache, state.flags)
  const landed = await selectPin(round, ordered, audit.usableNode)
  await appendAppLog(
    landed === audit.usableNode
      ? `[SparkleAgyProbe]: upgraded pin ${pinName} -> ${landed} probed=${audit.probed} pool=${ordered.length}\n`
      : `[SparkleAgyProbe]: WARN switching to ${audit.usableNode} failed; keep ${landed ?? 'none'}\n`
  )
}
