// [INPUT] utils/errorMessage::describeError · 调用方注入的读固定 / 解除固定 / 延时 / 串行队列 / 日志
// [OUTPUT] createOwnedPins · OwnedPins · OwnedPinsDeps
// [POS] Sparkle 自己固定在内核分组上的节点的归属与到期释放（无内核依赖，读写内核的动作经 deps 注入，可脱离内核单测）：
// 记住「哪个固定是自己做的」，才分得清用户的固定（不动）与自己的固定（可以再次改选、到期交还）；
// 保留期满把组交还给内核，固定已被用户或其它流程改动时不覆盖。
// 内核重启后固定会从缓存恢复，这份归属只在本进程内记：恢复的固定由 autoSwitchPinRelease 在启动时统一释放。

import { describeError } from '../utils/errorMessage'

export interface OwnedPinsDeps {
  /** 组当前的固定节点；没有固定返回 undefined，读不到就抛出。 */
  loadFixed: (group: string) => Promise<string | undefined>
  unpin: (group: string) => Promise<void>
  /** 延时执行并返回取消函数。 */
  schedule: (task: () => void, delayMs: number) => () => void
  /** 释放与改选共用一条串行队列：同一时刻只有一个任务在读写分组。 */
  enqueue: (task: () => Promise<void>) => Promise<void>
  /** 尽力而为的日志：调用方保证它不会 reject。 */
  log: (line: string) => Promise<void>
  /** 日志前缀（含方括号），区分是哪条链路在释放。 */
  logTag: string
  /** 固定的保留时长，期满自动释放。 */
  holdMs: number
}

export interface OwnedPins {
  /** 记下「这个固定是自己做的」并开始计时；同一组再次固定会取消上一次的释放。 */
  hold: (group: string, node: string) => void
  /** 自己固定在该组的节点；没有（或已交还）返回 undefined。 */
  ownerOf: (group: string) => string | undefined
}

interface OwnPin {
  node: string
  cancelRelease: () => void
}

export function createOwnedPins(deps: OwnedPinsDeps): OwnedPins {
  const pins = new Map<string, OwnPin>()

  function hold(group: string, node: string): void {
    pins.get(group)?.cancelRelease()
    const cancelRelease = deps.schedule(() => {
      void deps.enqueue(() => release(group, node))
    }, deps.holdMs)
    pins.set(group, { node, cancelRelease })
  }

  /**
   * 保留期满后把组交还给内核；固定已被用户或其它流程改动时不覆盖。
   * 读写内核失败时固定仍在，归属必须保留（否则下一次故障会把它当成用户固定而永久跳过），并顺延一个保留期后重试。
   */
  async function release(group: string, node: string): Promise<void> {
    if (pins.get(group)?.node !== node) {
      return
    }
    try {
      if ((await deps.loadFixed(group)) === node) {
        await deps.unpin(group)
        await deps.log(`${deps.logTag}: released group=${group} node=${node}\n`)
      }
      pins.delete(group)
    } catch (error) {
      hold(group, node)
      await deps.log(`${deps.logTag}: release failed group=${group} err=${describeError(error)}\n`)
    }
  }

  return { hold, ownerOf: (group) => pins.get(group)?.node }
}
