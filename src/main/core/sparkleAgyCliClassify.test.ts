import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { classifyCliRun, type CliRun } from './sparkleAgyCliClassify'
import {
  ELIGIBILITY_FAILED_LOG,
  ELIGIBILITY_NETWORK_FAILED_LOG
} from './sparkleAgyProbeAccountFixtures'
import { STALLED_EXIT_PROBE_LOG } from './sparkleAgyProbeStallFixtures'
import { NO_LOGIN_PROMPT_LOG, SIGNED_IN_STARTUP_LOG } from './sparkleAgyProbeWorld'

const ACCOUNT = 'probe@gmail.com'

const run = (overrides: Partial<CliRun>): CliRun => ({
  code: 1,
  output: '',
  log: '',
  prompted: false,
  ...overrides
})

describe('classifyCliRun: an account Google refuses to serve', () => {
  it('is told from the log alone, the CLI having nothing useful to say on its output', () => {
    assert.deepEqual(classifyCliRun(run({ log: ELIGIBILITY_FAILED_LOG }), ACCOUNT), {
      kind: 'account-ineligible',
      reason: `probe account ${ACCOUNT}: needs Google verification or is refused, check it in Agy 管家`
    })
  })

  it('names no account when the CLI uses a login of its own', () => {
    assert.deepEqual(classifyCliRun(run({ log: ELIGIBILITY_FAILED_LOG }), undefined), {
      kind: 'account-ineligible',
      reason: 'the signed-in account needs Google verification or is refused'
    })
  })

  it('needs the terminal line of the run, the warning that precedes it not being enough', () => {
    const warningOnly = ELIGIBILITY_FAILED_LOG.split('\n')
      .filter((line) => !line.includes('eligibility check failed'))
      .join('\n')

    assert.deepEqual(classifyCliRun(run({ log: warningOnly }), ACCOUNT), {
      kind: 'response',
      status: 500,
      body: ''
    })
  })

  it('needs Google to have said so: an eligibility check that failed on the network is the exit to blame', () => {
    assert.deepEqual(classifyCliRun(run({ log: ELIGIBILITY_NETWORK_FAILED_LOG }), ACCOUNT), {
      kind: 'response',
      status: 500,
      body: ''
    })
  })

  it('yields to a login that never got signed in, which is the more basic problem', () => {
    const log = `${NO_LOGIN_PROMPT_LOG}\n${ELIGIBILITY_FAILED_LOG}`

    assert.deepEqual(classifyCliRun(run({ log, prompted: true }), ACCOUNT), {
      kind: 'unauthenticated',
      reason: `probe account ${ACCOUNT}: no saved login`
    })
  })

  it('comes before a rejected invocation: only a CLI that got this far could tell', () => {
    const output = 'error: invalid model selection (--model "" --effort "bogus")'

    assert.equal(
      classifyCliRun(run({ output, log: ELIGIBILITY_FAILED_LOG }), ACCOUNT).kind,
      'account-ineligible'
    )
  })

  it('never overrides a run that succeeded', () => {
    assert.deepEqual(
      classifyCliRun(run({ code: 0, output: 'OK\n', log: ELIGIBILITY_FAILED_LOG }), ACCOUNT),
      { kind: 'response', status: 200, body: 'OK\n' }
    )
  })

  it('leaves an ordinary failure what it was: an HTTP 500 held against the node', () => {
    assert.deepEqual(classifyCliRun(run({ output: 'boom', log: SIGNED_IN_STARTUP_LOG }), ACCOUNT), {
      kind: 'response',
      status: 500,
      body: 'boom'
    })
  })
})

describe('classifyCliRun: a CLI that could not reach Google through the exit', () => {
  const MODEL_REJECTED =
    'E1203 17:56:26.380827       1 printmode.go:311] Print mode: invalid model selection (--model "" --effort "low"): --effort is not supported for the current model'

  it('holds the stalled exit against the node, not against the probe: the model list never arrived', () => {
    assert.deepEqual(classifyCliRun(run({ log: STALLED_EXIT_PROBE_LOG }), ACCOUNT), {
      kind: 'response',
      status: 500,
      body: ''
    })
  })

  it('still calls a rejected model blind when the exit was reachable', () => {
    assert.equal(classifyCliRun(run({ log: MODEL_REJECTED }), ACCOUNT).kind, 'blind')
  })

  it('does not take failures on other hosts for a stalled exit: telemetry and token endpoints time out on healthy exits too', () => {
    const log = [
      'E1203 17:55:43.640801      72 client.go:148] Post "https://play.googleapis.com/log": net/http: TLS handshake timeout',
      'W1203 17:55:39.127152     290 cache.go:269] Cache(peopleInfo): Singleflight refresh failed: Get "https://www.googleapis.com/oauth2/v2/userinfo": net/http: TLS handshake timeout',
      MODEL_REJECTED
    ].join('\n')

    assert.equal(classifyCliRun(run({ log }), ACCOUNT).kind, 'blind')
  })

  it('still calls an undefined flag blind: no exit can make a flag defined', () => {
    const log = `${STALLED_EXIT_PROBE_LOG}\nE1203 17:56:26.380900       1 main.go:12] flags provided but not defined: -no-such-flag`

    assert.equal(classifyCliRun(run({ log }), ACCOUNT).kind, 'blind')
  })

  it('reads the stall from the CLI log, which is where the CLI records what its requests met', () => {
    const output = 'Print mode: invalid model selection (--model "" --effort "low")'

    assert.deepEqual(classifyCliRun(run({ output, log: STALLED_EXIT_PROBE_LOG }), ACCOUNT), {
      kind: 'response',
      status: 500,
      body: output
    })
    assert.equal(classifyCliRun(run({ output }), ACCOUNT).kind, 'blind')
  })
})
