// [INPUT] 无本地依赖
// [OUTPUT] NODE_HEALTHY_CACHE_MS · rememberHealthyThroughputNode · isRecentlyHealthyThroughputNode · forgetHealthyThroughputNode · clearHealthyThroughputMemory
// [POS] 跨分组共享的近期下载吞吐健康缓存（进程内存，TTL 30 分钟）：
//       自动选择、Cursor 稳定池与活跃组按需带宽守护共享已验证的高速节点结论，
//       多个分组同时落到同一节点时直接 O(1) 复用，避免重复下载 128 KiB 样本浪费带宽与探测通道锁。

/** 近期通过高吞吐验证的节点在这段时间内免重复测速。 */
export const NODE_HEALTHY_CACHE_MS = 30 * 60 * 1000

const healthyAtMs = new Map<string, number>()

export function rememberHealthyThroughputNode(node: string, nowMs: number = Date.now()): void {
  if (!node) {
    return
  }
  healthyAtMs.set(node, nowMs)
}

/** 节点在 TTL 内刚通过带宽验证；时钟回拨导致记录超前当前时刻超过 TTL 时作废。 */
export function isRecentlyHealthyThroughputNode(node: string, nowMs: number = Date.now()): boolean {
  const verifiedAt = healthyAtMs.get(node)
  if (verifiedAt === undefined) {
    return false
  }
  if (Math.abs(nowMs - verifiedAt) >= NODE_HEALTHY_CACHE_MS) {
    healthyAtMs.delete(node)
    return false
  }
  return true
}

export function forgetHealthyThroughputNode(node: string): void {
  healthyAtMs.delete(node)
}

export function clearHealthyThroughputMemory(): void {
  healthyAtMs.clear()
}
