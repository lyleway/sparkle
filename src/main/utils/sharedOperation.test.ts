import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createSharedOperations, type SharedOperations } from './sharedOperation'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface Started {
  signal: AbortSignal
  result: Deferred<string>
}

describe('createSharedOperations', () => {
  let operations: SharedOperations
  let started: Started[]
  let unhandled: unknown[]
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }

  const start = (signal: AbortSignal): Promise<string> => {
    const result = deferred<string>()
    started.push({ signal, result })
    signal.addEventListener('abort', () => result.reject(new Error('operation aborted')), {
      once: true
    })
    return result.promise
  }

  beforeEach(() => {
    operations = createSharedOperations()
    started = []
    unhandled = []
    process.on('unhandledRejection', onUnhandled)
  })

  afterEach(async () => {
    await settle()
    process.off('unhandledRejection', onUnhandled)
    assert.deepEqual(unhandled, [])
  })

  it('runs one operation for concurrent callers with the same key and shares its result', async () => {
    const first = operations.run('grant', start)
    const second = operations.run('grant', start)

    assert.equal(started.length, 1)
    started[0].result.resolve('done')

    assert.deepEqual(await Promise.all([first, second]), ['done', 'done'])
  })

  it('keeps different keys independent', async () => {
    const grant = operations.run('grant', start)
    const revoke = operations.run('revoke', start)

    assert.equal(started.length, 2)
    started[0].result.resolve('a')
    started[1].result.resolve('b')

    assert.deepEqual(await Promise.all([grant, revoke]), ['a', 'b'])
  })

  it('starts a new operation once the previous one has settled', async () => {
    const first = operations.run('grant', start)
    started[0].result.resolve('one')
    await first

    const second = operations.run('grant', start)
    assert.equal(started.length, 2)
    started[1].result.resolve('two')

    assert.equal(await second, 'two')
  })

  it('shares a rejection and frees the key afterwards', async () => {
    const first = operations.run('grant', start)
    const second = operations.run('grant', start)
    started[0].result.reject(new Error('denied'))

    await assert.rejects(first, /denied/)
    await assert.rejects(second, /denied/)

    const retry = operations.run('grant', start)
    assert.equal(started.length, 2)
    started[1].result.resolve('ok')
    assert.equal(await retry, 'ok')
  })

  it('turns a synchronous throw in start into a rejection and frees the key', async () => {
    const failing = operations.run('grant', () => {
      throw new Error('spawn failed')
    })

    await assert.rejects(failing, /spawn failed/)

    const retry = operations.run('grant', start)
    started[0].result.resolve('ok')
    assert.equal(await retry, 'ok')
  })

  it('rejects an already aborted waiter without starting anything', async () => {
    const waiter = new AbortController()
    waiter.abort(new Error('gave up'))

    await assert.rejects(operations.run('grant', start, waiter.signal), /gave up/)

    assert.equal(started.length, 0)
  })

  it('detaches only the aborting waiter while another one is still waiting', async () => {
    const impatient = new AbortController()
    const first = operations.run('grant', start, impatient.signal)
    const second = operations.run('grant', start)

    impatient.abort(new Error('gave up'))
    await assert.rejects(first, /gave up/)

    assert.equal(started[0].signal.aborted, false)
    started[0].result.resolve('done')
    assert.equal(await second, 'done')
  })

  it('cancels the operation when the last waiter leaves and frees the key at once', async () => {
    // 收到取消后要过一会儿才结算的操作（子进程被终止到真正退出之间）
    const startThatUnwindsSlowly = (signal: AbortSignal): Promise<string> => {
      const result = deferred<string>()
      started.push({ signal, result })
      return result.promise
    }
    const firstWaiter = new AbortController()
    const secondWaiter = new AbortController()
    const first = operations.run('grant', startThatUnwindsSlowly, firstWaiter.signal)
    const second = operations.run('grant', startThatUnwindsSlowly, secondWaiter.signal)

    firstWaiter.abort(new Error('first left'))
    secondWaiter.abort(new Error('second left'))
    await assert.rejects(first, /first left/)
    await assert.rejects(second, /second left/)

    assert.equal(started[0].signal.aborted, true)
    // 旧操作还没收尾时，同键的新请求必须得到一个全新的操作，而不是加入正在被取消的旧操作
    const fresh = operations.run('grant', start)
    assert.equal(started.length, 2)
    assert.equal(started[1].signal.aborted, false)
    started[1].result.resolve('fresh')
    assert.equal(await fresh, 'fresh')
    started[0].result.resolve('late result nobody waits for')
  })

  it('ignores a waiter abort that arrives after the operation settled', async () => {
    const waiter = new AbortController()
    const run = operations.run('grant', start, waiter.signal)
    started[0].result.resolve('done')
    assert.equal(await run, 'done')

    waiter.abort(new Error('too late'))

    assert.equal(started[0].signal.aborted, false)
  })
})
