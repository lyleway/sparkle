import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import type { AdmissionContext } from './cursorStablePoolAdmit'
import type { PoolCandidate, PoolCatalogEntry, PoolWalkOutcome } from './cursorStablePoolCore'
import {
  collectDnsPrefetchNames,
  DNS_PREFETCH_LIMIT,
  hasEligibleNonUdpReplacement,
  isCleanFallbackTcpEvidence,
  partitionCandidatesByTier
} from './cursorStablePoolPolicy'
import {
  applyResolvedDomainsToMap,
  countExcessUdpMembers,
  pickFrequentDeadIncumbents,
  splitConfirmedRetirePlans
} from './cursorStablePoolRetireCore'
import { emptyPoolState, type PoolState } from './cursorStablePoolState'
import { admitSeatByTier } from './cursorStablePoolTieredAdmit'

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

describe('cursorStablePoolPolicy & cursorStablePoolTieredAdmit adversarial guards', () => {
  it('empty pool defers circuit-open Tier 1 TCP until all healthy Tiers 1-4 fail, then rescues in strict tier order', async () => {
    const tcpCircuit = cand('TCP-CIRCUIT', 'tcp', 'h1.net')
    const tcpFallback = cand('TCP-FALLBACK-OK', 'tcp', 'h2.net')
    const udpOk = cand('UDP-OK', 'udp', 'h3.net')
    const tiers = {
      primaryTcp: [tcpCircuit],
      fallbackTcp: [tcpFallback],
      primaryUdp: [udpOk],
      degradedTcp: [],
      degradedUdp: []
    }

    // 1) Tier 1 only has circuit-open host while Tier 2 has healthy TCP -> MUST pick Tier 2 healthy TCP!
    const probed1: string[] = []
    const ctx1 = makeCtx(
      [tcpCircuit, tcpFallback, udpOk],
      async (names) => {
        probed1.push(...names)
        return { kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }
      },
      { circuitOpen: new Set(['TCP-CIRCUIT']) }
    )
    const step1 = await admitSeatByTier(ctx1, stateOf([]), tiers, new Set(), new Set(), new Map(), {
      logAdmission: false,
      allowUdp: true,
      allowUdpFallback: true,
      allowDegradedOnEmpty: true
    })
    assert.equal(step1.kind, 'admitted')
    assert.equal(step1.node, 'TCP-FALLBACK-OK')
    assert.deepEqual(probed1, ['TCP-FALLBACK-OK'])

    // 2) Tier 2 fails too, Tier 3 healthy UDP passes -> healthy Tier 3 MUST still beat circuit-open Tier 1!
    const probed2: string[] = []
    const ctx2 = makeCtx(
      [tcpCircuit, tcpFallback, udpOk],
      async (names) => {
        probed2.push(...names)
        if (names[0] === 'TCP-FALLBACK-OK') {
          return { kind: 'exhausted', rejected: ['TCP-FALLBACK-OK'], deferred: [] }
        }
        return { kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }
      },
      { circuitOpen: new Set(['TCP-CIRCUIT']) }
    )
    const step2 = await admitSeatByTier(ctx2, stateOf([]), tiers, new Set(), new Set(), new Map(), {
      logAdmission: false,
      allowUdp: true,
      allowUdpFallback: true,
      allowDegradedOnEmpty: true
    })
    assert.equal(step2.kind, 'admitted')
    assert.equal(step2.node, 'UDP-OK')
    assert.deepEqual(probed2, ['TCP-FALLBACK-OK', 'UDP-OK'])

    // 3) ALL healthy Tiers 1-4 fail on empty pool -> Tier 5 circuit-open fallback rescues empty pool!
    const probed3: string[] = []
    const ctx3 = makeCtx(
      [tcpCircuit, tcpFallback, udpOk],
      async (names) => {
        probed3.push(...names)
        if (names[0] === 'TCP-CIRCUIT') {
          return { kind: 'passed', node: 'TCP-CIRCUIT', detail: 'ok', rejected: [], deferred: [] }
        }
        return { kind: 'exhausted', rejected: [...names], deferred: [] }
      },
      { circuitOpen: new Set(['TCP-CIRCUIT']) }
    )
    const step3 = await admitSeatByTier(ctx3, stateOf([]), tiers, new Set(), new Set(), new Map(), {
      logAdmission: false,
      allowUdp: true,
      allowUdpFallback: true,
      allowDegradedOnEmpty: true
    })
    assert.equal(step3.kind, 'admitted')
    assert.equal(step3.node, 'TCP-CIRCUIT')
    assert.deepEqual(probed3, ['TCP-FALLBACK-OK', 'UDP-OK', 'TCP-CIRCUIT'])

    // 4) Non-empty pool with only circuit-open candidates left MUST return circuit-blocked (never probe circuit-open!)
    const probed4: string[] = []
    const ctx4 = makeCtx(
      [tcpCircuit, cand('EXISTING-TCP', 'tcp', 'e1.net')],
      async (names) => {
        probed4.push(...names)
        return { kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }
      },
      { circuitOpen: new Set(['TCP-CIRCUIT']) }
    )
    const step4 = await admitSeatByTier(
      ctx4,
      stateOf(['EXISTING-TCP']),
      { primaryTcp: [tcpCircuit], fallbackTcp: [], primaryUdp: [], degradedTcp: [], degradedUdp: [] },
      new Set(),
      new Set(),
      new Map(),
      { logAdmission: false, allowUdp: false, allowUdpFallback: false }
    )
    assert.equal(step4.kind, 'circuit-blocked')
    assert.deepEqual(probed4, [])

    // 5) Empty pool with default options where circuit-open fallback ALSO fails -> returns exhausted cleanly
    const ctx5 = makeCtx(
      [tcpCircuit],
      async (names) => ({ kind: 'exhausted', rejected: [...names], deferred: [] }),
      { circuitOpen: new Set(['TCP-CIRCUIT']) }
    )
    const step5 = await admitSeatByTier(
      ctx5,
      stateOf([]),
      { primaryTcp: [tcpCircuit], fallbackTcp: [], primaryUdp: [], degradedTcp: [], degradedUdp: [] },
      new Set(),
      new Set(),
      new Map()
    )
    assert.equal(step5.kind, 'exhausted')

    // 6) Empty pool with allowUdp=false & allowDegradedOnEmpty=false only tries TCP tiers in Tier-5 circuit fallback
    const ctx6 = makeCtx(
      [udpOk],
      async (names) => ({ kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }),
      { circuitOpen: new Set(['UDP-OK']) }
    )
    const step6 = await admitSeatByTier(
      ctx6,
      stateOf([]),
      { primaryTcp: [], fallbackTcp: [], primaryUdp: [udpOk], degradedTcp: [], degradedUdp: [] },
      new Set(),
      new Set(),
      new Map(),
      { logAdmission: false, allowUdp: false, allowDegradedOnEmpty: false }
    )
    assert.equal(step6.kind, 'empty')
  })

  it('isolates shared deferred slow candidates per tier so slow UDP never leaks into Tier 1 or violates allowUdp=false', async () => {
    const tcpFail = cand('TCP-P1-FAIL', 'tcp', 't1.net')
    const tcpFallback = cand('TCP-CLEAN-SEAT2', 'tcp', 't2.net')
    const udpFast = cand('UDP-FAST', 'udp', 'u1.net')
    const udpSlow = cand('UDP-SLOW-LEAK', 'udp', 'u2.net')
    const existing = cand('EXISTING-TCP', 'tcp', 'e1.net')
    const tiers = {
      primaryTcp: [tcpFail],
      fallbackTcp: [tcpFallback],
      primaryUdp: [udpSlow, udpFast],
      degradedTcp: [],
      degradedUdp: []
    }
    const rejected = new Set<string>()
    const deferred = new Map<string, number>()
    const ctx = makeCtx([tcpFail, tcpFallback, udpSlow, udpFast, existing], async (names, _pid, opts) => {
      if (names.includes('TCP-P1-FAIL')) {
        return { kind: 'exhausted', rejected: ['TCP-P1-FAIL'], deferred: [] }
      }
      if (names.includes('UDP-SLOW-LEAK') && opts?.maxDelayMs) {
        return {
          kind: 'passed',
          node: 'UDP-FAST',
          detail: 'ok',
          rejected: [],
          deferred: [{ node: 'UDP-SLOW-LEAK', minDelayMs: 1200 }]
        }
      }
      return { kind: 'passed', node: names[0], detail: 'ok', rejected: [], deferred: [] }
    })

    // Seat 1 admits UDP-FAST and records UDP-SLOW-LEAK in shared deferred map
    const seat1 = await admitSeatByTier(
      ctx,
      stateOf(['EXISTING-TCP']),
      tiers,
      new Set(['TCP-CLEAN-SEAT2']),
      rejected,
      deferred,
      { logAdmission: false, allowUdp: true, allowUdpFallback: true }
    )
    assert.equal(seat1.kind, 'admitted')
    assert.equal(seat1.node, 'UDP-FAST')
    assert.equal(deferred.get('UDP-SLOW-LEAK'), 1200)

    // Seat 2 (excess-udp convergence: allowUdp=false, 0 UDP in state) MUST skip UDP-SLOW-LEAK and admit Tier 2 clean TCP!
    const seat2 = await admitSeatByTier(
      ctx,
      stateOf(['EXISTING-TCP']),
      tiers,
      new Set(['UDP-FAST']),
      rejected,
      deferred,
      { logAdmission: false, allowUdp: false, allowUdpFallback: false }
    )
    assert.equal(seat2.kind, 'admitted')
    assert.equal(seat2.node, 'TCP-CLEAN-SEAT2')
  })

  it('ignores excluded or circuit-open deferred TCP in clean-TCP gate so Tier 3 UDP is not deadlocked', async () => {
    const tcpSlowExcluded = cand('TCP-SLOW-EXCL', 'tcp', 't1.net')
    const udpOk = cand('UDP-OK', 'udp', 'u1.net')
    const existing = cand('EXISTING-TCP', 'tcp', 'e1.net')
    const tiers = {
      primaryTcp: [tcpSlowExcluded],
      fallbackTcp: [],
      primaryUdp: [udpOk],
      degradedTcp: [],
      degradedUdp: []
    }
    const deferred = new Map<string, number>([['TCP-SLOW-EXCL', 1100]])
    const ctx = makeCtx([tcpSlowExcluded, udpOk, existing], async (names) => ({
      kind: 'passed',
      node: names[0],
      detail: 'ok',
      rejected: [],
      deferred: []
    }))
    const step = await admitSeatByTier(
      ctx,
      stateOf(['EXISTING-TCP']),
      tiers,
      new Set(['TCP-SLOW-EXCL']),
      new Set(),
      deferred,
      { logAdmission: false, allowUdp: true, allowUdpFallback: true }
    )
    assert.equal(step.kind, 'admitted')
    assert.equal(step.node, 'UDP-OK')
  })

  it('covers policy helper edge branches: eligibleNames, circuitOpen, undefined evidence, DNS prefetch priority', () => {
    assert.equal(isCleanFallbackTcpEvidence(undefined), true)
    const tcp1 = cand('TCP-A', 'tcp', 'a.net')
    const tcp2 = cand('TCP-B', 'tcp', 'b.net')
    const udp1 = cand('UDP-A', 'udp', 'u.net')
    const byName = new Map([tcp1, tcp2, udp1].map((c) => [c.name, c]))
    const evidence = new Map<string, NodeEvidence>()
    const state = stateOf(['UDP-A'])

    assert.equal(hasEligibleNonUdpReplacement(state, evidence, undefined), false)
    assert.equal(
      hasEligibleNonUdpReplacement(state, evidence, byName, { eligibleNames: new Set(['UDP-A']) }),
      false
    )
    assert.equal(
      hasEligibleNonUdpReplacement(state, evidence, byName, {
        isHostCircuitOpen: (name) => name === 'TCP-A' || name === 'TCP-B'
      }),
      false
    )
    assert.equal(
      hasEligibleNonUdpReplacement(state, evidence, byName, {
        eligibleNames: new Set(['TCP-B']),
        isHostCircuitOpen: (name) => name === 'TCP-A'
      }),
      true
    )

    // DNS prefetch always fills TCP first before UDP up to DNS_PREFETCH_LIMIT
    const manyUdps = Array.from({ length: 30 }, (_, i) => cand(`UDP-${i}`, 'udp', `u${i}.net`))
    const manyTcps = Array.from({ length: 5 }, (_, i) => cand(`TCP-${i}`, 'tcp', `t${i}.net`))
    const prefetch = collectDnsPrefetchNames(stateOf([]), [...manyUdps, ...manyTcps])
    assert.equal(prefetch.size, DNS_PREFETCH_LIMIT)
    for (const t of manyTcps) {
      assert.equal(prefetch.has(t.name), true, `TCP ${t.name} must always get DNS prefetch slot before UDP`)
    }

    // partitionCandidatesByTier routes bad/primary/fallback/degraded cleanly
    const evs = new Map<string, NodeEvidence>([
      ['TCP-BAD', { tier: 'bad', attempts: 100, failureRate: 0.2, upperBound: 0.3 }],
      ['TCP-DEG', { tier: 'unknown', attempts: 100, failureRate: 0.1, upperBound: 0.2, evictions72h: 1 }],
      ['UDP-DEG', { tier: 'unknown', attempts: 100, failureRate: 0.1, upperBound: 0.2, evictions72h: 1 }]
    ])
    const parts = partitionCandidatesByTier(
      [cand('TCP-BAD', 'tcp'), cand('TCP-DEG', 'tcp'), cand('UDP-DEG', 'udp'), tcp1, udp1],
      evs
    )
    assert.deepEqual(parts.primaryTcp.map((c) => c.name), ['TCP-A'])
    assert.deepEqual(parts.primaryUdp.map((c) => c.name), ['UDP-A'])
    assert.deepEqual(parts.degradedTcp.map((c) => c.name), ['TCP-DEG'])
    assert.deepEqual(parts.degradedUdp.map((c) => c.name), ['UDP-DEG'])
  })

  it('covers retireCore defensive edge branches: missing maps, <2 members, fail-safe undefined protected set, excess-udp UDP cap', () => {
    const udp1 = cand('UDP-1', 'udp', 'u1.net')
    const udp2 = cand('UDP-2', 'udp', 'u2.net')
    const tcp1 = cand('TCP-1', 'tcp', 't1.net')
    const byName = new Map([udp1, udp2, tcp1].map((c) => [c.name, c]))
    const state = stateOf(['UDP-1', 'UDP-2'])

    assert.equal(countExcessUdpMembers(state, undefined), 0)
    assert.equal(countExcessUdpMembers(state, byName), 1)
    assert.deepEqual(
      pickFrequentDeadIncumbents(stateOf(['UDP-1']), { observed: new Map([['UDP-1', true]]) }, new Map(), new Set()),
      []
    )
    assert.deepEqual(
      pickFrequentDeadIncumbents(state, { observed: new Map([['UDP-1', true]]) }, new Map(), new Set(), {
        maxTargets: 0
      }),
      []
    )

    const excessPlan = {
      target: {
        name: 'UDP-2',
        reason: 'excess-udp' as const,
        tier: 'unknown' as const,
        evictions24h: 0,
        evictions72h: 0,
        clientDisconnects24h: 0,
        clientDisconnects72h: 0
      },
      replacement: 'UDP-1',
      detail: 'udp'
    }
    // undefined recheckedProtected -> fail-safe defer all as became-active
    const failSafe = splitConfirmedRetirePlans([excessPlan], undefined, { state, candidateByName: byName })
    assert.deepEqual(failSafe.confirmed, [])
    assert.equal(failSafe.deferred[0]?.deferReason, 'became-active')

    // no context -> bypasses UDP cap validation and confirms activeSafe directly
    const noCtx = splitConfirmedRetirePlans([excessPlan], new Set(), undefined)
    assert.equal(noCtx.confirmed.length, 1)

    // excess-udp with UDP replacement -> blocked by udp-cap
    const blockedExcess = splitConfirmedRetirePlans([excessPlan], new Set(), {
      state,
      candidateByName: byName
    })
    assert.deepEqual(blockedExcess.confirmed, [])
    assert.equal(blockedExcess.deferred[0]?.deferReason, 'udp-cap')

    // applyResolvedDomainsToMap with empty resolvedByHost is a clean no-op
    const targetMap = new Map<string, PoolCandidate>()
    const entriesByName = new Map<string, PoolCatalogEntry>([
      ['TCP-1', { candidate: tcp1, record: { name: 'TCP-1', server: 't1.net' } as unknown as PoolCatalogEntry['record'] }]
    ])
    applyResolvedDomainsToMap(new Set(['TCP-1']), entriesByName, new Map(), targetMap)
    assert.equal(targetMap.size, 0)
  })
})
