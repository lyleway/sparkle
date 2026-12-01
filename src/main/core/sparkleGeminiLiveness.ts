// [INPUT] 内核 warning 告警流 · mihomo provider 叶子拨测 ·
//         cursorProxyGroup::DEFAULT_GENERAL_DELAY_TEST_URL/GEMINI_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         dedicatedGroups::runWhenEnabled/DedicatedGroupGate (POS: 可开关专用组注册表与开关解析) ·
//         livenessWalkCore::findFirstAlive (POS: 按给定顺序找第一个活着的节点的纯编排) ·
//         mihomoApi::mihomoGroupDetail/mihomoProviderLeafDelay/subscribeMihomoAlerts (POS: mihomo 控制器访问层) ·
//         mihomoProxyDelayCore::isMihomoApiResourceNotFoundError (POS: 节点延迟探测判定) ·
//         sparkleGeminiProviderCore::GEMINI_NODE_PROVIDER_ID (POS: gemini provider 与分组配置) ·
//         tcpDialFailureCore::createTcpDialFailureWatch (POS: 内核「TCP 拨号失败」告警的纯解析与按组观察) ·
//         utils/errorMessage::describeError (POS: 失败路径上的异常文本化) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] startSparkleGeminiLiveness
// [POS] `gemini专用` 存活层：组是内核原生的 fallback，取成员顺序里第一个「存活」的节点，存活标记只由体检
// （lazy、固定间隔，外加内核在失败密集时自己触发的一次）或单点拨测更新。节点超时型失联（握手不应答）而真实流量
// 只是零星失败时，内核不会自己体检，fallback 一直选着这个死节点直到下一次定时体检（真实内核实测：黑洞节点
// 156 s 内每个请求都在它身上失败）。这里不另造一套切换状态机（选路仍由内核做），只在真实流量拨号失败时
// 按成员顺序对节点做单点拨测，用组自己的测试 URL 纠正内核里的存活标记，fallback 随即顺延到第一个真正连得通的节点。
// 通用 URL 拨测测不出「探测通过、真实流量失败」的选择性故障，那类故障不归这里管；
// 队首的地区资格同样不归这里管（sparkleGeminiCurrentNodeGuard）。拨测只改存活标记，不改 provider、不断连接。

import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { DEFAULT_GENERAL_DELAY_TEST_URL, GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { runWhenEnabled, type DedicatedGroupGate } from './dedicatedGroups'
import { findFirstAlive } from './livenessWalkCore'
import { mihomoGroupDetail, mihomoProviderLeafDelay, subscribeMihomoAlerts } from './mihomoApi'
import { isMihomoApiResourceNotFoundError } from './mihomoProxyDelayCore'
import { GEMINI_NODE_PROVIDER_ID } from './sparkleGeminiProviderCore'
import { createTcpDialFailureWatch } from './tcpDialFailureCore'

/** 两次核实的最短间隔：一场故障每个冷却期只核实一次，不随失败条数放大。 */
const LIVENESS_COOLDOWN_MS = 30_000
/** 单点拨测的超时：与 `gemini专用` provider 体检的超时一致。 */
const LEAF_TIMEOUT_MS = 5_000
/** 分批并发拨测的批大小：成员数有上限，最坏几批就测完。 */
const LEAF_CONCURRENCY = 4

let started = false
let refreshing = false

/** 按组成员顺序拨测到第一个连得通的节点为止，把沿途失联节点的存活标记纠正过来。 */
async function refreshLiveness(): Promise<void> {
  const group = await mihomoGroupDetail(GEMINI_DEDICATED_GROUP_NAME)
  const testUrl = group.testUrl || DEFAULT_GENERAL_DELAY_TEST_URL
  let providerMissing = false

  const walk = await findFirstAlive(
    group.all,
    async (node) => {
      try {
        const result = await mihomoProviderLeafDelay(
          GEMINI_NODE_PROVIDER_ID,
          node,
          testUrl,
          LEAF_TIMEOUT_MS
        )
        return typeof result.delay === 'number' && result.delay > 0
      } catch (error) {
        if (isMihomoApiResourceNotFoundError(error)) {
          providerMissing = true
        }
        return false
      }
    },
    LEAF_CONCURRENCY
  )
  // provider 不在运行配置里：拨测打不到任何节点，这不是节点失联，不记。
  if (providerMissing || walk.dead.length === 0) {
    return
  }
  await appendAppLog(
    `[SparkleGeminiLiveness]: unreachable ${walk.dead.join(', ')}; first reachable ${walk.alive ?? 'none'}\n`
  )
}

async function refreshLivenessSafely(): Promise<void> {
  try {
    await refreshLiveness()
  } catch (error) {
    // 组不存在（开关关闭或尚未生成）：没有可核实的对象。
    if (isMihomoApiResourceNotFoundError(error)) {
      return
    }
    await appendAppLog(`[SparkleGeminiLiveness]: refresh error=${describeError(error)}\n`)
  }
}

/** 幂等：订阅内核告警，`gemini专用` 上有拨号失败就核实一次队首附近的节点；开关关闭时不拨测。 */
export function startSparkleGeminiLiveness(isEnabled: DedicatedGroupGate): void {
  if (started) {
    return
  }
  started = true
  const failures = createTcpDialFailureWatch(GEMINI_DEDICATED_GROUP_NAME, LIVENESS_COOLDOWN_MS)
  subscribeMihomoAlerts((log) => {
    if (!failures.observe(log, Date.now()) || refreshing) {
      return
    }
    refreshing = true
    void runWhenEnabled(isEnabled, refreshLivenessSafely)
      .catch(() => undefined)
      .finally(() => {
        refreshing = false
      })
  })
}
