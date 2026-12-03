// [INPUT] 无
// [OUTPUT] createSharedOperations · SharedOperations
// [POS] 按键共享的异步操作：同一个键同时只跑一个操作，后来的调用者共享它的结果；调用者各自用 signal 退出等待，
//       最后一个等待者退出时才取消操作本身。用于「弹系统授权框」这类用户可见、不能叠加的操作。不含任何 IO。

export interface SharedOperations {
  /**
   * 运行（或加入）键对应的操作。
   * `waiter` 只决定这个调用者愿意等多久：它中止时本调用以 `waiter.reason` 拒绝；
   * 若它是最后一个等待者，操作的 signal 随之中止，键立刻可被新的操作使用。
   */
  run<T>(key: string, start: (signal: AbortSignal) => Promise<T>, waiter?: AbortSignal): Promise<T>
}

interface RunningOperation {
  promise: Promise<unknown>
  controller: AbortController
  waiters: number
}

export function createSharedOperations(): SharedOperations {
  const running = new Map<string, RunningOperation>()

  const release = (key: string, operation: RunningOperation): void => {
    if (running.get(key) === operation) {
      running.delete(key)
    }
  }

  const join = (
    key: string,
    start: (signal: AbortSignal) => Promise<unknown>
  ): RunningOperation => {
    const existing = running.get(key)
    if (existing) {
      existing.waiters++
      return existing
    }
    const controller = new AbortController()
    const operation: RunningOperation = {
      // start 同步抛错也要变成拒绝，而不是让 run 抛出
      promise: new Promise((resolve) => {
        resolve(start(controller.signal))
      }),
      controller,
      waiters: 1
    }
    running.set(key, operation)
    const forget = (): void => release(key, operation)
    operation.promise.then(forget, forget)
    return operation
  }

  return {
    run<T>(
      key: string,
      start: (signal: AbortSignal) => Promise<T>,
      waiter?: AbortSignal
    ): Promise<T> {
      if (waiter?.aborted) {
        return Promise.reject(waiter.reason as unknown)
      }
      const operation = join(key, start)

      return new Promise<T>((resolve, reject) => {
        let settled = false
        const onWaiterAbort = (): void => {
          if (settled) {
            return
          }
          settled = true
          if (--operation.waiters === 0) {
            release(key, operation)
            operation.controller.abort()
          }
          reject(waiter?.reason as unknown)
        }
        const settle = (finish: () => void): void => {
          if (settled) {
            return
          }
          settled = true
          waiter?.removeEventListener('abort', onWaiterAbort)
          finish()
        }

        waiter?.addEventListener('abort', onWaiterAbort, { once: true })
        operation.promise.then(
          (value) => settle(() => resolve(value as T)),
          (error: unknown) => settle(() => reject(error))
        )
      })
    }
  }
}
