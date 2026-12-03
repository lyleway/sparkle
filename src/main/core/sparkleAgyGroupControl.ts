// [INPUT] `🎯 agy 专用` 组（mihomo）· `sparkle-agy` provider 文件 · agy CLI 探测 · 探测缓存 ·
//         cursorProxyGroup::AGY_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         localProbeChannel::withLocalProbeChannelLock/LOCAL_PROBE_PROXY_URL (POS: 本地隐藏探测通道) ·
//         mihomoApi::mihomoChangeProxy/mihomoCloseConnections/mihomoGroupDetail/mihomoUpdateProxyProviders (POS: mihomo 控制器访问层) ·
//         sparkleAgyCli::requestNativeAgy (POS: 官方 agy CLI 请求) ·
//         sparkleAgyCliClassify::NativeAgyResponse (POS: agy CLI 运行结果的归类) ·
//         sparkleAgyProbeAlert::reportProbeAccountIneligible/reportProbeBlind/reportProbeLoginLost/reportProbeWorking (POS: agy 探测不可用的提醒) ·
//         sparkleAgyProbeCore::AgyAuditOutcome (POS: agy 巡检状态机) ·
//         sparkleAgyProbeSnapshot::recordAgyAttempt (POS: agy 展示快照) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_FILENAME/AGY_NODE_PROVIDER_ID/agyProxyName/buildSparkleAgyProviderDocument… (POS: agy provider 与分组配置) ·
//         utils/dirs::profilesDir (POS: 应用目录与路径常量) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志) ·
//         utils/yaml::stringifyYaml (POS: YAML 解析与序列化)
// [OUTPUT] probeSingleNode · convergeAgyProvider · selectAgyNode · SelectAgyNodeOptions
// [POS] 对 agy 的全部操作：归因安全且不碰线上出口的单节点探测、provider 收敛、切换选择。
// 探测只走本地隐藏探测通道，`🎯 agy 专用` 组与用户的连接在探测期间纹丝不动；只有 provider 收敛与切换选择才会改动线上出口，
// 出口改动后默认立即断掉旧连接，否则新请求可能复用旧出口；旧出口没坏、只是换到更优节点时可以不断（`selectAgyNode` 的 `closeStale`）。

import { performance } from 'node:perf_hooks'
import { writeFile } from 'fs/promises'
import path from 'path'
import { profilesDir } from '../utils/dirs'
import { appendAppLog } from '../utils/log'
import { stringifyYaml } from '../utils/yaml'
import { AGY_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { LOCAL_PROBE_PROXY_URL, withLocalProbeChannelLock } from './localProbeChannel'
import {
  mihomoChangeProxy,
  mihomoCloseConnections,
  mihomoGroupDetail,
  mihomoUpdateProxyProviders
} from './mihomoApi'
import { requestNativeAgy } from './sparkleAgyCli'
import type { NativeAgyResponse } from './sparkleAgyCliClassify'
import {
  reportProbeAccountIneligible,
  reportProbeBlind,
  reportProbeLoginLost,
  reportProbeWorking
} from './sparkleAgyProbeAlert'
import { recordAgyAttempt } from './sparkleAgyProbeSnapshot'
import {
  AGY_NODE_PROVIDER_FILENAME,
  AGY_NODE_PROVIDER_ID,
  agyProxyName,
  buildSparkleAgyProviderDocument,
  classifyAgyProbeResponse,
  type AgyNodeProbeCache,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import type { AgyAuditOutcome } from './sparkleAgyProbeCore'

/** 组当前实际生效的节点；组尚未生成时返回 null（此时任何探测结论都不可归因）。 */
async function currentAgySelection(): Promise<string | null> {
  try {
    const detail = await mihomoGroupDetail(AGY_DEDICATED_GROUP_NAME)
    return String(detail?.now ?? '').trim() || null
  } catch {
    return null
  }
}

/** 切组之前的连接全部走旧出口；旧出口不可信时切完必须清掉，否则新请求可能复用旧出口。 */
async function closeAgyConnections(): Promise<void> {
  await mihomoCloseConnections(AGY_DEDICATED_GROUP_NAME)
}

/**
 * 单节点探测。归因保证：探测进程的全部连接经本地隐藏探测通道出站，通道在持锁期间固定在 `node` 上，
 * 所以结论只可能属于这个节点；`🎯 agy 专用` 组与用户的连接全程不动。
 * 通道切不到该节点（订阅已移除它、控制器不可用）时返回 unknown：跳过它，不要因为单个节点中止整轮巡检。
 */
export async function probeSingleNode(node: string, timeoutMs: number): Promise<AgyAuditOutcome> {
  let measured: { response: NativeAgyResponse; rttMs: number }
  try {
    measured = await withLocalProbeChannelLock(node, async () => {
      // 换账号重跑时 CLI 会被起多次：只给最后一次运行计时，在被拒账号上白跑的那几秒不能算进这个节点的往返耗时。
      let startMs = performance.now()
      const response = await requestNativeAgy(timeoutMs, LOCAL_PROBE_PROXY_URL, () => {
        startMs = performance.now()
      })
      return { response, rttMs: Math.max(1, Math.round(performance.now() - startMs)) }
    })
  } catch {
    return { verdict: 'unknown', rttMs: 0, fatal: false, cause: 'channel' }
  }
  const { response, rttMs } = measured

  if (response.kind === 'unreachable') {
    recordAgyAttempt(node, 'failed', 'agy CLI 无法启动')
    return { verdict: 'unknown', rttMs: 0, fatal: true, cause: 'cli-unavailable' }
  }
  if (response.kind === 'unauthenticated') {
    // 登录态是探测手段的前提，与这个节点无关：不登记失败、不下结论，整轮中止；重新登录后下一次复测自然接上。
    await appendAppLog(
      `[SparkleAgyProbe]: WARN agy CLI is not signed in (${response.reason}); probing is paused until it is\n`
    )
    reportProbeLoginLost(response.reason)
    return { verdict: 'unknown', rttMs: 0, fatal: true, cause: 'not-signed-in' }
  }
  if (response.kind === 'account-ineligible') {
    // 与登录不可用同理：账号是探测手段的前提，与这个节点无关。候选账号都被 Google 拒绝使用（要先验证）时
    // 不登记失败、不下结论，整轮中止；账号在 Agy 管家里处理好后，下一次复测自然接上。
    await appendAppLog(
      `[SparkleAgyProbe]: WARN agy probe account cannot be used (${response.reason}); probing is paused until it can\n`
    )
    reportProbeAccountIneligible()
    return { verdict: 'unknown', rttMs: 0, fatal: true, cause: 'account-ineligible' }
  }
  if (response.kind === 'blind') {
    // 探测手段失效：CLI 拒绝了调用本身，对任何节点都得不出结论。不登记失败、不下结论，整轮中止并报告，
    // 否则每个候选都「测不出」，巡检把它当成全灭去拉长退避，手段修好后还要白等。
    await appendAppLog(
      `[SparkleAgyProbe]: WARN the agy CLI rejected the probe invocation (${response.evidence.replace(/\s+/g, ' ').trim()}); probing is paused until the probe is updated\n`
    )
    reportProbeBlind()
    return { verdict: 'unknown', rttMs: 0, fatal: true, cause: 'probe-rejected' }
  }
  if (response.kind === 'refresh-failed') {
    // 刷新令牌时出错但登录没被否定：这个出口连不上令牌端点，或 Google 瞬时故障。
    // 和超时一样只说明这次没跑通：不下结论、不中止，换下一个节点照常试。
    recordAgyAttempt(node, 'failed', '登录刷新失败')
    return { verdict: 'unknown', rttMs, fatal: false, cause: 'token-refresh' }
  }
  if (response.kind === 'timeout') {
    recordAgyAttempt(node, 'failed', '超时')
    return { verdict: 'unknown', rttMs, fatal: false, cause: 'timeout' }
  }
  const verdict = classifyAgyProbeResponse(response.status, response.body)
  if (verdict === 'usable') {
    recordAgyAttempt(node, 'usable')
  } else if (verdict === 'unusable') {
    recordAgyAttempt(node, 'unusable', '地区不支持')
  } else {
    recordAgyAttempt(node, 'failed', `HTTP ${response.status}`)
  }
  // 拿到可用 / 地区被拒的结论，说明登录与探测手段都是通的；其它结论说明不了它们的状态。
  if (verdict === 'usable' || verdict === 'unusable') {
    reportProbeWorking()
    return { verdict, rttMs, fatal: false }
  }
  return { verdict, rttMs, fatal: verdict === 'fatal', cause: `http-${response.status}` }
}

/** provider 文档里的节点一定有名字：没有名字的节点在生成文档时就被排除了。 */
function providerNames(documentProxies: readonly AgyProxyRecord[]): string[] {
  return documentProxies.map(agyProxyName)
}

function sameMemberSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false
  }
  const set = new Set(right)
  return left.every((name) => set.has(name))
}

/** 重载 provider 时 mihomo 可能因成员消失改写组选择；选择一变就必须断旧连接。 */
async function reloadAgyProvider(): Promise<void> {
  const before = await currentAgySelection()
  await mihomoUpdateProxyProviders(AGY_NODE_PROVIDER_ID)
  const after = await currentAgySelection()
  if (after !== before) {
    await closeAgyConnections().catch(() => undefined)
  }
}

/**
 * 把 `sparkle-agy` provider 收敛到目标集合（`retain` 是必须留住的出口，见 `buildSparkleAgyProviderDocument`）：
 * 成员集合没变就不写盘、不热重载 —— 避免每轮都打断 provider（重载可能重置组选择）。
 */
export async function convergeAgyProvider(
  proxies: readonly AgyProxyRecord[],
  regionPriority: readonly string[],
  probeCache: AgyNodeProbeCache | undefined,
  rejections?: ReadonlyMap<string, number>,
  retain?: readonly string[]
): Promise<string[]> {
  const document = buildSparkleAgyProviderDocument({
    proxies,
    regionPriority,
    probeCache,
    rejections,
    retain
  })
  const names = providerNames(document.proxies)
  if (names.length === 0) {
    return []
  }

  const detail = await mihomoGroupDetail(AGY_DEDICATED_GROUP_NAME).catch(() => undefined)
  if (sameMemberSet(names, detail?.all ?? [])) {
    return names
  }

  await writeFile(
    path.join(profilesDir(), AGY_NODE_PROVIDER_FILENAME),
    stringifyYaml(document),
    'utf8'
  )
  await reloadAgyProvider()
  return names
}

export interface SelectAgyNodeOptions {
  /**
   * 切换后断掉组上的旧连接，让后续请求立刻走新出口。默认 true：旧出口坏了必须这样。
   * 旧出口没坏、只是换到更优节点时传 false：在途请求不受影响，已有长连接继续走旧出口直到自然结束，
   * 新建连接走新出口（select 组只影响新建连接）。
   */
  closeStale?: boolean
}

/**
 * 切换选择；当前已经是目标节点时不做任何动作。默认同时断掉旧连接，让旧出口立即失效。
 * 返回组最终所处的节点：切换失败时是原来的节点，候选池为空时是 null。
 */
export async function selectAgyNode(
  ordered: readonly string[],
  preferred?: string | null,
  { closeStale = true }: SelectAgyNodeOptions = {}
): Promise<string | null> {
  if (ordered.length === 0) {
    return null
  }
  const target = preferred && ordered.includes(preferred) ? preferred : ordered[0]
  const before = await currentAgySelection()
  if (before === target) {
    return target
  }
  const switched = await mihomoChangeProxy(AGY_DEDICATED_GROUP_NAME, target).catch(() => false)
  if (!switched) {
    return before
  }
  if (closeStale) {
    await closeAgyConnections().catch(() => undefined)
  }
  return target
}
