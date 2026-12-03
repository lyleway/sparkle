import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  describeServiceFallbackTrigger,
  formatServiceFallbackDecisionLog
} from './serviceFallbackDecisionLogCore'

describe('describeServiceFallbackTrigger', () => {
  it('uses the message of an error, without the class-name prefix', () => {
    assert.equal(
      describeServiceFallbackTrigger(new Error('connect ECONNREFUSED /tmp/sparkle-service.sock')),
      'connect ECONNREFUSED /tmp/sparkle-service.sock'
    )
    assert.equal(describeServiceFallbackTrigger(new TypeError('boom')), 'boom')
  })

  it('stringifies anything that is not an error', () => {
    assert.equal(describeServiceFallbackTrigger('socket hang up'), 'socket hang up')
    assert.equal(describeServiceFallbackTrigger(503), '503')
    assert.equal(describeServiceFallbackTrigger(undefined), 'undefined')
    assert.equal(describeServiceFallbackTrigger(null), 'null')
  })

  it('keeps the text on a single line and free of double quotes', () => {
    assert.equal(
      describeServiceFallbackTrigger(new Error('first line\n  second\tline\r\nthird "quoted"')),
      "first line second line third 'quoted'"
    )
  })

  it('truncates long text so one log line stays bounded', () => {
    const text = describeServiceFallbackTrigger(new Error('x'.repeat(5_000)))

    assert.equal(text.length, 161)
    assert.ok(text.endsWith('…'))
    assert.equal(text.slice(0, 160), 'x'.repeat(160))
  })

  it('does not truncate text that fits exactly', () => {
    assert.equal(describeServiceFallbackTrigger('y'.repeat(160)), 'y'.repeat(160))
  })
})

describe('formatServiceFallbackDecisionLog', () => {
  it('writes the evidence and the environment that led to a refusal', () => {
    assert.equal(
      formatServiceFallbackDecisionLog({
        decision: 'refuse',
        reason: 'macos26-service-installed',
        source: 'async',
        trigger: new Error('core events websocket disconnected'),
        probes: 3,
        elapsedMs: 10_003,
        environment: { platform: 'darwin', osRelease: '25.5.0', installState: 'running' }
      }),
      '[ServiceFallback]: decision=refuse reason=macos26-service-installed source=async ' +
        'trigger="core events websocket disconnected" probes=3 elapsed_ms=10003 ' +
        'install_state=running os=darwin-25\n'
    )
  })

  it('marks evidence that does not exist on the start-core path with a dash', () => {
    assert.equal(
      formatServiceFallbackDecisionLog({
        decision: 'fallback',
        source: 'start-core',
        trigger: 'service still unavailable after 10000ms',
        environment: { platform: 'darwin', osRelease: '24.6.0', installState: 'stopped' }
      }),
      '[ServiceFallback]: decision=fallback source=start-core ' +
        'trigger="service still unavailable after 10000ms" probes=- elapsed_ms=- ' +
        'install_state=stopped os=darwin-24\n'
    )
  })

  it('reports how many identical refusals were skipped since the previous line, only when there were some', () => {
    const base = {
      decision: 'refuse',
      reason: 'macos26-service-installed',
      source: 'async',
      trigger: 'x',
      probes: 3,
      elapsedMs: 10_000,
      environment: { platform: 'darwin', osRelease: '25.5.0', installState: 'running' }
    } as const

    assert.match(formatServiceFallbackDecisionLog({ ...base, suppressed: 41 }), / suppressed=41\n$/)
    assert.doesNotMatch(formatServiceFallbackDecisionLog({ ...base, suppressed: 0 }), /suppressed/)
    assert.doesNotMatch(formatServiceFallbackDecisionLog(base), /suppressed/)
  })

  it('shows an unreadable OS release as a question mark', () => {
    const line = formatServiceFallbackDecisionLog({
      decision: 'fallback',
      source: 'async',
      trigger: 'x',
      probes: 3,
      elapsedMs: 10_000,
      environment: { platform: 'linux', osRelease: 'weird', installState: 'not-installed' }
    })

    assert.match(line, / install_state=not-installed os=linux-\?\n$/)
  })

  it('is exactly one line and carries no credentials-shaped content', () => {
    const line = formatServiceFallbackDecisionLog({
      decision: 'refuse',
      reason: 'macos26-service-installed',
      source: 'async',
      trigger: new Error('a\nb'),
      probes: 4,
      elapsedMs: 15_000,
      environment: { platform: 'darwin', osRelease: '25.0.0', installState: 'unknown' }
    })

    assert.equal(line.indexOf('\n'), line.length - 1)
    assert.doesNotMatch(line, /authorization|signature|token|secret/i)
  })

  it('reads only the message of a failed request, never the request or response it carries', () => {
    const failedRequest = Object.assign(new Error('Request failed with status code 503'), {
      config: { headers: { Authorization: 'SPARKLE-AUTH-V2 key-id:deadbeef-signature' } },
      response: { status: 503, data: { token: 'hunter2' } }
    })

    const line = formatServiceFallbackDecisionLog({
      decision: 'refuse',
      reason: 'macos26-service-installed',
      source: 'async',
      trigger: failedRequest,
      probes: 3,
      elapsedMs: 10_000,
      environment: { platform: 'darwin', osRelease: '25.0.0', installState: 'running' }
    })

    assert.match(line, /trigger="Request failed with status code 503"/)
    assert.doesNotMatch(line, /SPARKLE-AUTH|deadbeef|hunter2/)
  })
})
