import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import {
  applyResolvedDomains,
  buildGroupFallbackOrder,
  countUdpPoolMembers,
  CURSOR_POOL_MAX_CANDIDATES,
  CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT,
  CURSOR_POOL_MAX_UNMEASURED_FAILURES,
  CURSOR_POOL_MIN_THROUGHPUT_KBPS,
  CURSOR_STABLE_POOL_SIZE,
  failureDomainOf,
  hasRemainingNonUdpCandidates,
  injectCursorStablePool,
  isCursorBlockedNodeName,
  isDynamicIpNodeName,
  MAX_UDP_POOL_SEATS,
  omitStablePoolNodes,
  originalNodeNameOf,
  planPoolAdmissions,
  poolNodeNameOf,
  resolvePoolLiveness,
  resolveStablePoolMembers,
  selectPoolCatalog,
  toPoolCandidate,
  walkCursorPoolCandidates,
  type CursorProbeOutcome,
  type CursorThroughputOutcome,
  type PoolCandidate
} from './cursorStablePoolCore'
import { POOL_STATE_VERSION, type PoolState } from './cursorStablePoolState'

type Json = Record<string, unknown>

const node = (name: string, extra: Json = {}): Json => ({
  name,
  type: 'trojan',
  server: `${name}.example.com`,
  port: 443,
  password: 'x',
  ...extra
})

const candidate = (name: string, domain: string): PoolCandidate => ({ name, domain })

const profileWith = (cursorMembers: string[], extra: Json = {}): MihomoConfig =>
  ({
    'proxy-groups': [
      { name: CURSOR_DEDICATED_GROUP_NAME, type: 'select', proxies: cursorMembers },
      { name: '🚀 节点选择', type: 'select', proxies: ['DIRECT'] }
    ],
    ...extra
  }) as unknown as MihomoConfig

const groupsOf = (profile: MihomoConfig): Array<Json & { name: string }> =>
  profile['proxy-groups'] as unknown as Array<Json & { name: string }>

describe('failureDomainOf', () => {
  it('groups IPv4 servers by /24', () => {
    assert.equal(failureDomainOf('203.0.113.7'), '203.0.113.0/24')
    assert.equal(failureDomainOf(' 203.0.113.250 '), '203.0.113.0/24')
    assert.notEqual(failureDomainOf('203.0.113.7'), failureDomainOf('203.0.114.7'))
  })

  it('groups IPv6 servers by their first three groups, with or without brackets', () => {
    assert.equal(failureDomainOf('2001:db8:1:2::1'), 'v6:2001:db8:1')
    assert.equal(failureDomainOf('[2001:db8:1:ffff::9]'), 'v6:2001:db8:1')
  })

  it('keeps full normalized hostnames so different airport subdomains do not collide into one domain', () => {
    assert.equal(failureDomainOf('JP1.Edge.Example.com'), 'jp1.edge.example.com')
    assert.equal(failureDomainOf(' jp1.edge.example.com '), 'jp1.edge.example.com')
    assert.notEqual(failureDomainOf('tw02.example.com'), failureDomainOf('us02.example.com'))
    assert.equal(failureDomainOf('localhost'), 'localhost')
  })
})

describe('toPoolCandidate', () => {
  it('models nodes across all protocols (TCP and UDP/QUIC) with exact transport classification', () => {
    assert.deepEqual(toPoolCandidate(node('🇹🇼 台湾 V1')), {
      name: '🇹🇼 台湾 V1',
      domain: '🇹🇼 台湾 v1.example.com',
      transport: 'tcp'
    })
    assert.deepEqual(toPoolCandidate(node('a', { type: 'anytls' })), {
      name: 'a',
      domain: 'a.example.com',
      transport: 'tcp'
    })
    for (const type of ['hysteria', 'hysteria2', 'tuic', 'wireguard', ' Hysteria2 ']) {
      assert.deepEqual(
        toPoolCandidate(node('u', { type })),
        { name: 'u', domain: 'u.example.com', transport: 'udp' },
        type
      )
    }
  })

  it('refuses nodes that cannot be copied on their own', () => {
    const unusable: Json[] = [
      { type: 'ss', server: 's.example.com' },
      node(''),
      node(' padded '),
      node('x', { type: undefined }),
      node('x', { type: '  ' }),
      node('x', { server: undefined }),
      node('x', { server: '   ' }),
      node('x', { 'dialer-proxy': 'relay' }),
      { ...node('x'), name: 5 }
    ]
    for (const proxy of unusable) {
      assert.equal(toPoolCandidate(proxy), undefined, JSON.stringify(proxy))
    }
    assert.ok(toPoolCandidate(node('x', { 'dialer-proxy': '  ' })), 'a blank dialer is no chain')
  })
})

describe('selectPoolCatalog', () => {
  it('keeps non-blocked static-IP subscription nodes of all protocols, excluding HK/RU and dynamic-IP nodes', () => {
    const entries = selectPoolCatalog([
      node('a'),
      node('🇭🇰 香港 01'),
      node('🇯🇵 俄罗斯 B75 | 日本隧道 | 2x'),
      node('🇯🇵 日本 I0 | AWS、IPv6、动态IP | 2x'),
      node('🇺🇸 US-01 Dynamic IP'),
      node('hy2', { type: 'hysteria2' }),
      null,
      'text',
      node('b', { type: 'anytls' }),
      node('🇭🇰 台湾 V3 | 深港隧道'),
      node('a', { server: 'dup.example.net' }),
      node('c', { 'dialer-proxy': 'a' })
    ])

    assert.equal(isCursorBlockedNodeName('🇭🇰 香港 01'), true)
    assert.equal(isCursorBlockedNodeName('Russia-01'), true)
    assert.equal(isCursorBlockedNodeName('🇭🇰 台湾 V3 | 深港隧道'), false)
    assert.equal(isDynamicIpNodeName('🇯🇵 日本 I0 | AWS、IPv6、动态IP | 2x'), true)
    assert.equal(isDynamicIpNodeName('🇺🇸 US-01 Dynamic IP'), true)
    assert.equal(isDynamicIpNodeName('🇯🇵 日本 I1 | AI、Netflix(JP) | 3x'), false)
    assert.deepEqual(
      entries.map((entry) => entry.candidate.name),
      ['a', 'hy2', 'b', '🇭🇰 台湾 V3 | 深港隧道']
    )
    assert.equal(entries[0].record.server, 'a.example.com', 'the first definition wins')
  })
})

describe('planPoolAdmissions', () => {
  const ranked = [
    candidate('tw-1', 'alpha.com'),
    candidate('tw-2', 'alpha.com'),
    candidate('tw-3', 'beta.com'),
    candidate('kr-1', 'gamma.com'),
    candidate('jp-1', 'delta.com')
  ]
  const plan = (
    members: PoolCandidate[],
    options: { excluded?: string[]; relaxDomain?: boolean } = {}
  ): string[] =>
    planPoolAdmissions({
      ranked,
      members,
      excluded: new Set(options.excluded ?? []),
      relaxDomain: options.relaxDomain ?? false
    })

  it('follows the exact stability ranking without region reordering', () => {
    assert.deepEqual(plan([]), ['tw-1', 'tw-2', 'tw-3', 'kr-1', 'jp-1'])
  })

  it('skips members, excluded nodes and, unless relaxed, nodes of a failure domain already in the pool while preserving order', () => {
    const members = [candidate('tw-1', 'alpha.com')]

    assert.deepEqual(plan(members, { excluded: ['kr-1'] }), ['tw-3', 'jp-1'])
    assert.deepEqual(plan(members, { relaxDomain: true }), ['tw-2', 'tw-3', 'kr-1', 'jp-1'])
  })

  it('never plans more candidates than one walk may test', () => {
    const many = Array.from({ length: CURSOR_POOL_MAX_CANDIDATES + 5 }, (_, index) =>
      candidate(`n${index}`, `d${index}.com`)
    )

    const planned = planPoolAdmissions({
      ranked: many,
      members: [],
      excluded: new Set(),
      relaxDomain: false
    })

    assert.equal(planned.length, CURSOR_POOL_MAX_CANDIDATES)
  })

  it('deduplicates different subdomains that resolve to the same real IP /24 (and overlapping multi-A sets)', () => {
    const resolved = new Map<string, readonly string[]>([
      ['tw02.example.com', ['203.0.113.0/24']],
      ['jp02.example.com', ['203.0.113.0/24', '198.51.100.0/24']],
      ['sg01.example.com', ['192.0.2.0/24']]
    ])
    const tw02 = applyResolvedDomains(
      candidate('台湾 02', 'tw02.example.com'),
      'tw02.example.com',
      resolved
    )
    const jp02 = applyResolvedDomains(
      candidate('日本 02', 'jp02.example.com'),
      'jp02.example.com',
      resolved
    )
    const sg01 = applyResolvedDomains(
      candidate('新加坡 01', 'sg01.example.com'),
      'sg01.example.com',
      resolved
    )

    assert.deepEqual(
      planPoolAdmissions({
        ranked: [tw02, jp02, sg01],
        members: [tw02],
        excluded: new Set(),
        relaxDomain: false
      }),
      ['新加坡 01'],
      'jp02 shares 203.0.113.0/24 with tw02 despite having a different subdomain'
    )
  })

  it('caps UDP/QUIC admissions orthogonally from relaxDomain and only unlocks UDP when relaxUdp is explicitly enabled', () => {
    assert.equal(MAX_UDP_POOL_SEATS, 1)
    assert.equal(CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT, CURSOR_POOL_MAX_CANDIDATES * 2)
    const udp1: PoolCandidate = { name: 'hy2-1', domain: 'u1.com', transport: 'udp' }
    const udp2: PoolCandidate = { name: 'hy2-2', domain: 'u2.com', transport: 'udp' }
    const udp3: PoolCandidate = { name: 'hy2-3', domain: 'u3.com', transport: 'udp' }
    const tcp1: PoolCandidate = { name: 'tcp-1', domain: 't1.com', transport: 'tcp' }
    const tcp2: PoolCandidate = { name: 'tcp-2', domain: 't1.com', transport: 'tcp' }

    assert.equal(countUdpPoolMembers([udp1, tcp1, udp2]), 2)
    assert.equal(hasRemainingNonUdpCandidates([udp2, tcp1], [udp1], new Set()), true)
    assert.equal(hasRemainingNonUdpCandidates([udp2, tcp1], [udp1], new Set(['tcp-1'])), false)
    assert.equal(
      planPoolAdmissions({
        ranked: [tcp1],
        members: [],
        excluded: new Set(),
        relaxDomain: false,
        limit: 0
      }).length,
      0
    )

    assert.deepEqual(
      planPoolAdmissions({
        ranked: [udp1, udp2, udp3, tcp1, tcp2],
        members: [],
        excluded: new Set(),
        relaxDomain: false
      }),
      ['hy2-1', 'hy2-2', 'hy2-3', 'tcp-1', 'tcp-2'],
      'below UDP cap, UDP candidates keep their exact rank order'
    )

    assert.deepEqual(
      planPoolAdmissions({
        ranked: [udp1, udp2, udp3, tcp1, tcp2],
        members: [udp1],
        excluded: new Set(),
        relaxDomain: false
      }),
      ['tcp-1', 'tcp-2'],
      'at UDP cap, strict pass skips additional UDP nodes so TCP seats are guaranteed'
    )

    assert.deepEqual(
      planPoolAdmissions({
        ranked: [udp2, udp3, tcp2],
        members: [udp1, tcp1],
        excluded: new Set(),
        relaxDomain: true
      }),
      ['tcp-2'],
      'relaxDomain alone unlocks same-domain TCP without bypassing MAX_UDP_POOL_SEATS'
    )

    assert.deepEqual(
      planPoolAdmissions({
        ranked: [udp1, udp2, udp3],
        members: [udp1],
        excluded: new Set(),
        relaxDomain: true,
        relaxUdp: false
      }),
      [],
      'relaxDomain without relaxUdp must never admit extra UDP nodes'
    )

    assert.deepEqual(
      planPoolAdmissions({
        ranked: [udp1, udp2, udp3],
        members: [udp1],
        excluded: new Set(),
        relaxDomain: true,
        relaxUdp: true
      }),
      ['hy2-2', 'hy2-3'],
      'explicit relaxUdp pass falls back to UDP so UDP-only subscriptions never leave empty seats'
    )
  })
})

describe('walkCursorPoolCandidates', () => {
  const fastThroughput = async (): Promise<CursorThroughputOutcome> => ({
    kind: 'measured',
    kbps: 420.4
  })

  it('admits the first candidate passing two reachability probes and the throughput floor, rejecting slow nodes', async () => {
    const reachCalls: string[] = []
    const bwCalls: string[] = []
    const reachScript: Record<string, CursorProbeOutcome[]> = {
      dead: [{ kind: 'failed' }],
      flaky: [{ kind: 'ok', delayMs: 90 }, { kind: 'failed' }],
      slow: [
        { kind: 'ok', delayMs: 310 },
        { kind: 'ok', delayMs: 320 }
      ],
      solid: [
        { kind: 'ok', delayMs: 62.4 },
        { kind: 'ok', delayMs: 58.6 }
      ]
    }
    const bwScript: Record<string, CursorThroughputOutcome> = {
      slow: { kind: 'measured', kbps: CURSOR_POOL_MIN_THROUGHPUT_KBPS - 10 },
      solid: { kind: 'measured', kbps: 420.4 }
    }

    const outcome = await walkCursorPoolCandidates(
      ['dead', 'flaky', 'slow', 'solid'],
      async (name) => {
        reachCalls.push(name)
        return reachScript[name].shift() ?? { kind: 'failed' }
      },
      async (name) => {
        bwCalls.push(name)
        return bwScript[name] ?? { kind: 'failed' }
      }
    )

    assert.deepEqual(outcome, {
      kind: 'passed',
      node: 'solid',
      detail: 'api2.cursor.sh 62ms / 59ms, 420 KB/s',
      rejected: ['dead', 'flaky', 'slow'],
      deferred: []
    })
    assert.deepEqual(reachCalls, ['dead', 'flaky', 'flaky', 'slow', 'slow', 'solid', 'solid'])
    assert.deepEqual(bwCalls, ['slow', 'solid'])
  })

  it('aborts as unverified on controller or throughput channel unavailability without blaming remaining candidates', async () => {
    const calls: string[] = []
    const outcome = await walkCursorPoolCandidates(
      ['a', 'b', 'c'],
      async (name) => {
        calls.push(name)
        if (name === 'a') {
          return { kind: 'failed' }
        }
        return { kind: 'unavailable', reason: 'ECONNREFUSED' }
      },
      fastThroughput
    )

    assert.deepEqual(outcome, {
      kind: 'unverified',
      reason: 'ECONNREFUSED',
      rejected: ['a'],
      deferred: []
    })
    assert.deepEqual(calls, ['a', 'b'])

    const bwDown = await walkCursorPoolCandidates(
      ['a', 'b'],
      async () => ({ kind: 'ok', delayMs: 50 }),
      async () => ({ kind: 'unavailable', reason: 'listener down' })
    )
    assert.deepEqual(bwDown, {
      kind: 'unverified',
      reason: 'listener down',
      rejected: [],
      deferred: []
    })
  })

  it('aborts as unverified after consecutive unmeasured throughput failures to avoid blaming healthy nodes', async () => {
    const candidates = Array.from(
      { length: CURSOR_POOL_MAX_UNMEASURED_FAILURES + 2 },
      (_, i) => `n${i}`
    )
    const outcome = await walkCursorPoolCandidates(
      candidates,
      async () => ({ kind: 'ok', delayMs: 50 }),
      async () => ({ kind: 'failed' })
    )

    assert.deepEqual(outcome, {
      kind: 'unverified',
      reason: 'throughput probe failed consecutively',
      rejected: candidates.slice(0, CURSOR_POOL_MAX_UNMEASURED_FAILURES - 1),
      deferred: []
    })
  })

  it('returns exhausted with every rejected candidate when none passes', async () => {
    const outcome = await walkCursorPoolCandidates(
      ['a', 'b'],
      async () => ({ kind: 'failed' }),
      fastThroughput
    )

    assert.deepEqual(outcome, { kind: 'exhausted', rejected: ['a', 'b'], deferred: [] })
  })

  it('defers persistently slow nodes without running throughput probes while allowing cold-handshake spikes', async () => {
    const bwCalls: string[] = []
    const slowLogs: string[] = []
    const script: Record<string, CursorProbeOutcome[]> = {
      'us-slow': [
        { kind: 'ok', delayMs: 907 },
        { kind: 'ok', delayMs: 1029 }
      ],
      'jp-cold-spike': [
        { kind: 'ok', delayMs: 948 },
        { kind: 'ok', delayMs: 366 }
      ]
    }
    const outcome = await walkCursorPoolCandidates(
      ['us-slow', 'jp-cold-spike'],
      async (name) => script[name].shift() ?? { kind: 'failed' },
      async (name) => {
        bwCalls.push(name)
        return { kind: 'measured', kbps: 400 }
      },
      {
        maxDelayMs: 800,
        onSlowDeferred: (name, delays) => {
          slowLogs.push(`${name}:${delays.join('/')}`)
        }
      }
    )

    assert.deepEqual(outcome, {
      kind: 'passed',
      node: 'jp-cold-spike',
      detail: 'api2.cursor.sh 948ms / 366ms, 400 KB/s',
      rejected: [],
      deferred: [{ node: 'us-slow', minDelayMs: 907 }]
    })
    assert.deepEqual(bwCalls, ['jp-cold-spike'], 'deferred slow node must skip throughput probe')
    assert.deepEqual(slowLogs, ['us-slow:907/1029'])
  })
})

describe('resolveStablePoolMembers', () => {
  const state: PoolState = {
    version: POOL_STATE_VERSION,
    profileId: 'p1',
    members: [
      { name: 'b', deadStrikes: 0 },
      { name: 'gone', deadStrikes: 0 },
      { name: 'a', deadStrikes: 0 }
    ],
    retiredAtMs: {}
  }
  const proxies = [node('a'), node('b'), node('c')]

  it('returns the records of the members still in the subscription, in pool order', () => {
    assert.deepEqual(
      resolveStablePoolMembers(state, 'p1', proxies).map((record) => record.name),
      ['b', 'a']
    )
  })

  it('returns nothing without a pool or for a pool that belongs to another subscription', () => {
    assert.deepEqual(resolveStablePoolMembers(undefined, 'p1', proxies), [])
    assert.deepEqual(resolveStablePoolMembers(state, 'other', proxies), [])
    assert.deepEqual(resolveStablePoolMembers(state, undefined, proxies), [])
  })
})

describe('pool node names', () => {
  it('round-trips and rejects names that are not pool nodes', () => {
    assert.equal(originalNodeNameOf(poolNodeNameOf('日本 01')), '日本 01')
    assert.equal(originalNodeNameOf('日本 01'), undefined)
  })
})

describe('injectCursorStablePool', () => {
  const members = [node('日本 01'), node('台湾 01', { type: 'hysteria2' })]

  it('adds inline copies and converts the Cursor group in-place into a select pool group', () => {
    const profile = profileWith(['DIRECT', '手动备用', 'Sparkle-日本', 'Sparkle-台湾', '自动选择'])

    const names = injectCursorStablePool(profile, members)

    assert.deepEqual(names, [poolNodeNameOf('日本 01'), poolNodeNameOf('台湾 01')])
    assert.deepEqual(
      (profile.proxies as unknown as Json[]).map((proxy) => proxy.name),
      names
    )
    assert.equal((profile.proxies as unknown as Json[])[1].type, 'hysteria2')
    const cursor = groupsOf(profile).find((group) => group.name === CURSOR_DEDICATED_GROUP_NAME)
    assert.deepEqual(cursor, {
      name: CURSOR_DEDICATED_GROUP_NAME,
      type: 'select',
      proxies: [...names, '手动备用']
    })
    assert.equal(
      groupsOf(profile).length,
      2,
      'merged in-place without adding a second Cursor group'
    )
  })

  it('appends to nodes the profile already carries inline', () => {
    const profile = profileWith(['DIRECT'], { proxies: [node('existing')] })

    injectCursorStablePool(profile, members)

    assert.deepEqual(
      (profile.proxies as unknown as Json[]).map((proxy) => proxy.name),
      ['existing', poolNodeNameOf('日本 01'), poolNodeNameOf('台湾 01')]
    )
  })

  it('copies deeply, so later edits of the profile do not reach the subscription records', () => {
    const source = node('a', { 'ws-opts': { path: '/ws' } })
    const profile = profileWith(['DIRECT'])

    injectCursorStablePool(profile, [source])
    ;((profile.proxies as unknown as Json[])[0]['ws-opts'] as Json).path = '/changed'

    assert.deepEqual(source['ws-opts'], { path: '/ws' })
  })

  it('does nothing without members, without a Cursor group, or when the Cursor group already carries pool copies', () => {
    const untouched = (profile: MihomoConfig): string => JSON.stringify(profile)

    const noMembers = profileWith(['DIRECT'])
    const before = untouched(noMembers)
    assert.deepEqual(injectCursorStablePool(noMembers, []), [])
    assert.equal(untouched(noMembers), before)

    const noCursor = {
      'proxy-groups': [{ name: 'other', type: 'select' }]
    } as unknown as MihomoConfig
    assert.deepEqual(injectCursorStablePool(noCursor, members), [])
    assert.equal(noCursor.proxies, undefined)

    const alreadyMerged = profileWith([poolNodeNameOf('日本 01')])
    assert.deepEqual(injectCursorStablePool(alreadyMerged, members), [])
    assert.equal(alreadyMerged.proxies, undefined)
    assert.deepEqual(groupsOf(alreadyMerged)[0].proxies, [poolNodeNameOf('日本 01')])
  })

  it('works on a profile without any proxy-groups', () => {
    assert.deepEqual(injectCursorStablePool({} as unknown as MihomoConfig, members), [])
  })

  it('uses 6-seat pool capacity with 1:1 disjoint hot-standby staggered select order across all 3 Cursor groups', () => {
    assert.equal(CURSOR_STABLE_POOL_SIZE, 6)
    const six = [node('A'), node('B'), node('C'), node('D'), node('E'), node('F')]
    const [pA, pB, pC, pD, pE, pF] = six.map((n) => poolNodeNameOf(String(n.name)))

    assert.deepEqual(buildGroupFallbackOrder([pA, pB, pC, pD, pE, pF], 0), [pA, pD, pE, pF, pB, pC])
    assert.deepEqual(buildGroupFallbackOrder([pA, pB, pC, pD, pE, pF], 1), [pB, pE, pF, pD, pC, pA])
    assert.deepEqual(buildGroupFallbackOrder([pA, pB, pC, pD, pE, pF], 2), [pC, pF, pD, pE, pA, pB])
    assert.deepEqual(buildGroupFallbackOrder([pA, pB, pC, pD, pE], 0), [pA, pD, pE, pB, pC])
    assert.deepEqual(buildGroupFallbackOrder([pA, pB, pC, pD], 0), [pA, pD, pB, pC])
    assert.deepEqual(buildGroupFallbackOrder([pA, pB, pC], 1), [pB, pC, pA])

    const profile = {
      'proxy-groups': [
        { name: CURSOR_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] },
        { name: CURSOR_LATEST_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] },
        { name: CURSOR_3_DEDICATED_GROUP_NAME, type: 'select', proxies: ['DIRECT'] }
      ]
    } as unknown as MihomoConfig

    const injected = injectCursorStablePool(profile, six)
    assert.deepEqual(injected, [pA, pB, pC, pD, pE, pF])
    assert.equal((profile.proxies as unknown as Json[]).length, 6)

    const mainGroup = groupsOf(profile).find((g) => g.name === CURSOR_DEDICATED_GROUP_NAME)
    const latestGroup = groupsOf(profile).find((g) => g.name === CURSOR_LATEST_DEDICATED_GROUP_NAME)
    const thirdGroup = groupsOf(profile).find((g) => g.name === CURSOR_3_DEDICATED_GROUP_NAME)

    assert.equal(mainGroup?.type, 'select')
    assert.deepEqual(mainGroup?.proxies, [pA, pD, pE, pF, pB, pC])
    assert.equal(latestGroup?.type, 'select')
    assert.deepEqual(latestGroup?.proxies, [pB, pE, pF, pD, pC, pA])
    assert.equal(thirdGroup?.type, 'select')
    assert.deepEqual(thirdGroup?.proxies, [pC, pF, pD, pE, pA, pB])
  })
})

describe('omitStablePoolNodes', () => {
  const members = [node('日本 01', { password: 'POOL-SECRET-1' })]

  it('removes the pool copies and their credentials but keeps the group that references them', () => {
    const profile = profileWith(['DIRECT'])
    injectCursorStablePool(profile, members)

    const shareable = omitStablePoolNodes(profile)

    assert.equal(shareable.proxies, undefined)
    assert.equal(JSON.stringify(shareable).includes('POOL-SECRET-1'), false)
    const cursor = groupsOf(shareable).find((group) => group.name === CURSOR_DEDICATED_GROUP_NAME)
    assert.deepEqual(cursor?.proxies, [poolNodeNameOf('日本 01')])
  })

  it('keeps nodes that are not pool copies', () => {
    const profile = profileWith(['DIRECT'], { proxies: [node('自带节点')] })
    injectCursorStablePool(profile, members)

    const shareable = omitStablePoolNodes(profile)

    assert.deepEqual(
      (shareable.proxies as unknown as Json[]).map((proxy) => proxy.name),
      ['自带节点']
    )
  })

  it('does not touch the config it is given', () => {
    const profile = profileWith(['DIRECT'])
    injectCursorStablePool(profile, members)
    const before = structuredClone(profile)

    omitStablePoolNodes(profile)

    assert.deepEqual(profile, before)
  })

  it('returns a config without pool copies unchanged', () => {
    const profile = profileWith(['DIRECT'], { proxies: [node('自带节点')] })

    assert.equal(omitStablePoolNodes(profile), profile)
    const providerOnly = profileWith(['DIRECT'])
    assert.equal(omitStablePoolNodes(providerOnly), providerOnly)
  })
})

describe('resolvePoolLiveness', () => {
  const [jp, tw] = [poolNodeNameOf('日本 01'), poolNodeNameOf('台湾 01')]
  const sample = (delay: number) => [{ time: '2026-12-15T12:00:00Z', delay }]

  it('reads each member’s kernel verdict by original name only when real probe history exists', () => {
    const liveness = resolvePoolLiveness({
      [CURSOR_DEDICATED_GROUP_NAME]: { all: [jp, tw], alive: true },
      [jp]: { alive: false, history: sample(0) },
      [tw]: { alive: true, history: sample(120) }
    })

    assert.deepEqual([...(liveness?.loaded ?? [])], ['日本 01', '台湾 01'])
    assert.deepEqual(
      [...(liveness?.observed ?? [])],
      [
        ['日本 01', false],
        ['台湾 01', true]
      ]
    )
  })

  it('keeps cold-started members (empty history) in loaded for reconciliation without marking them observed alive', () => {
    const liveness = resolvePoolLiveness({
      [CURSOR_DEDICATED_GROUP_NAME]: { all: [jp, tw], alive: true },
      [jp]: { alive: true, history: [] },
      [tw]: { alive: true, history: sample(150) }
    })

    assert.deepEqual([...(liveness?.loaded ?? [])], ['日本 01', '台湾 01'])
    assert.deepEqual([...(liveness?.observed ?? [])], [['台湾 01', true]])
  })

  it('skips non-pool members and members without a boolean kernel verdict', () => {
    const liveness = resolvePoolLiveness({
      [CURSOR_DEDICATED_GROUP_NAME]: { all: [jp, tw, '手动备用'] },
      [jp]: { alive: true, history: sample(90) },
      手动备用: { alive: true, history: sample(50) }
    })

    assert.deepEqual([...(liveness?.loaded ?? [])], ['日本 01'])
    assert.deepEqual([...(liveness?.observed ?? [])], [['日本 01', true]])
  })

  it('reports nothing while the Cursor group has no pool copies in the kernel', () => {
    assert.equal(resolvePoolLiveness({}), undefined)
    assert.equal(resolvePoolLiveness({ [CURSOR_DEDICATED_GROUP_NAME]: { alive: true } }), undefined)
    assert.equal(
      resolvePoolLiveness({ [CURSOR_DEDICATED_GROUP_NAME]: { all: ['DIRECT', 'Sparkle-日本'] } }),
      undefined
    )
  })
})
