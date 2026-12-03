// [INPUT] （无：纯函数，不依赖其他仓库模块）
// [OUTPUT] delay
// [POS] 有界等待：setTimeout 的 Promise 包装，不可取消。

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
