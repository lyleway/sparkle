import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { classifyCliRun, type CliRun } from './sparkleAgyCliClassify'
import {
  ELIGIBILITY_FAILED_LOG,
  ELIGIBILITY_NETWORK_FAILED_LOG
} from './sparkleAgyProbeAccountFixtures'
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
