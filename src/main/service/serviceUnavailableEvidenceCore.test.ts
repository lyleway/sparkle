import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  emptyServiceProbeEvidence,
  isServiceUnavailabilityConfirmed,
  recordServiceProbe,
  serviceProbeSpanMs,
  serviceUnavailableEvidenceRule,
  type ServiceProbeEvidence
} from './serviceUnavailableEvidenceCore'

interface ProbeResult {
  ok: boolean
  at: number
}

function replay(probes: ProbeResult[]): ServiceProbeEvidence {
  return probes.reduce(
    (evidence, probe) => recordServiceProbe(evidence, probe.ok, probe.at),
    emptyServiceProbeEvidence
  )
}

const failures = (...times: number[]): ProbeResult[] => times.map((at) => ({ ok: false, at }))

describe('service unavailability evidence', () => {
  it('uses three consecutive failures spanning ten seconds as the confirmation rule', () => {
    assert.deepEqual(serviceUnavailableEvidenceRule, {
      minConsecutiveFailures: 3,
      minSpanMs: 10_000
    })
  })

  it('starts with no evidence', () => {
    assert.equal(isServiceUnavailabilityConfirmed(emptyServiceProbeEvidence), false)
  })

  it('does not confirm on a single failed probe, however late it happens', () => {
    for (const at of [0, 1_000, 60_000, 3_600_000]) {
      assert.equal(isServiceUnavailabilityConfirmed(replay(failures(at))), false)
    }
  })

  it('does not confirm on two failed probes, however far apart they are', () => {
    assert.equal(isServiceUnavailabilityConfirmed(replay(failures(0, 3_600_000))), false)
  })

  it('does not confirm three failures that are closer together than the span', () => {
    assert.equal(isServiceUnavailabilityConfirmed(replay(failures(0, 4_000, 9_999))), false)
  })

  it('confirms three failures spanning exactly the minimum, and anything longer', () => {
    assert.equal(isServiceUnavailabilityConfirmed(replay(failures(0, 5_000, 10_000))), true)
    assert.equal(isServiceUnavailabilityConfirmed(replay(failures(0, 5_000, 10_001))), true)
    assert.equal(isServiceUnavailabilityConfirmed(replay(failures(7, 9_000, 600_000))), true)
  })

  it('keeps confirming while more failures arrive', () => {
    assert.equal(
      isServiceUnavailabilityConfirmed(replay(failures(0, 5_000, 10_000, 15_000, 20_000))),
      true
    )
  })

  it('forgets everything on a success, so earlier failures never add up with later ones', () => {
    const interrupted: ProbeResult[] = [
      ...failures(0, 5_000),
      { ok: true, at: 6_000 },
      ...failures(7_000, 20_000)
    ]

    assert.deepEqual(replay(interrupted).consecutiveFailures, 2)
    assert.equal(isServiceUnavailabilityConfirmed(replay(interrupted)), false)
  })

  it('returns to empty evidence after a success that follows a confirmed outage', () => {
    const recovered = replay([...failures(0, 5_000, 10_000), { ok: true, at: 11_000 }])

    assert.deepEqual(recovered, emptyServiceProbeEvidence)
    assert.equal(isServiceUnavailabilityConfirmed(recovered), false)
  })

  it('measures the span from the first failure of the current run to the latest failure', () => {
    const evidence = replay(failures(100, 4_000, 12_345))

    assert.deepEqual(evidence, {
      consecutiveFailures: 3,
      firstFailureAt: 100,
      lastFailureAt: 12_345
    })
  })

  it('reports the failure span as zero without failures and as first-to-latest otherwise', () => {
    assert.equal(serviceProbeSpanMs(emptyServiceProbeEvidence), 0)
    assert.equal(serviceProbeSpanMs(replay(failures(500))), 0)
    assert.equal(serviceProbeSpanMs(replay(failures(500, 4_000, 12_500))), 12_000)
    assert.equal(serviceProbeSpanMs(replay([...failures(0, 5_000), { ok: true, at: 6_000 }])), 0)
  })

  it('never mutates the evidence it was given', () => {
    const before = replay(failures(0, 5_000))
    const snapshot = { ...before }

    recordServiceProbe(before, false, 10_000)
    recordServiceProbe(before, true, 10_000)

    assert.deepEqual(before, snapshot)
  })

  it('matches a naive reference over every probe sequence up to length 9', () => {
    const spacings = [1_000, 5_000, 6_000]
    const maxLength = 9
    let checked = 0

    for (const spacing of spacings) {
      for (let length = 1; length <= maxLength; length++) {
        for (let mask = 0; mask < 2 ** length; mask++) {
          const probes: ProbeResult[] = Array.from({ length }, (_, index) => ({
            ok: ((mask >> index) & 1) === 1,
            at: index * spacing
          }))

          let trailingFailures = 0
          while (trailingFailures < length && !probes[length - 1 - trailingFailures].ok) {
            trailingFailures++
          }
          const runStart = probes[length - trailingFailures]?.at ?? 0
          const runEnd = probes[length - 1].at
          const expected =
            trailingFailures >= serviceUnavailableEvidenceRule.minConsecutiveFailures &&
            runEnd - runStart >= serviceUnavailableEvidenceRule.minSpanMs

          assert.equal(
            isServiceUnavailabilityConfirmed(replay(probes)),
            expected,
            `spacing=${spacing} mask=${mask.toString(2)} length=${length}`
          )
          checked++
        }
      }
    }

    assert.ok(checked > 1_500)
  })
})
