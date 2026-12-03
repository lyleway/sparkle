// [INPUT] sparkleAgyProbeWorld::world/POOL/OK/HANG/LOCATION/productionEvidence/CliOutcome (POS: sparkleAgyProbe 行为测试的共享状态与夹具数据) · sparkleAgyEvidence::AgyProductionEvidence (POS: agy 出口生产证据采集) · sparkleAgyEvidenceCore::AGY_EVIDENCE_WINDOW_MS (POS: agy 出口生产证据)
// [OUTPUT] Fault · ESCAPE · FAULTABLE · FaultTimeline · createFaultTimeline · watchSelection
// [POS] 随机故障序列的时间线夹具：每个节点何时处于什么故障（正常 / 卡死 / 失联 / 被拒）、agy 组的选择何时落在谁身上、零星抖动落在哪些时刻，
// 并据此给出「读证据的那一刻」日志里有什么，以及此刻假 agy CLI 与单点拨测该怎么回应。用户会话被当作一直在干活：
// pin 在卡死 / 失联时每个节拍都写下一条传输失败（实测卡死时的失败节奏），被拒时写下地区拒绝。仅供测试使用。

import type { AgyProductionEvidence } from './sparkleAgyEvidence'
import { AGY_EVIDENCE_WINDOW_MS } from './sparkleAgyEvidenceCore'
import {
  HANG,
  LOCATION,
  OK,
  POOL,
  productionEvidence,
  world,
  type CliOutcome
} from './sparkleAgyProbeWorld'

export type Fault = 'healthy' | 'stalling' | 'dead' | 'rejected'

/** 从不出问题的出口：只要它在，守卫总有地方可去。 */
export const ESCAPE = POOL[POOL.length - 1]
/** 会出问题的节点：池里除了从不出问题的出口之外的全部。 */
export const FAULTABLE = POOL.filter((node) => node !== ESCAPE)

const FAILURE_CADENCE_MS = 10_000
const REJECTION_CADENCE_MS = 20_000
const SESSION_LAG_MS = 5_000

/** 每种故障下，真实 agy 请求的结局。 */
const REAL_REQUEST: Record<Fault, CliOutcome> = {
  healthy: OK,
  stalling: HANG,
  dead: HANG,
  rejected: LOCATION
}

interface Change<T> {
  fromMs: number
  value: T
}

/** 取 `atMs` 时刻生效的那一条变更；一条都还没生效返回 undefined。 */
function valueAt<T>(changes: readonly Change<T>[] | undefined, atMs: number): T | undefined {
  let found: T | undefined
  for (const change of changes ?? []) {
    if (change.fromMs <= atMs) {
      found = change.value
    }
  }
  return found
}

export interface FaultTimeline {
  faultAt: (node: string, atMs: number) => Fault
  setFault: (node: string, fault: Fault, atMs: number) => void
  /** 卡死或失联：真实请求在它身上持续失败。 */
  isFailing: (node: string, atMs: number) => boolean
  pinAt: (atMs: number) => string | undefined
  recordPin: (node: string, atMs: number) => void
  /** 一次孤立的传输失败：健康出口上同样会出现。 */
  addBlip: (atMs: number) => void
  /** 读证据的那一刻，日志里有什么：只有那一刻之前的记录。 */
  evidenceAt: (nowMs: number) => AgyProductionEvidence
  /** 让假 agy CLI 与单点拨测按 `nowMs` 时刻的故障回应。 */
  applyToWorld: (nowMs: number) => void
}

export function createFaultTimeline(): FaultTimeline {
  const faults = new Map<string, Array<Change<Fault>>>()
  const pins: Array<Change<string>> = []
  const blips: number[] = []
  const faultAt = (node: string, atMs: number): Fault =>
    valueAt(faults.get(node), atMs) ?? 'healthy'
  const pinAt = (atMs: number): string | undefined => valueAt(pins, atMs)
  const isFailing = (node: string, atMs: number): boolean =>
    faultAt(node, atMs) === 'stalling' || faultAt(node, atMs) === 'dead'

  return {
    faultAt,
    setFault: (node, fault, atMs) => {
      faults.set(node, [...(faults.get(node) ?? []), { fromMs: atMs, value: fault }])
    },
    isFailing,
    pinAt,
    recordPin: (node, atMs) => {
      pins.push({ fromMs: atMs, value: node })
    },
    addBlip: (atMs) => {
      blips.push(atMs)
    },
    evidenceAt: (nowMs) => {
      const stalls = blips.filter((at) => at <= nowMs)
      const rejections: number[] = []
      const first =
        Math.ceil((nowMs - AGY_EVIDENCE_WINDOW_MS) / FAILURE_CADENCE_MS) * FAILURE_CADENCE_MS
      for (let at = first; at <= nowMs; at += FAILURE_CADENCE_MS) {
        const pin = pinAt(at)
        if (pin === undefined) {
          continue
        }
        if (isFailing(pin, at)) {
          stalls.push(at)
        } else if (faultAt(pin, at) === 'rejected' && at % REJECTION_CADENCE_MS === 0) {
          rejections.push(at)
        }
      }
      return productionEvidence({ stalls, rejections, lastActivityMs: nowMs - SESSION_LAG_MS })
    },
    applyToWorld: (nowMs) => {
      world.outcomeByNode = Object.fromEntries(
        POOL.map((node) => [node, REAL_REQUEST[faultAt(node, nowMs)]])
      )
      world.unreachable = new Set(POOL.filter((node) => faultAt(node, nowMs) === 'dead'))
    }
  }
}

/**
 * 监听 agy 组的选择落在谁身上（精确到切换的那一刻：证据按「当时的 pin」生成，不能按拍的粒度估）。
 * 返回的函数把 `world.selection` 还原成普通属性，用例结束时必须调用。
 */
export function watchSelection(onChange: (node: string, atMs: number) => void): () => void {
  let selection = world.selection
  Object.defineProperty(world, 'selection', {
    get: () => selection,
    set: (node: string | undefined) => {
      selection = node
      if (node !== undefined) {
        onChange(node, Date.now())
      }
    },
    enumerable: true,
    configurable: true
  })
  return () => {
    Object.defineProperty(world, 'selection', {
      value: selection,
      writable: true,
      enumerable: true,
      configurable: true
    })
  }
}
