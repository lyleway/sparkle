// [INPUT] sparkleGeminiExitRotation（被测，读写内核的动作用替身注入）· dedicatedLivenessCore 的参数 · tcpDialFailureCore::createTcpDialFailureWatch
// [OUTPUT] MEMBERS · createRig
// [POS] gemini专用 降级轮换行为测试的共享夹具：假时钟、假控制器（固定 / 解除固定 / 读组）、可编排的失败、真实的拨号失败观察器与按时点记下的失败。
// 仅供测试使用。

import { GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import {
  DEGRADED_FAILURE_THRESHOLD,
  DEGRADED_SETTLE_MS,
  LIVENESS_COOLDOWN_MS
} from './dedicatedLivenessCore'
import {
  createGeminiExitRotation,
  type GeminiExitRotation,
  type RotationGroup
} from './sparkleGeminiExitRotation'
import { createTcpDialFailureWatch } from './tcpDialFailureCore'

const START = 1_700_000_000_000
export const MEMBERS = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6']

interface ScheduledRelease {
  task: () => void
  delayMs: number
  cancelled: boolean
}

export function createRig(overrides: Partial<RotationGroup> = {}) {
  let nowMs = START
  const state = {
    group: { now: 'n1', all: MEMBERS, ...overrides } as RotationGroup | undefined,
    dead: new Set<string>(),
    pinFailure: undefined as Error | undefined,
    loadFailure: undefined as Error | undefined,
    unpinFailure: undefined as Error | undefined
  }
  const pins: string[] = []
  const unpins: string[] = []
  const logs: string[] = []
  const tested: string[] = []
  const scheduled: ScheduledRelease[] = []
  const failures = createTcpDialFailureWatch(GEMINI_DEDICATED_GROUP_NAME, LIVENESS_COOLDOWN_MS)
  const hooks = { onTest: undefined as undefined | (() => Promise<void>) }

  const rotation: GeminiExitRotation = createGeminiExitRotation({
    loadGroup: async () => {
      if (state.loadFailure) {
        throw state.loadFailure
      }
      return state.group && { ...state.group }
    },
    pinNode: async (node) => {
      if (state.pinFailure) {
        throw state.pinFailure
      }
      pins.push(node)
      if (state.group) {
        state.group = { ...state.group, now: node, fixed: node }
      }
    },
    unpinNode: async () => {
      if (state.unpinFailure) {
        throw state.unpinFailure
      }
      unpins.push(state.group?.fixed ?? '')
      if (state.group) {
        state.group = { ...state.group, fixed: undefined, now: state.group.all[0] }
      }
    },
    failures,
    now: () => nowMs,
    schedule: (task, delayMs) => {
      const entry: ScheduledRelease = { task, delayMs, cancelled: false }
      scheduled.push(entry)
      return () => {
        entry.cancelled = true
      }
    },
    log: async (line) => {
      logs.push(line)
    }
  })

  const isAlive = async (node: string): Promise<boolean> => {
    tested.push(node)
    await hooks.onTest?.()
    return !state.dead.has(node)
  }

  return {
    state,
    pins,
    unpins,
    logs,
    tested,
    scheduled,
    hooks,
    rotate: () => rotation.rotate(isAlive),
    advance: (ms: number): void => {
      nowMs += ms
    },
    /** 在当前时刻记下 `count` 条本组拨号失败。 */
    fail: (count = DEGRADED_FAILURE_THRESHOLD): void => {
      for (let index = 0; index < count; index++) {
        failures.observe(
          {
            payload: `[TCP] dial ${GEMINI_DEDICATED_GROUP_NAME} (match DomainSuffix/gemini.google.com) 127.0.0.1:1(curl) --> gemini.google.com:443 error: i/o timeout`
          },
          nowMs
        )
      }
    },
    /** 第一次观察到当前出口，并等它站稳：之后记下的失败才算它的。 */
    async observeExit(): Promise<void> {
      await rotation.rotate(async () => true)
      tested.length = 0
      nowMs += DEGRADED_SETTLE_MS
    }
  }
}
