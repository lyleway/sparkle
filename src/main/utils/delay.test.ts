import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { delay } from './delay'

afterEach(() => {
  mock.timers.reset()
})

describe('delay', () => {
  it('在给定时间到达之前不会完成，到达后完成', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    let finished = false
    const waiting = delay(100).then(() => {
      finished = true
    })

    mock.timers.tick(99)
    await settle()
    assert.equal(finished, false)

    mock.timers.tick(1)
    await waiting
    assert.equal(finished, true)
  })

  it('各次等待互相独立', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const order: number[] = []
    const slow = delay(200).then(() => order.push(200))
    const fast = delay(50).then(() => order.push(50))

    mock.timers.tick(200)
    await Promise.all([slow, fast])

    assert.deepEqual(order, [50, 200])
  })
})
