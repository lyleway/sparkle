import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import type { AdmissionContext } from './cursorStablePoolAdmit'
import type { PoolCandidate, PoolCatalogEntry, PoolWalkOutcome } from './cursorStablePoolCore'
import {
  collectDnsPrefetchNames,
  DNS_PREFETCH_LIMIT,
  isCleanFallbackEvidence,
  partitionCandidatesByTier
} from './cursorStablePoolPolicy'
import {
  applyResolvedDomainsToMap,
  formatFrequentDeadDetail,
  isFrequentDeadEvidence,
  pickFrequentDeadIncumbents,
  splitConfirmedRetirePlans
} from './cursorStablePoolRetireCore'
import { emptyPoolState, type PoolState } from './cursorStablePoolState'
import { admitSeatByTier } from './cursorStablePoolTieredAdmit'
import { evaluateProbeHistoryQuality, type ProbeQualitySummary } from './proxyProbeQualityCore'

function cand(
  name: string,
  transport: 'tcp' | 'udp',
  domain = `${name}.example.com`
): PoolCandidate {
  return { name, domain, transport }
}

function stateOf(names: readonly string[]): PoolState {
  return {
    ...emptyPoolState('p1'),
    members: names.map((name) => ({ name, deadStrikes: 0 }))
  }
}

function makeCtx(
  candidates: readonly PoolCandidate[],
  walk: (
    names: readonly string[],
    profileId: string,
    options?: { readonly maxDelayMs?: number }
  ) => Promise<PoolWalkOutcome>,
  opts?: { readonly circuitOpen?: ReadonlySet<string> }
): AdmissionContext {
  const byName = new Map(candidates.map((c) => [c.name, c]))
  return {
    profileId: 'p1',
    now: () => 10_000,
    candidateOf: (name) => byName.get(name),
    memberCandidates: (s) => s.members.flatMap((m) => (byName.has(m.name) ? [byName.get(m.name)!] : [])),
    ...(opts?.circuitOpen
      ? { isHostCircuitOpen: (name: string) => opts.circuitOpen!.has(name) }
      : {}),
    ensureRankedWithDomains: async () => candidates,
    walk,
    log: async () => undefined
  }
}

describe('cursorStablePoolPolicy & cursorStablePoolTieredAdmit pure quality-first guards', () => {
  it('empty pool defers circuit-open Tier 1 until all healthy Tiers 1-3 fail, then rescues in strict quality tier order', async () => {
    const primaryCircuit = cand('P-CIRCUIT', 'tcp', 'h1.net')
    const fallbackOk = cand('F-OK', 'udp', 'h2.net')
    const degradedOk = cand('D-OK', 'tcp', 'h3.net')
    const tiers = {
      primary: [primaryCircuit],
      fallback: [fallbackOk],
      degraded: [degradedOk]
    }

    // 1) Tier 1 only has circuit-open host while Tier 2 has healthy candidate -> MUST pick Tier 2!
    const probed1: string[] = []
    const ctx1 = makeCtx(
      [primaryCircuit, fallbackOk, degradedOk],
      async (names) => {
        probed1.push(...names)
        return { kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }
      },
      { circuitOpen: new Set(['P-CIRCUIT']) }
    )
    const step1 = await admitSeatByTier(ctx1, stateOf([]), tiers, new Set(), new Set(), new Map(), {
      logAdmission: false,
      allowDegradedOnEmpty: true
    })
    assert.equal(step1.kind, 'admitted')
    assert.equal(step1.node, 'F-OK')
    assert.deepEqual(probed1, ['F-OK'])

    // 2) Tier 2 fails too, Tier 3 healthy candidate passes on empty pool -> MUST beat circuit-open Tier 1!
    const probed2: string[] = []
    const ctx2 = makeCtx(
      [primaryCircuit, fallbackOk, degradedOk],
      async (names) => {
        probed2.push(...names)
        if (names[0] === 'F-OK') {
          return { kind: 'exhausted', rejected: ['F-OK'], deferred: [] }
        }
        return { kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }
      },
      { circuitOpen: new Set(['P-CIRCUIT']) }
    )
    const step2 = await admitSeatByTier(ctx2, stateOf([]), tiers, new Set(), new Set(), new Map(), {
      logAdmission: false,
      allowDegradedOnEmpty: true
    })
    assert.equal(step2.kind, 'admitted')
    assert.equal(step2.node, 'D-OK')
    assert.deepEqual(probed2, ['F-OK', 'D-OK'])

    // 3) ALL healthy Tiers 1-3 fail on empty pool -> Tier 4 circuit-open fallback rescues empty pool!
    const probed3: string[] = []
    const ctx3 = makeCtx(
      [primaryCircuit, fallbackOk, degradedOk],
      async (names) => {
        probed3.push(...names)
        if (names[0] === 'P-CIRCUIT') {
          return { kind: 'passed', node: 'P-CIRCUIT', detail: 'ok', rejected: [], deferred: [] }
        }
        return { kind: 'exhausted', rejected: [...names], deferred: [] }
      },
      { circuitOpen: new Set(['P-CIRCUIT']) }
    )
    const step3 = await admitSeatByTier(ctx3, stateOf([]), tiers, new Set(), new Set(), new Map(), {
      logAdmission: false,
      allowDegradedOnEmpty: true
    })
    assert.equal(step3.kind, 'admitted')
    assert.equal(step3.node, 'P-CIRCUIT')
    assert.deepEqual(probed3, ['F-OK', 'D-OK', 'P-CIRCUIT'])

    // 4) Non-empty pool with only circuit-open candidates left MUST return circuit-blocked (never probe circuit-open!)
    const probed4: string[] = []
    const ctx4 = makeCtx(
      [primaryCircuit, cand('EXISTING', 'tcp', 'e1.net')],
      async (names) => {
        probed4.push(...names)
        return { kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }
      },
      { circuitOpen: new Set(['P-CIRCUIT']) }
    )
    const step4 = await admitSeatByTier(
      ctx4,
      stateOf(['EXISTING']),
      { primary: [primaryCircuit], fallback: [], degraded: [] },
      new Set(),
      new Set(),
      new Map(),
      { logAdmission: false }
    )
    assert.equal(step4.kind, 'circuit-blocked')
    assert.deepEqual(probed4, [])

    // 5) Empty pool with default options where circuit-open fallback ALSO fails -> returns exhausted cleanly
    const ctx5 = makeCtx(
      [primaryCircuit],
      async (names) => ({ kind: 'exhausted', rejected: [...names], deferred: [] }),
      { circuitOpen: new Set(['P-CIRCUIT']) }
    )
    const step5 = await admitSeatByTier(
      ctx5,
      stateOf([]),
      { primary: [primaryCircuit], fallback: [], degraded: [] },
      new Set(),
      new Set(),
      new Map()
    )
    assert.equal(step5.kind, 'exhausted')

    // 6) Empty pool with allowDegradedOnEmpty=false skips degraded tier even in circuit fallback
    const ctx6 = makeCtx(
      [degradedOk],
      async (names) => ({ kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }),
      { circuitOpen: new Set(['D-OK']) }
    )
    const step6 = await admitSeatByTier(
      ctx6,
      stateOf([]),
      { primary: [], fallback: [], degraded: [degradedOk] },
      new Set(),
      new Set(),
      new Map(),
      { logAdmission: false, allowDegradedOnEmpty: false }
    )
    assert.equal(step6.kind, 'empty')
  })

  it('isolates shared deferred slow candidates per tier so slow fallback never leaks into Tier 1', async () => {
    const primaryFail = cand('P1-FAIL', 'tcp', 't1.net')
    const primaryClean = cand('P1-CLEAN', 'udp', 't2.net')
    const fallbackFast = cand('F-FAST', 'tcp', 'u1.net')
    const fallbackSlow = cand('F-SLOW', 'udp', 'u2.net')
    const existing = cand('EXISTING', 'tcp', 'e1.net')
    const tiers = {
      primary: [primaryFail, primaryClean],
      fallback: [fallbackSlow, fallbackFast],
      degraded: []
    }
    const rejected = new Set<string>()
    const deferred = new Map<string, number>()
    const ctx = makeCtx([primaryFail, primaryClean, fallbackSlow, fallbackFast, existing], async (names, _pid, opts) => {
      if (names.includes('P1-FAIL')) {
        return { kind: 'exhausted', rejected: ['P1-FAIL'], deferred: [] }
      }
      if (names.includes('F-SLOW') && opts?.maxDelayMs) {
        return {
          kind: 'passed',
          node: 'F-FAST',
          detail: 'ok',
          rejected: [],
          deferred: [{ node: 'F-SLOW', minDelayMs: 1200 }]
        }
      }
      return { kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }
    })

    // Seat 1 excludes P1-CLEAN, drops to fallback, admits F-FAST and records F-SLOW in shared deferred map
    const seat1 = await admitSeatByTier(
      ctx,
      stateOf(['EXISTING']),
      tiers,
      new Set(['P1-CLEAN']),
      rejected,
      deferred,
      { logAdmission: false }
    )
    assert.equal(seat1.kind, 'admitted')
    assert.equal(seat1.node, 'F-FAST')
    assert.equal(deferred.get('F-SLOW'), 1200)

    // Seat 2 (now P1-CLEAN is eligible): MUST pick Tier 1 P1-CLEAN rather than leaking Tier 2 F-SLOW!
    const seat2 = await admitSeatByTier(
      ctx,
      stateOf(['EXISTING']),
      tiers,
      new Set(['F-FAST']),
      rejected,
      deferred,
      { logAdmission: false }
    )
    assert.equal(seat2.kind, 'admitted')
    assert.equal(seat2.node, 'P1-CLEAN')
  })

  it('partitions candidates strictly by quality + probe history with zero protocol bias and maintains Retire ⊆ RejectFromAdmission', () => {
    assert.equal(isCleanFallbackEvidence(undefined), true)
    const poorProbe: ProbeQualitySummary = evaluateProbeHistoryQuality([
      {
        alive: true,
        history: [
          { time: '2026-12-29T00:00:00Z', delay: 0 },
          { time: '2026-12-29T00:05:00Z', delay: 0 },
          { time: '2026-12-29T00:10:00Z', delay: 120 }
        ]
      }
    ])
    const spikeProbe: ProbeQualitySummary = evaluateProbeHistoryQuality([
      {
        alive: true,
        history: [{ time: '2026-12-29T00:00:00Z', delay: 4200 }]
      }
    ])
    assert.equal(poorProbe.poorForAdmission, true)
    assert.equal(poorProbe.poorForIncumbent, true)
    assert.equal(spikeProbe.poorForAdmission, true)
    assert.equal(spikeProbe.poorForIncumbent, true)
    assert.equal(isCleanFallbackEvidence(undefined, poorProbe), false)

    const evs = new Map<string, NodeEvidence>([
      ['BAD-NODE', { tier: 'bad', attempts: 100, failureRate: 0.2, upperBound: 0.3 }],
      ['PROVEN-HY2', { tier: 'proven', attempts: 2000, failureRate: 0.0005, upperBound: 0.001 }],
      ['CLEAN-FALLBACK', { tier: 'unknown', attempts: 500, failureRate: 0.02, upperBound: 0.04, failureEvents: 5 }],
      ['HIGH-HEADTO', { tier: 'unknown', attempts: 500, failureRate: 0.01, upperBound: 0.02, headTimeouts72h: 5 }],
      ['SINGLE-LOSS-OUTAGE', { tier: 'unknown', attempts: 500, failureRate: 0.01, upperBound: 0.02, evictions72h: 1, outages72h: 1 }]
    ])
    const probeMap = new Map<string, ProbeQualitySummary>([
      ['FLAKY-PROBE-PROVEN', poorProbe]
    ])
    const parts = partitionCandidatesByTier(
      [
        cand('BAD-NODE', 'tcp'),
        cand('FLAKY-PROBE-PROVEN', 'tcp'),
        cand('PROVEN-HY2', 'udp'),
        cand('CLEAN-FALLBACK', 'tcp'),
        cand('HIGH-HEADTO', 'tcp'),
        cand('SINGLE-LOSS-OUTAGE', 'udp')
      ],
      evs,
      probeMap
    )
    assert.deepEqual(parts.primary.map((c) => c.name), ['PROVEN-HY2'])
    assert.deepEqual(parts.fallback.map((c) => c.name), ['CLEAN-FALLBACK'])
    // Clean-probe degraded precedes poor-probe degraded in Tier 3 empty-pool fallback
    assert.deepEqual(parts.degraded.map((c) => c.name), ['HIGH-HEADTO', 'SINGLE-LOSS-OUTAGE', 'FLAKY-PROBE-PROVEN'])

    // Zero-oscillation theorem: any node satisfying isFrequentDeadEvidence MUST NEVER land in primary or fallback!
    const primaryOrFallback = new Set([...parts.primary, ...parts.fallback].map((c) => c.name))
    for (const name of ['BAD-NODE', 'FLAKY-PROBE-PROVEN', 'SINGLE-LOSS-OUTAGE']) {
      assert.equal(isFrequentDeadEvidence(evs.get(name), probeMap.get(name)), true)
      assert.equal(primaryOrFallback.has(name), false, `${name} must never be eligible for healthy admission`)
    }

    // DNS prefetch strictly follows top-N quality ranking regardless of protocol
    const ranked = Array.from({ length: 30 }, (_, i) =>
      cand(`N-${i}`, i % 2 === 0 ? 'udp' : 'tcp', `n${i}.net`)
    )
    const prefetch = collectDnsPrefetchNames(stateOf(['INCUMBENT']), ranked)
    assert.equal(prefetch.size, DNS_PREFETCH_LIMIT + 1)
    assert.equal(prefetch.has('INCUMBENT'), true)
    assert.equal(prefetch.has('N-0'), true)
    assert.equal(prefetch.has(`N-${DNS_PREFETCH_LIMIT - 1}`), true)
    assert.equal(prefetch.has(`N-${DNS_PREFETCH_LIMIT}`), false)
  })

  it('covers retireCore defensive edge branches: <2 members, maxTargets=0, fail-safe undefined protected set, rich log formatting', () => {
    const tcp1 = cand('TCP-1', 'tcp', 't1.net')
    const state = stateOf(['N1', 'N2'])

    assert.deepEqual(
      pickFrequentDeadIncumbents(stateOf(['N1']), { observed: new Map([['N1', true]]) }, new Map(), new Set()),
      []
    )
    assert.deepEqual(
      pickFrequentDeadIncumbents(state, { observed: new Map([['N1', true]]) }, new Map(), new Set(), {
        maxTargets: 0
      }),
      []
    )

    const plan = {
      target: {
        name: 'N2',
        reason: 'degraded' as const,
        tier: 'unknown' as const,
        evictions24h: 0,
        evictions72h: 1,
        clientDisconnects24h: 0,
        clientDisconnects72h: 0,
        headTimeouts72h: 8,
        probeTimeouts: 4,
        probeSamples: 10,
        probeMaxDelayMs: 4200
      },
      replacement: 'N3',
      detail: 'ok'
    }
    assert.equal(
      formatFrequentDeadDetail(plan.target),
      'tier=unknown, ev24h=0, ev72h=1, disc24h=0, disc72h=0, headTO72h=8, probeTO=4/10, maxDelay=4200ms'
    )

    // undefined recheckedProtected -> fail-safe defer all as became-active
    const failSafe = splitConfirmedRetirePlans([plan], undefined)
    assert.deepEqual(failSafe.confirmed, [])
    assert.equal(failSafe.deferred[0]?.deferReason, 'became-active')

    // protected set not containing N2 -> confirmed
    const okSplit = splitConfirmedRetirePlans([plan], new Set(['N1']))
    assert.equal(okSplit.confirmed.length, 1)
    assert.deepEqual(okSplit.deferred, [])

    // applyResolvedDomainsToMap with empty resolvedByHost is a clean no-op
    const targetMap = new Map<string, PoolCandidate>()
    const entriesByName = new Map<string, PoolCatalogEntry>([
      ['TCP-1', { candidate: tcp1, record: { name: 'TCP-1', server: 't1.net' } as unknown as PoolCatalogEntry['record'] }]
    ])
    applyResolvedDomainsToMap(new Set(['TCP-1']), entriesByName, new Map(), targetMap)
    assert.equal(targetMap.size, 0)
  })
})
