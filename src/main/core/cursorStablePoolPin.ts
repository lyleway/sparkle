// [INPUT] autoSelectStickyPinCore::decideStickyPin/recordRestoredStickyPin/INITIAL_STICKY_PIN_MEMORY/StickyPinGroupSnapshot/StickyPinMemory (POS: fallback 组的粘性决策纯函数) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] StablePoolPinDeps · StablePoolPin · createStablePoolPin
// [POS] Cursor 稳定池出口的粘性固定控制器：池（fallback）选出的存活成员连续稳定后钉住，之后只有它真挂掉才换，原节点恢复也不回切。
// 钉住只让内核在该成员存活时一直用它：不改成员与顺序、不重载配置、不关任何连接（改钉不切断已有的流）；
// 成员死了内核自己清掉固定并改走下一个存活成员，这里再单点复测过滤误报、把固定交给新出口。
// 读写内核的动作经 deps 注入，行为可以脱离 mihomo 直接测试；轮询节拍与接线在 cursorStablePoolPinRuntime。

import {
  decideStickyPin,
  INITIAL_STICKY_PIN_MEMORY,
  recordRestoredStickyPin,
  type StickyPinGroupSnapshot,
  type StickyPinMemory
} from './autoSelectStickyPinCore'
import { originalNodeNameOf } from './cursorStablePoolCore'

export interface StablePoolPinDeps {
  /** 池组在内核里的状态（成员是池内副本名）；组不存在或控制器不可达时抛出。 */
  loadGroup: () => Promise<StickyPinGroupSnapshot>
  /** 内核对该成员最近一次体检的判活；读不到时抛出。 */
  isAlive: (poolNode: string) => Promise<boolean>
  /** 单点独立复测：全组并发体检会让健康成员偶发超时而丢掉固定，复测通过才把固定还给它。 */
  probe: (poolNode: string) => Promise<boolean>
  pin: (poolNode: string) => Promise<void>
  unpin: () => Promise<void>
  /** 可选：通知数据面自愈守卫把刚被放弃的旧出口在内存中短暂隔离，防止立刻乒乓切回。 */
  quarantine?: (poolNode: string) => void
  /** 可选：仅在出口进入已确认态（已固定、单点复测救回或新节点钉住，或冷启动尚未建立固定）时上报当前活跃出口，避免单次体检误报过渡态清零连续存活计时。 */
  onActiveNode?: (poolNode: string) => void
  now: () => number
  log: (message: string) => Promise<void>
}

export interface StablePoolPin {
  /** 轮询一次；内核读写失败时抛出，由调用方决定是否 {@link StablePoolPin.reset}。 */
  pollOnce: () => Promise<void>
  /**
   * 同步外部已完成的合法改钉（如三组跨组防撞散开），立即对齐内部 `pinned` 与 `lastPinned`，
   * 避免新目标在下一轮 3 秒轮询前丢钉时误把旧冲突节点当成刚丢的固定救回。
   */
  adoptPin: (poolNode: string) => void
  /**
   * 丢掉记忆，下一轮从头观察：固定被用户或其它流程主动解除（免得被当成探测失败而把旧节点恢复回去）、
   * 控制器不可达或内核重启之后都要调用。正在进行的一轮会放弃它的后续写入。
   */
  reset: () => void
}

const displayName = (poolNode: string): string => originalNodeNameOf(poolNode) ?? poolNode

export function createStablePoolPin(deps: StablePoolPinDeps): StablePoolPin {
  let memory: StickyPinMemory = INITIAL_STICKY_PIN_MEMORY
  let lastPinned = ''
  /** 每次丢记忆加一：等待探测期间发生过重置的那一轮，其结论已经过时，不得再动内核。 */
  let generation = 0

  async function restoreLostPin(node: string, startGeneration: number): Promise<void> {
    if (!(await deps.probe(node))) {
      if (startGeneration !== generation) {
        return
      }
      deps.quarantine?.(node)
      await deps.log(
        `pin lost on ${displayName(node)}, confirmed dead; following the pool's fallback`
      )
      return
    }
    const latest = await deps.loadGroup()
    if (startGeneration !== generation || latest.fixed || !latest.all.includes(node)) {
      return
    }
    await deps.pin(node)
    memory = recordRestoredStickyPin(node, deps.now())
    lastPinned = node
    deps.onActiveNode?.(node)
    await deps.log(`restored pin on ${displayName(node)} after a single probe blip`)
  }

  async function pinStableMember(node: string, startGeneration: number): Promise<void> {
    // 全员判死时 fallback 的 now 是首个成员，钉上去等于把死节点钉成出口
    if (!(await deps.isAlive(node))) {
      return
    }
    const latest = await deps.loadGroup()
    if (
      startGeneration !== generation ||
      latest.fixed ||
      latest.now !== node ||
      !latest.all.includes(node)
    ) {
      return
    }
    await deps.pin(node)
    memory = { ...memory, pinned: node }
    const leftNode = lastPinned && lastPinned !== node ? lastPinned : ''
    if (leftNode) {
      deps.quarantine?.(leftNode)
    }
    const left = leftNode ? ` (left ${displayName(leftNode)})` : ''
    lastPinned = node
    deps.onActiveNode?.(node)
    await deps.log(`pinned ${displayName(node)}${left}`)
  }

  async function pollOnce(): Promise<void> {
    const startGeneration = generation
    const group = await deps.loadGroup()
    const decision = decideStickyPin(group, memory, deps.now())
    memory = decision.memory
    if (memory.pinned) {
      lastPinned = memory.pinned
    }

    const { action } = decision
    if (action.kind === 'unfix') {
      await deps.unpin()
      await deps.log(`released orphan pin ${displayName(action.orphan)}`)
    } else if (action.kind === 'verify-lost-pin') {
      await restoreLostPin(action.node, startGeneration)
    } else if (action.kind === 'pin') {
      await pinStableMember(action.node, startGeneration)
    } else if (group.fixed && group.all.includes(group.fixed)) {
      deps.onActiveNode?.(group.fixed)
    } else if (group.now && !lastPinned) {
      deps.onActiveNode?.(group.now)
    }
  }

  function adoptPin(poolNode: string): void {
    if (!poolNode) {
      return
    }
    generation += 1
    memory = {
      pinned: poolNode,
      lastRestoredNode: '',
      lastRestoredAtMs: 0,
      candidate: '',
      stablePolls: 0
    }
    lastPinned = poolNode
  }

  function reset(): void {
    generation += 1
    memory = INITIAL_STICKY_PIN_MEMORY
    lastPinned = ''
  }

  return { pollOnce, adoptPin, reset }
}
