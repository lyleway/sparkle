// [INPUT] 内核 warning 告警流 · mihomo provider 叶子拨测 · mihomo 分组固定/解除固定 ·
//         cursorProxyGroup::DEFAULT_GENERAL_DELAY_TEST_URL/GEMINI_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         dedicatedGroups::runWhenEnabled/DedicatedGroupGate (POS: 可开关专用组注册表与开关解析) ·
//         dedicatedLivenessCore::LIVENESS_*/createLogGate (POS: 专用组存活层共用规则) ·
//         livenessWalkCore::findFirstAlive (POS: 按给定顺序找第一个活着的节点的纯编排) ·
//         mihomoApi::mihomoChangeProxy/mihomoGroupDetail/mihomoProviderLeafDelay/mihomoUnfixedProxy/subscribeMihomoAlerts (POS: mihomo 控制器访问层) ·
//         mihomoProxyDelayCore::isMihomoApiResourceNotFoundError (POS: 节点延迟探测判定) ·
//         sparkleGeminiExitRotation::createGeminiExitRotation (POS: gemini专用 降级轮换) ·
//         sparkleManagedPins::clearSparkleManagedPin/getSparkleManagedPin (POS: Sparkle 带宽守护托管固定表) ·
//         sparkleGeminiProviderCore::GEMINI_NODE_PROVIDER_ID (POS: gemini provider 与分组配置) ·
//         systemPowerGuard::isSystemPowerReady (POS: 全局电源与网络就绪守卫) ·
//         tcpDialFailureCore::createTcpDialFailureWatch (POS: 内核「TCP 拨号失败」告警的纯解析与按组观察) ·
//         utils/bestEffortLog::bestEffortLog · utils/errorMessage::describeError (POS: 失败路径上的异常文本化) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] startSparkleGeminiLiveness
// [POS] `gemini专用` 存活层：组是内核原生的 fallback，取成员顺序里第一个「存活」的节点，存活标记只由体检
// （lazy、固定间隔，外加内核在失败密集时自己触发的一次）或单点拨测更新。出口有两种失效形态，内核各自看不见：
// 失联——节点超时型失联（握手不应答）而真实流量只是零星失败时，内核不会自己体检，fallback 一直选着这个死节点
// 直到下一次定时体检（真实内核实测：黑洞节点 156 s 内每个请求都在它身上失败）；这里在真实流量拨号失败时按成员顺序
// 对节点做单点拨测，用组自己的测试 URL 纠正内核里的存活标记，fallback 随即顺延到第一个真正连得通的节点。
// 降级——出口连得通、真实流量却大面积失败（对真实目标的选择性故障，通用地址的拨测测不出）：存活标记没错，
// fallback 就不会动；失败条数够多时交给 sparkleGeminiExitRotation 把组固定到下一个连得通的成员。
// 不另造一套切换状态机：选路仍由内核做，这里只纠正它依据的存活标记，降级时才临时固定一个保留期。
// 队首的地区资格不归这里管（sparkleGeminiCurrentNodeGuard）。拨测只改存活标记，不改 provider、不断连接。

import { bestEffortLog } from '../utils/bestEffortLog'
import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { DEFAULT_GENERAL_DELAY_TEST_URL, GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { runWhenEnabled, type DedicatedGroupGate } from './dedicatedGroups'
import {
  DEGRADED_FAILURE_THRESHOLD,
  DEGRADED_WINDOW_MS,
  LIVENESS_CONCURRENCY,
  LIVENESS_COOLDOWN_MS,
  LIVENESS_LOG_INTERVAL_MS,
  LIVENESS_PROBE_TIMEOUT_MS,
  createLogGate
} from './dedicatedLivenessCore'
import { findFirstAlive } from './livenessWalkCore'
import {
  mihomoChangeProxy,
  mihomoGroupDetail,
  mihomoProviderLeafDelay,
  mihomoUnfixedProxy,
  subscribeMihomoAlerts
} from './mihomoApi'
import { isMihomoApiResourceNotFoundError } from './mihomoProxyDelayCore'
import { createGeminiExitRotation } from './sparkleGeminiExitRotation'
import { clearSparkleManagedPin, getSparkleManagedPin } from './sparkleManagedPins'
import { GEMINI_NODE_PROVIDER_ID } from './sparkleGeminiProviderCore'
import { isSystemPowerReady } from './systemPowerGuard'
import { createTcpDialFailureWatch } from './tcpDialFailureCore'

let started = false
let refreshing = false

const failures = createTcpDialFailureWatch(GEMINI_DEDICATED_GROUP_NAME, LIVENESS_COOLDOWN_MS)
const logGate = createLogGate(LIVENESS_LOG_INTERVAL_MS)
// 日志只用于诊断：写不出（磁盘满 / 权限）不能让后面的轮换跟着中断。
const writeLog = bestEffortLog(appendAppLog)

/** 组不存在（开关关闭或尚未生成）时返回 undefined：没有可核实的对象。 */
async function loadGeminiGroup(): Promise<ControllerGroupDetail | undefined> {
  try {
    return await mihomoGroupDetail(GEMINI_DEDICATED_GROUP_NAME)
  } catch (error) {
    if (isMihomoApiResourceNotFoundError(error)) {
      return undefined
    }
    throw error
  }
}

const rotation = createGeminiExitRotation({
  loadGroup: loadGeminiGroup,
  pinNode: async (node) => {
    await mihomoChangeProxy(GEMINI_DEDICATED_GROUP_NAME, node, { source: 'auto' })
  },
  unpinNode: async () => {
    await mihomoUnfixedProxy(GEMINI_DEDICATED_GROUP_NAME)
  },
  externalOwnPin: () => getSparkleManagedPin(GEMINI_DEDICATED_GROUP_NAME),
  clearExternalOwnPin: () => clearSparkleManagedPin(GEMINI_DEDICATED_GROUP_NAME),
  failures,
  now: () => Date.now(),
  schedule: (task, delayMs) => {
    const timer = setTimeout(task, delayMs)
    timer.unref()
    return () => clearTimeout(timer)
  },
  log: writeLog
})

interface LeafProbe {
  isAlive: (node: string) => Promise<boolean>
  /** 拨测打到了运行配置里不存在的 provider：这不是节点失联。 */
  providerMissing: () => boolean
}

/** 用组自己的测试 URL 单点拨测（与 `gemini专用` provider 体检同一目标与超时）。 */
function createLeafProbe(testUrl: string): LeafProbe {
  let providerMissing = false
  return {
    isAlive: async (node) => {
      try {
        const result = await mihomoProviderLeafDelay(
          GEMINI_NODE_PROVIDER_ID,
          node,
          testUrl,
          LIVENESS_PROBE_TIMEOUT_MS
        )
        return typeof result.delay === 'number' && result.delay > 0
      } catch (error) {
        if (isMihomoApiResourceNotFoundError(error)) {
          providerMissing = true
        }
        return false
      }
    },
    providerMissing: () => providerMissing
  }
}

/**
 * 拨测顺序：固定的节点（自己的轮换或用户的选择）排在最前，其余按成员顺序。
 * 内核只有看到被固定的节点失联才会放开固定，而它不一定排在存活顺位的前面——不先测它，固定会一直护着一个死节点。
 * 不在成员里的孤儿固定没有拨测通道，不参与。
 */
function walkOrder({ fixed, all }: ControllerGroupDetail): string[] {
  return fixed && all.includes(fixed) ? [fixed, ...all.filter((node) => node !== fixed)] : all
}

/** 按拨测顺序测到第一个连得通的节点为止，把沿途失联节点的存活标记纠正过来，再核实当前出口有没有降级。 */
async function refreshLiveness(): Promise<void> {
  const group = await loadGeminiGroup()
  if (!group) {
    return
  }
  const probe = createLeafProbe(group.testUrl || DEFAULT_GENERAL_DELAY_TEST_URL)
  const walk = await findFirstAlive(walkOrder(group), probe.isAlive, LIVENESS_CONCURRENCY)
  // provider 不在运行配置里：拨测打不到任何节点，这不是节点失联，不记。
  if (probe.providerMissing()) {
    return
  }
  // 持续的失联每个冷却期都得出同一个结论：同一结论的日志只在间隔内写一次。
  if (walk.dead.length > 0 && logGate.allow(`unreachable:${walk.alive ?? 'none'}`, Date.now())) {
    await writeLog(
      `[SparkleGeminiLiveness]: unreachable ${walk.dead.join(', ')}; first reachable ${walk.alive ?? 'none'}\n`
    )
  }
  await rotation.rotate(probe.isAlive)
}

async function refreshLivenessSafely(): Promise<void> {
  try {
    await refreshLiveness()
  } catch (error) {
    await writeLog(`[SparkleGeminiLiveness]: refresh error=${describeError(error)}\n`)
  }
}

/** 幂等：订阅内核告警，`gemini专用` 上有拨号失败就核实一次出口；开关关闭时不拨测。 */
export function startSparkleGeminiLiveness(isEnabled: DedicatedGroupGate): void {
  if (started) {
    return
  }
  started = true
  void writeLog(
    `[SparkleGeminiLiveness]: watching dial failures group=${GEMINI_DEDICATED_GROUP_NAME} cooldown=${LIVENESS_COOLDOWN_MS / 1000}s degraded=${DEGRADED_FAILURE_THRESHOLD}/${DEGRADED_WINDOW_MS / 1000}s\n`
  )
  subscribeMihomoAlerts((log) => {
    if (!isSystemPowerReady() || !failures.observe(log, Date.now()) || refreshing) {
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
