// [INPUT] cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] StablePoolGroupSnapshot · StablePoolPinDeps · StablePoolPin · createStablePoolPin
// [POS] Cursor 稳定池 `select` 单控制面在位守卫控制器：
//       1) 对齐当前 `select` 出口（孤儿选路或空选路时立即归位到合法健康席位，用户手选与稳定在位节点原样尊重并上报连续时长）；
//       2) 慢路径探活时仅测当前在位节点，两轮独立复测（间隔 3 秒）全部失败才交由统一证据感知执行器无重载切热备（瞬抖静默吸收、0 IP 横跳、0 误记强换）；
//       读写内核的动作经 deps 注入，行为可脱离 mihomo 直接单测；轮询节拍与碰撞散开接线在 cursorStablePoolPinRuntime。

import { originalNodeNameOf } from './cursorStablePoolCore'

export interface StablePoolGroupSnapshot {
  readonly now: string
  readonly all: readonly string[]
}

export interface StablePoolPinDeps {
  /** 组在内核里的当前 `select` 状态；组不存在或控制器不可达时抛出。 */
  loadGroup: () => Promise<StablePoolGroupSnapshot>
  /** 两轮独立复测（间隔 3 秒）：仅持续断流双挂返回 false，2–3 秒瞬抖返回 true。 */
  probe: (poolNode: string) => Promise<boolean>
  /** 冷启动或孤儿选路修复时写入合法池席位（不关已有连接）。 */
  select: (poolNode: string) => Promise<void>
  /** 确认在位节点双次复测死亡后，经证据感知排序切换至存活替补（找不到存活替补则原地保底）。 */
  failover: (failedNode: string) => Promise<boolean>
  /** 可选：自定义孤儿/冷启动初始席位选择（默认取组内首个池副本）。 */
  pickInitial?: (all: readonly string[]) => string | undefined
  /** 上报当前确认在位出口，供连续运行时长与跨组碰撞裁决记录先来后到。 */
  onActiveNode?: (poolNode: string) => void
  log: (message: string) => Promise<void>
}

export interface StablePoolPollOptions {
  /** 是否对当前在位池节点执行慢路径单点探活（冷启动/重载即时对齐传 false，60s 节拍传 true）。 */
  readonly probeActive?: boolean
}

export interface StablePoolPin {
  /** 执行一次对齐或慢路径探活；内核读写失败时抛出，由调用方决定是否 {@link StablePoolPin.reset}。 */
  pollOnce: (options?: StablePoolPollOptions) => Promise<void>
  /** 同步外部已完成的合法改选（如故障切换或跨组散开），使进行中的过期探活放弃后续写入。 */
  adoptPin: (poolNode: string) => void
  /** 丢弃进行中轮次的过时写入（内核重启、主动重置或控制器不可达时调用）。 */
  reset: () => void
}

const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

export function createStablePoolPin(deps: StablePoolPinDeps): StablePoolPin {
  let generation = 0

  async function pollOnce(options?: StablePoolPollOptions): Promise<void> {
    const startGeneration = generation
    const group = await deps.loadGroup()
    if (group.all.length === 0) {
      return
    }

    if (!group.now || !group.all.includes(group.now)) {
      const target =
        deps.pickInitial?.(group.all) ??
        group.all.find((node) => originalNodeNameOf(node) !== undefined)
      if (!target || startGeneration !== generation) {
        return
      }
      await deps.select(target)
      deps.onActiveNode?.(target)
      await deps.log(`pinned ${displayName(target)}`)
      return
    }

    deps.onActiveNode?.(group.now)
    if (!options?.probeActive || originalNodeNameOf(group.now) === undefined) {
      return
    }

    if (await deps.probe(group.now)) {
      return
    }
    if (startGeneration !== generation) {
      return
    }

    const latest = await deps.loadGroup()
    if (
      startGeneration !== generation ||
      latest.now !== group.now ||
      !latest.all.includes(group.now)
    ) {
      return
    }
    await deps.failover(group.now)
  }

  function adoptPin(poolNode: string): void {
    if (!poolNode) {
      return
    }
    generation += 1
  }

  function reset(): void {
    generation += 1
  }

  return { pollOnce, adoptPin, reset }
}
