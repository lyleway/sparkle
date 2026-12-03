import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { UserCancelledError, isUserCancelledError } from './userCancelledError'

describe('isUserCancelledError', () => {
  it('recognises every platform wording of a cancelled authorization prompt', () => {
    for (const message of [
      '用户已取消',
      'macOS 提权执行失败：Command failed: osascript\nexecution error: User canceled. (-128)',
      'execution error: something (-128)',
      'Error: user cancelled the request',
      'Linux 提权执行失败：Error executing command as another user: Request dismissed'
    ]) {
      assert.equal(isUserCancelledError(new Error(message)), true, message)
    }
  })

  it('recognises its own error type and plain string failures', () => {
    assert.equal(isUserCancelledError(new UserCancelledError()), true)
    assert.equal(isUserCancelledError('User canceled'), true)
  })

  it('does not mistake real failures for a cancel', () => {
    for (const failure of [
      new Error('macOS 提权执行失败：等待授权超过 120 秒，已取消'),
      new Error('exit code 5'),
      new Error('The operation was aborted'),
      null,
      undefined,
      42
    ]) {
      assert.equal(isUserCancelledError(failure), false, String(failure))
    }
  })

  it('gives the cancel error a stable name and message', () => {
    const error = new UserCancelledError()

    assert.equal(error.name, 'UserCancelledError')
    assert.equal(error.message, '用户取消操作')
  })
})
