// [INPUT] （无：纯状态，不依赖其他仓库模块）
// [OUTPUT] takeCoreRetry · resetCoreRetryBudget
// [POS] 直启内核意外退出后的自动重启预算：每次重启消耗一次，内核数据流成功建立后复位；耗尽后不再重启，改为停止内核。

const maxCoreRetries = 10
let remainingRetries = maxCoreRetries

/** 消耗一次重启机会；预算已耗尽时返回 false。 */
export function takeCoreRetry(): boolean {
  if (remainingRetries === 0) return false
  remainingRetries--
  return true
}

export function resetCoreRetryBudget(): void {
  remainingRetries = maxCoreRetries
}
