// [INPUT] @renderer/utils/proxy-delay-sample-age::PROXY_DELAY_AGE_TICK_MS (POS: 延迟样本年龄刷新周期常量)
// [OUTPUT] useSampleAgeNow: 全应用共享的单例样本年龄时钟 hook
// [POS] 渲染进程全局单例时钟：让代理页数十上百张卡片共用同一个 30 秒定时器，首个订阅者挂载时启动、最后一个卸载时停止，消除每张卡片各自开 setInterval 的开销。

import { useSyncExternalStore } from 'react'
import { PROXY_DELAY_AGE_TICK_MS } from '@renderer/utils/proxy-delay-sample-age'

type Listener = () => void

const listeners = new Set<Listener>()
let currentNowMs = Date.now()
let timer: ReturnType<typeof setInterval> | null = null

function subscribeActive(listener: Listener): () => void {
  listeners.add(listener)
  if (timer === null) {
    currentNowMs = Date.now()
    timer = setInterval(() => {
      currentNowMs = Date.now()
      for (const notify of listeners) {
        notify()
      }
    }, PROXY_DELAY_AGE_TICK_MS)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
}

const subscribeDisabled = (): (() => void) => () => {}

function getSnapshot(): number {
  return currentNowMs
}

/** 仅在 `enabled` 为真时订阅全局单例时钟，避免无样本卡片触发不必要的重渲染。 */
export function useSampleAgeNow(enabled: boolean): number {
  return useSyncExternalStore(
    enabled ? subscribeActive : subscribeDisabled,
    getSnapshot,
    getSnapshot
  )
}
