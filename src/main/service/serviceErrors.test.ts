import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ServiceAPIError,
  createServiceAPIError,
  hasServiceRefusalStatus,
  isServiceConnectionError,
  isServiceUnavailableSignal
} from './serviceErrors'

/** axios 失败响应的形状：Error 上挂着 response。 */
function responseError(status: number, data?: unknown): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data }
  })
}

const refusalStatuses = [401, 403, 409, 503]
const ordinaryStatuses = [200, 400, 404, 500, 502, 504]

describe('isServiceConnectionError', () => {
  for (const message of [
    'connect ECONNREFUSED /tmp/sparkle-service.sock',
    'read ECONNRESET',
    'write EPIPE',
    'connect ENOENT /tmp/sparkle-service.sock',
    'timeout ETIMEDOUT',
    'socket hang up',
    'No such file or directory'
  ]) {
    it(`recognises "${message}"`, () => {
      assert.equal(isServiceConnectionError(new Error(message)), true)
    })
  }

  it('matches regardless of letter case and also for plain strings', () => {
    assert.equal(isServiceConnectionError('CONNECT econnrefused'), true)
  })

  it('does not take an ordinary failure for a connection problem', () => {
    assert.equal(isServiceConnectionError(new Error('Request failed with status code 500')), false)
    assert.equal(isServiceConnectionError(undefined), false)
    assert.equal(isServiceConnectionError(null), false)
  })
})

describe('hasServiceRefusalStatus', () => {
  for (const status of refusalStatuses) {
    it(`is true for ${status}, on a wrapped error and on a raw axios error alike`, () => {
      assert.equal(hasServiceRefusalStatus(new ServiceAPIError('x', { status })), true)
      assert.equal(hasServiceRefusalStatus(responseError(status)), true)
    })
  }

  for (const status of ordinaryStatuses) {
    it(`is false for ${status}`, () => {
      assert.equal(hasServiceRefusalStatus(new ServiceAPIError('x', { status })), false)
      assert.equal(hasServiceRefusalStatus(responseError(status)), false)
    })
  }

  it('is false when the error carries no usable status', () => {
    assert.equal(hasServiceRefusalStatus(new ServiceAPIError('x')), false)
    assert.equal(hasServiceRefusalStatus(new Error('x')), false)
    assert.equal(hasServiceRefusalStatus('503'), false)
    assert.equal(hasServiceRefusalStatus(undefined), false)
    assert.equal(hasServiceRefusalStatus(null), false)
    assert.equal(hasServiceRefusalStatus({ response: { status: '503' } }), false)
  })
})

describe('isServiceUnavailableSignal', () => {
  it('is raised by a connection failure', () => {
    assert.equal(isServiceUnavailableSignal(new Error('connect ECONNREFUSED')), true)
  })

  for (const status of refusalStatuses) {
    it(`is raised by a ${status} response`, () => {
      assert.equal(isServiceUnavailableSignal(new ServiceAPIError('x', { status })), true)
    })
  }

  it('is not raised by an ordinary failure', () => {
    assert.equal(isServiceUnavailableSignal(new ServiceAPIError('x', { status: 500 })), false)
    assert.equal(isServiceUnavailableSignal(new Error('invalid profile')), false)
  })
})

describe('createServiceAPIError', () => {
  it('keeps the status and body of a response error, and prefers the server message', () => {
    const wrapped = createServiceAPIError(
      responseError(503, { message: 'core is restarting', error: 'ignored' })
    )

    assert.ok(wrapped instanceof ServiceAPIError)
    assert.equal(wrapped.message, 'core is restarting')
    assert.equal(wrapped.status, 503)
    assert.deepEqual(wrapped.responseData, { message: 'core is restarting', error: 'ignored' })
  })

  it('falls back to the body error field, then to the request error message', () => {
    const byErrorField = createServiceAPIError(responseError(409, { error: 'busy' }))
    const byRequestMessage = createServiceAPIError(responseError(409, { other: true }))

    assert.equal((byErrorField as ServiceAPIError).message, 'busy')
    assert.equal(
      (byRequestMessage as ServiceAPIError).message,
      'Request failed with status code 409'
    )
  })

  it('loses the status of a response without a body, so callers must also classify the raw error', () => {
    const raw = responseError(503)

    const wrapped = createServiceAPIError(raw)

    assert.ok(wrapped instanceof ServiceAPIError)
    assert.equal(wrapped.status, undefined)
    assert.equal(isServiceUnavailableSignal(wrapped), false)
    assert.equal(isServiceUnavailableSignal(raw), true)
  })

  it('wraps a plain Error and passes anything else through untouched', () => {
    const wrapped = createServiceAPIError(new Error('connect ECONNREFUSED'))
    const other = { not: 'an error' }

    assert.ok(wrapped instanceof ServiceAPIError)
    assert.equal(wrapped.message, 'connect ECONNREFUSED')
    assert.equal(createServiceAPIError(other), other)
  })
})
