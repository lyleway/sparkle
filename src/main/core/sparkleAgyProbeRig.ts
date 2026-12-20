// [INPUT] node:test 假时钟 ·
//         sparkleAgyProbe::bootstrapSparkleAgyProvider/runSparkleAgyDueDuty/reviveSparkleAgyExitOnDialFailures (POS: agy 巡检编排) 及其子模块（被测，每个用例重新加载）·
//         groupFailoverEngineHarness::flush (POS: 故障转移引擎测试夹具) ·
//         localProbeChannel::withLocalProbeChannelLock (POS: 本地隐藏探测通道) ·
//         sparkleAgyCli::requestNativeAgy (POS: 官方 agy CLI 请求) ·
//         sparkleAgyGroupControl::convergeAgyProvider/probeSingleNode/selectAgyNode (POS: agy 组操作) ·
//         sparkleAgyProbeAlert (POS: agy 探测不可用的提醒) ·
//         sparkleAgyProbeSnapshot::getSparkleAgyProbeSnapshot/syncAgyProbeSnapshot (POS: agy 展示快照) ·
//         sparkleAgyProbeMocks::installMocks (POS: sparkleAgy 行为测试的模块替身) ·
//         sparkleAgyProbeDirs::resetAgyDirs/writeCache/writeState (POS: sparkleAgy 行为测试的临时文件系统) ·
//         sparkleAgyProbeWorld::NOT_SIGNED_IN/NOW/OK/TW1/cacheKey/cacheRecord/resetWorld/world/Proxy (POS: sparkleAgyProbe 行为测试的共享状态与夹具数据) ·
//         sparkleAgyProbeAccountFixtures (POS: 探测账号被拒绝使用的 CLI 日志与结局夹具)
// [OUTPUT] useAgyRig · restartProbe · snapshot/syncSnapshot/groupControl/agyCli/probeChannel/probeAlert · runBootstrap/runDueDuty/runResidentDuty/runDialFailureRevive/adoptTaiwan2/emitAlerts/drive/expireHangingProbe/settle/drain · 重导出 sparkleAgyProbeDirs、sparkleAgyProbeWorld 与 sparkleAgyProbeAccountFixtures 的全部夹具
// [POS] sparkleAgyProbe 行为测试夹具的入口：装配模块替身、把平台固定成 macOS（探测账号与授权页拦截只在 macOS 生效）、每个用例重建临时目录与被测模块，并提供驱动被测代码的异步辅助。
// 替身见 sparkleAgyProbeMocks，临时文件系统见 sparkleAgyProbeDirs，场景状态见 sparkleAgyProbeWorld。仅供测试使用。

import { after, afterEach, before, beforeEach, mock } from 'node:test'
import { flush } from './groupFailoverEngineHarness'
import type * as ProbeChannel from './localProbeChannel'
import type * as AgyCli from './sparkleAgyCli'
import type * as AgyProbe from './sparkleAgyProbe'
import type * as AgyGroupControl from './sparkleAgyGroupControl'
import type * as ProbeAlert from './sparkleAgyProbeAlert'
import type * as AgySnapshot from './sparkleAgyProbeSnapshot'
import { resetAgyDirs, writeCache, writeState } from './sparkleAgyProbeDirs'
import { installMocks } from './sparkleAgyProbeMocks'
import {
  NOT_SIGNED_IN,
  NOW,
  OK,
  TW1,
  cacheKey,
  cacheRecord,
  resetWorld,
  world,
  type Proxy
} from './sparkleAgyProbeWorld'

export * from './sparkleAgyProbeAccountFixtures'
export * from './sparkleAgyProbeDirs'
export * from './sparkleAgyProbeWorld'

export async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    await flush()
  }
}

/** 订阅触发的核实是脱离调用方的后台任务：让它在假时钟下跑完。 */
export async function drain(): Promise<void> {
  await settle()
  await settle()
}

/** 悬挂的假进程到点会被探测超时杀掉：推进时钟到它的超时点；没有悬挂的进程时返回 false。 */
export function expireHangingProbe(): boolean {
  const wait = world.hangingTimeoutMs
  if (wait === undefined) {
    return false
  }
  world.hangingTimeoutMs = undefined
  world.perfNowMs += wait
  mock.timers.tick(wait)
  return true
}

/** 等一个异步操作做完；途中悬挂的假进程由这里推进时钟让探测超时。 */
export async function drive<T>(operation: Promise<T>): Promise<T> {
  const state = { finished: false }
  const run = operation.finally(() => {
    state.finished = true
  })
  for (let guard = 0; guard < 500 && !state.finished; guard++) {
    await settle()
    if (!state.finished) {
      expireHangingProbe()
    }
  }
  return run
}

/** 跑完一轮 bootstrap。 */
export function runBootstrap(agy: typeof AgyProbe): Promise<void> {
  return drive(agy.bootstrapSparkleAgyProvider())
}

/** 跑完一次到期巡检（常驻进程每分钟一拍 / 无头调度进程每次被唤起一次）；deadlineAtMs 省略表示不设限。 */
export function runDueDuty(agy: typeof AgyProbe, deadlineAtMs?: number): Promise<void> {
  return drive(agy.runSparkleAgyDueDuty({ deadlineAtMs }))
}

/** 跑完常驻进程的一拍：与到期巡检相同，另外开着出口卡死守卫（无头调度进程不开）。 */
export function runResidentDuty(agy: typeof AgyProbe): Promise<void> {
  return drive(agy.runSparkleAgyDueDuty({ reviveOnStall: true }))
}

/** 跑完一次存活核实（agy 出口上拨号失败时触发）；返回守卫是否换了出口。 */
export function runDialFailureRevive(agy: typeof AgyProbe): Promise<boolean> {
  return drive(agy.reviveSparkleAgyExitOnDialFailures())
}

/**
 * 池已按「通过真实请求」的节点收窄到只剩台湾-1，而它连不通：存活守卫借订阅里的台湾-2 换出口。
 * 验证台湾-2 的真实 agy 请求发不出去（探测账号没登录），守卫只能凭连得通接手，这个出口没被真实 agy 请求验证过（pin 带未验证标记）。
 * 采纳时留下的探测痕迹（假进程、通道记录）清空，用例从采纳之后开始观察；复测时间预置成「刚做过」，用来观察守卫是否让下一拍立刻到期。
 */
export async function adoptTaiwan2(agy: typeof AgyProbe): Promise<void> {
  writeCache({ [cacheKey(TW1)]: cacheRecord(true) })
  writeState({ lastPinCheckMs: NOW })
  world.members = ['台湾-1']
  world.unreachable.add('台湾-1')
  world.defaultOutcome = NOT_SIGNED_IN
  await runDialFailureRevive(agy)
  world.defaultOutcome = OK
  world.spawns = []
  world.probedVia = []
}

/** 向探针订阅的内核告警流投递 `count` 条同一 payload 的 warning；时间由假时钟决定，调用方自行推进。 */
export function emitAlerts(payload: string, count = 1): void {
  for (let index = 0; index < count; index++) {
    for (const listener of world.alertListeners) {
      listener({ type: 'warning', payload })
    }
  }
}

/** 每个用例都要从零开始：探针的几个模块各自带着内存状态。 */
const AGY_MODULES = [
  './sparkleGeminiRegionCache',
  './localProbeChannel',
  './sparkleAgyCli',
  './sparkleAgyProbeAccounts',
  './sparkleAgyProbeSnapshot',
  './sparkleAgyProbeAlert',
  './sparkleAgyGroupControl',
  './sparkleAgyRound',
  './sparkleAgyPinCheck',
  './sparkleAgyScan',
  './sparkleAgyRepair',
  './sparkleAgyUpgrade',
  './sparkleAgyLiveness',
  './sparkleAgyProbe'
] as const

/** 本用例里探针当前的展示快照。 */
export function snapshot(): AgyProbeSnapshot {
  return (require('./sparkleAgyProbeSnapshot') as typeof AgySnapshot).getSparkleAgyProbeSnapshot()
}

/** 用缓存与订阅节点重建展示快照（探针自己在每轮的固定位置做这件事）。 */
export function syncSnapshot(
  proxies: Proxy[] = world.profileProxies,
  cache: ReadonlyMap<string, { usable: boolean; rttMs: number; checkedAt: number }> = new Map()
): void {
  ;(require('./sparkleAgyProbeSnapshot') as typeof AgySnapshot).syncAgyProbeSnapshot(cache, proxies)
}

/** 本用例里的 agy CLI 请求模块（探针的最底层，可直接驱动）。 */
export function agyCli(): typeof AgyCli {
  return require('./sparkleAgyCli') as typeof AgyCli
}

/** 本用例里的本地隐藏探测通道模块：与探针共用同一个实例，测试可以用它占住通道。 */
export function probeChannel(): typeof ProbeChannel {
  return require('./localProbeChannel') as typeof ProbeChannel
}

/** 本用例里的 agy 组操作模块（探针的下层，可直接驱动）。 */
export function groupControl(): typeof AgyGroupControl {
  return require('./sparkleAgyGroupControl') as typeof AgyGroupControl
}

/** 本用例里的探测登录提醒模块：与 agy 组操作共用同一个实例，测试用它装上通知通道。 */
export function probeAlert(): typeof ProbeAlert {
  return require('./sparkleAgyProbeAlert') as typeof ProbeAlert
}

const SECRET_ENV_NAMES = [
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_API_KEY',
  'CLOUD_CODE_URL'
] as const

const ISOLATED_ENV_NAMES = [
  ...SECRET_ENV_NAMES,
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'
] as const

/** 本用例里当前的探针模块实例。 */
let probe: typeof AgyProbe

/** 模拟进程重启：被测模块丢掉全部内存状态，只剩磁盘上的文件；配置与 mihomo（world）原样保留。 */
export function restartProbe(): typeof AgyProbe {
  for (const module of AGY_MODULES) {
    delete require.cache[require.resolve(module)]
  }
  probe = require('./sparkleAgyProbe') as typeof AgyProbe
  return probe
}

export function useAgyRig(): () => typeof AgyProbe {
  const savedEnv = new Map<string, string | undefined>()
  const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

  before(() => {
    installMocks()
    for (const name of ['HOME', ...ISOLATED_ENV_NAMES]) {
      savedEnv.set(name, process.env[name])
    }
    delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
    // 探测账号与授权页拦截只在 macOS 上生效：不论测试跑在哪个系统上，行为都按 macOS 验证。
    Object.defineProperty(process, 'platform', { value: 'darwin' })
  })
  after(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
    if (savedPlatform) {
      Object.defineProperty(process, 'platform', savedPlatform)
    }
  })
  beforeEach(() => {
    resetWorld()
    resetAgyDirs()
    mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOW })
    restartProbe()
  })
  afterEach(() => {
    mock.timers.reset()
  })

  return () => probe
}
