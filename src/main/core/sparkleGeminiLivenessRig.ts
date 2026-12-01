// [INPUT] node:test 模块替身 · sparkleGeminiLiveness（被测，由 loadLiveness 每个用例重新加载）· groupFailoverEngineHarness::flush
// [OUTPUT] NOW · COOLDOWN_MS · world · resetWorld · installMocks · loadLiveness · failedDial · emit · drain · tested · verdictLogs
// [POS] sparkleGeminiLiveness 行为测试的共享夹具：mihomo 控制器与日志的替身，状态由 world 驱动（成员与存活、固定与解除固定、
// 拨测记录、告警订阅）。仅供测试使用。

import { mock } from 'node:test'
import { flush } from './groupFailoverEngineHarness'
import type * as GeminiLiveness from './sparkleGeminiLiveness'

export const NOW = 1_700_000_000_000
export const COOLDOWN_MS = 30_000
/** 与默认测试 URL 刻意不同：证明拨测用的是组自己的 URL，而不是写死的默认值。 */
export const GROUP_URL = 'https://probe.example/generate_204'

interface LeafTest {
  provider: string
  node: string
  url: string
  timeoutMs: number
}

interface WorldGroup {
  all: string[]
  testUrl?: string
  now: string
  fixed?: string
}

export const world = {
  group: { all: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'], now: 'n1', testUrl: GROUP_URL } as WorldGroup,
  groupFailure: undefined as undefined | Error,
  unreachable: new Set<string>(),
  /** 拨测一律报「找不到资源」（provider 还没进入运行配置）。 */
  providerMissing: false,
  leafTests: [] as LeafTest[],
  /** 控制器收到的固定请求与解除固定请求。 */
  pins: [] as Array<{ group: string; node: string; options: unknown }>,
  unpins: [] as string[],
  /** 每次拨测给出结果之前调用，可以挂起拨测。 */
  onLeafTest: undefined as undefined | (() => Promise<void>),
  listeners: [] as Array<(log: ControllerLog) => void>,
  logs: [] as string[],
  logFails: false
}

export function resetWorld(): void {
  world.group = { all: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'], now: 'n1', testUrl: GROUP_URL }
  world.groupFailure = undefined
  world.unreachable = new Set()
  world.providerMissing = false
  world.leafTests = []
  world.pins = []
  world.unpins = []
  world.onLeafTest = undefined
  world.listeners = []
  world.logs = []
  world.logFails = false
}

/** 内核对一条拨号失败的 TCP 连接打的 warning（真实日志的形状，见 verify:failover 对真实内核的校验）。 */
export const failedDial = (group: string): string =>
  `[TCP] dial ${group} (match DomainSuffix/gemini.google.com) 127.0.0.1:62817(curl) --> gemini.google.com:443 error: i/o timeout`

export function emit(payload: string, count = 1): void {
  for (let index = 0; index < count; index++) {
    for (const listener of world.listeners) {
      listener({ type: 'warning', payload } as ControllerLog)
    }
  }
}

/** 订阅触发的核实是脱离调用方的后台任务：让它跑完。 */
export async function drain(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    await flush()
  }
}

export const tested = (): string[] => world.leafTests.map(({ node }) => node)

/** 启动时写一行「开始监听」，其余日志才是核实的结论。 */
export const verdictLogs = (): string[] =>
  world.logs.filter((line) => !line.includes('watching dial failures'))

export function installMocks(): void {
  mock.module('../utils/log', {
    exports: {
      appendAppLog: async (line: string): Promise<void> => {
        if (world.logFails) {
          throw new Error('disk full')
        }
        world.logs.push(line)
      }
    }
  })
  mock.module('./mihomoApi', {
    exports: {
      mihomoGroupDetail: async (): Promise<typeof world.group> => {
        if (world.groupFailure) {
          throw world.groupFailure
        }
        return world.group
      },
      mihomoProviderLeafDelay: async (
        provider: string,
        node: string,
        url: string,
        timeoutMs: number
      ): Promise<{ delay: number }> => {
        world.leafTests.push({ provider, node, url, timeoutMs })
        await world.onLeafTest?.()
        if (world.providerMissing) {
          throw new Error('Resource not found')
        }
        if (world.unreachable.has(node)) {
          throw new Error('An error occurred in the delay test')
        }
        return { delay: 120 }
      },
      mihomoChangeProxy: async (
        group: string,
        node: string,
        options: unknown
      ): Promise<boolean> => {
        world.pins.push({ group, node, options })
        world.group = { ...world.group, now: node, fixed: node }
        return true
      },
      mihomoUnfixedProxy: async (group: string): Promise<void> => {
        world.unpins.push(group)
        world.group = { ...world.group, fixed: undefined, now: world.group.all[0] }
      },
      subscribeMihomoAlerts: (listener: (log: ControllerLog) => void): (() => void) => {
        world.listeners.push(listener)
        return () => undefined
      }
    }
  })
}

/** 每个用例重新加载被测模块：模块级的观察器与冷却状态不跨用例。 */
export function loadLiveness(): typeof GeminiLiveness {
  delete require.cache[require.resolve('./sparkleGeminiLiveness')]
  return require('./sparkleGeminiLiveness') as typeof GeminiLiveness
}
