import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { resetCoreRetryBudget, takeCoreRetry } from './coreRetryBudget'

describe('core retry budget', () => {
  beforeEach(() => {
    resetCoreRetryBudget()
  })

  it('grants exactly ten restarts and then refuses', () => {
    for (let attempt = 1; attempt <= 10; attempt++) {
      assert.equal(takeCoreRetry(), true, `attempt ${attempt}`)
    }
    assert.equal(takeCoreRetry(), false)
    assert.equal(takeCoreRetry(), false)
  })

  it('is restored in full by a reset, including after exhaustion', () => {
    while (takeCoreRetry()) {
      // 耗尽预算
    }
    resetCoreRetryBudget()

    for (let attempt = 1; attempt <= 10; attempt++) {
      assert.equal(takeCoreRetry(), true, `attempt ${attempt}`)
    }
    assert.equal(takeCoreRetry(), false)
  })

  it('does not let a reset of an unused budget grant more than ten', () => {
    resetCoreRetryBudget()
    resetCoreRetryBudget()

    let granted = 0
    while (takeCoreRetry()) granted++
    assert.equal(granted, 10)
  })
})
