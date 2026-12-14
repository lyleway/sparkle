import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_DELAY_TEST_URL,
  CURSOR_STABLE_POOL_GROUP_NAME
} from './cursorProxyGroup'
import {
  CURSOR_POOL_MAX_CANDIDATES,
  failureDomainOf,
  injectCursorStablePool,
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
  type PoolCandidate
} from './cursorStablePoolCore'
import type { PoolState } from './cursorStablePoolState'

type Json = Record<string, unknown>

const node = (name: string, extra: Json = {}): Json => ({
  name,
  type: 'trojan',
  server: `${name}.example.com`,
  port: 443,
  password: 'x',
  ...extra
})

const candidate = (
  name: string,
  domain: string,
  transport: PoolCandidate['transport'] = 'tcp',
  region = ''
): PoolCandidate => ({ name, domain, transport, region })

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

  it('groups hostnames by their last two labels, ignoring case', () => {
    assert.equal(failureDomainOf('JP1.Edge.Example.com'), 'example.com')
    assert.equal(failureDomainOf('jp2.example.com'), 'example.com')
    assert.equal(failureDomainOf('localhost'), 'localhost')
  })
})

describe('toPoolCandidate', () => {
  it('models TCP-family and UDP-family nodes and extracts region tags', () => {
    assert.deepEqual(toPoolCandidate(node('🇹🇼 台湾 V1')), {
      name: '🇹🇼 台湾 V1',
      domain: 'example.com',
      transport: 'tcp',
      region: '台湾'
    })
    assert.deepEqual(toPoolCandidate(node('a')), {
      name: 'a',
      domain: 'example.com',
      transport: 'tcp',
      region: ''
    })
    for (const type of ['hysteria', 'hysteria2', 'tuic', 'wireguard', ' Hysteria2 ']) {
      assert.equal(toPoolCandidate(node('u', { type }))?.transport, 'udp', type)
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
  it('keeps TCP commercial nodes only when available, once per name, in subscription order', () => {
    const entries = selectPoolCatalog([
      node('a'),
      node('KR-VPS-Reality'),
      node('hy2', { type: 'hysteria2' }),
      null,
      'text',
      node('b', { type: 'anytls' }),
      node('a', { server: 'dup.example.net' }),
      node('c', { 'dialer-proxy': 'a' })
    ])

    assert.deepEqual(
      entries.map((entry) => entry.candidate.name),
      ['a', 'b']
    )
    assert.equal(entries[0].record.server, 'a.example.com', 'the first definition wins')
  })

  it('falls back to UDP nodes only when the subscription has no TCP commercial nodes at all', () => {
    const entries = selectPoolCatalog([
      node('u1', { type: 'hysteria2' }),
      node('u2', { type: 'tuic' })
    ])

    assert.deepEqual(
      entries.map((entry) => entry.candidate.name),
      ['u1', 'u2']
    )
  })
})

describe('planPoolAdmissions', () => {
  const ranked = [
    candidate('tw-1', 'alpha.com', 'tcp', '台湾'),
    candidate('tw-2', 'alpha.com', 'tcp', '台湾'),
    candidate('tw-3', 'beta.com', 'tcp', '台湾'),
    candidate('kr-1', 'gamma.com', 'tcp', '韩国'),
    candidate('jp-1', 'delta.com', 'tcp', '日本')
  ]
  const plan = (
    members: PoolCandidate[],
    options: { excluded?: string[]; relaxDomain?: boolean; proven?: string[] } = {}
  ): string[] =>
    planPoolAdmissions({
      ranked,
      members,
      excluded: new Set(options.excluded ?? []),
      relaxDomain: options.relaxDomain ?? false,
      proven: options.proven ? new Set(options.proven) : undefined
    })

  it('follows the ranking while the pool is empty', () => {
    assert.deepEqual(plan([]), ['tw-1', 'tw-2', 'tw-3', 'kr-1', 'jp-1'])
  })

  it('skips members, excluded nodes and, unless relaxed, nodes of a failure domain already in the pool', () => {
    const members = [candidate('tw-1', 'alpha.com', 'tcp', '台湾')]

    assert.deepEqual(plan(members, { excluded: ['kr-1'] }), ['jp-1', 'tw-3'])
    assert.deepEqual(plan(members, { relaxDomain: true }), ['kr-1', 'jp-1', 'tw-2', 'tw-3'])
  })

  it('prefers new regions within each evidence tier without letting unknown nodes overtake proven ones', () => {
    const members = [candidate('tw-1', 'alpha.com', 'tcp', '台湾')]

    assert.deepEqual(plan(members, { proven: ['tw-3'] }), ['tw-3', 'kr-1', 'jp-1'])
    assert.deepEqual(plan(members, { proven: ['tw-3', 'kr-1'] }), ['kr-1', 'tw-3', 'jp-1'])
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
})

describe('walkCursorPoolCandidates', () => {
  it('admits the first candidate that passes two consecutive probes and skips failed ones immediately', async () => {
    const calls: string[] = []
    const script: Record<string, CursorProbeOutcome[]> = {
      dead: [{ kind: 'failed' }],
      flaky: [{ kind: 'ok', delayMs: 90 }, { kind: 'failed' }],
      solid: [
        { kind: 'ok', delayMs: 62.4 },
        { kind: 'ok', delayMs: 58.6 }
      ]
    }

    const outcome = await walkCursorPoolCandidates(['dead', 'flaky', 'solid'], async (name) => {
      calls.push(name)
      return script[name].shift() ?? { kind: 'failed' }
    })

    assert.deepEqual(outcome, {
      kind: 'passed',
      node: 'solid',
      detail: 'api2.cursor.sh 62ms / 59ms',
      rejected: ['dead', 'flaky']
    })
    assert.deepEqual(calls, ['dead', 'flaky', 'flaky', 'solid', 'solid'])
  })

  it('aborts as unverified on controller unavailability without blaming remaining candidates', async () => {
    const calls: string[] = []
    const outcome = await walkCursorPoolCandidates(['a', 'b', 'c'], async (name) => {
      calls.push(name)
      if (name === 'a') {
        return { kind: 'failed' }
      }
      return { kind: 'unavailable', reason: 'ECONNREFUSED' }
    })

    assert.deepEqual(outcome, {
      kind: 'unverified',
      reason: 'ECONNREFUSED',
      rejected: ['a']
    })
    assert.deepEqual(calls, ['a', 'b'])
  })

  it('returns exhausted with every rejected candidate when none passes', async () => {
    const outcome = await walkCursorPoolCandidates(['a', 'b'], async () => ({ kind: 'failed' }))

    assert.deepEqual(outcome, { kind: 'exhausted', rejected: ['a', 'b'] })
  })
})

describe('resolveStablePoolMembers', () => {
  const state: PoolState = {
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

  it('adds inline copies, a fallback pool group, and makes the pool the Cursor group default', () => {
    const profile = profileWith([
      'DIRECT',
      'KR-VPS-Reality',
      'Sparkle-日本',
      'Sparkle-台湾',
      '自动选择'
    ])

    const names = injectCursorStablePool(profile, members)

    assert.deepEqual(names, [poolNodeNameOf('日本 01'), poolNodeNameOf('台湾 01')])
    assert.deepEqual(
      (profile.proxies as unknown as Json[]).map((proxy) => proxy.name),
      names
    )
    assert.equal((profile.proxies as unknown as Json[])[1].type, 'hysteria2')
    const pool = groupsOf(profile).find((group) => group.name === CURSOR_STABLE_POOL_GROUP_NAME)
    assert.deepEqual(pool, {
      name: CURSOR_STABLE_POOL_GROUP_NAME,
      type: 'fallback',
      proxies: names,
      url: CURSOR_DELAY_TEST_URL,
      interval: 15,
      timeout: 5000,
      lazy: false
    })
    const cursor = groupsOf(profile).find((group) => group.name === CURSOR_DEDICATED_GROUP_NAME)
    assert.deepEqual(cursor?.proxies, [CURSOR_STABLE_POOL_GROUP_NAME, 'DIRECT', 'KR-VPS-Reality'])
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

  it('does nothing without members, without a Cursor group, or when the pool group already exists', () => {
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

    const hasPool = profileWith(['DIRECT'])
    groupsOf(hasPool).push({ name: CURSOR_STABLE_POOL_GROUP_NAME, type: 'select' })
    assert.deepEqual(injectCursorStablePool(hasPool, members), [])
    assert.equal(hasPool.proxies, undefined)
    assert.deepEqual(groupsOf(hasPool)[0].proxies, ['DIRECT'])
  })

  it('works on a profile without any proxy-groups', () => {
    assert.deepEqual(injectCursorStablePool({} as unknown as MihomoConfig, members), [])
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
    const pool = groupsOf(shareable).find((group) => group.name === CURSOR_STABLE_POOL_GROUP_NAME)
    assert.deepEqual(pool?.proxies, [poolNodeNameOf('日本 01')])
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

  it('reads the active member and each member’s kernel verdict by original name', () => {
    const liveness = resolvePoolLiveness({
      [CURSOR_STABLE_POOL_GROUP_NAME]: { all: [jp, tw], now: tw, alive: true },
      [jp]: { alive: false },
      [tw]: { alive: true }
    })

    assert.equal(liveness?.active, '台湾 01')
    assert.deepEqual(
      [...(liveness?.observed ?? [])],
      [
        ['日本 01', false],
        ['台湾 01', true]
      ]
    )
  })

  it('has no active member when the group reports none, and skips members the kernel cannot judge', () => {
    const liveness = resolvePoolLiveness({
      [CURSOR_STABLE_POOL_GROUP_NAME]: { all: [jp, tw, 'DIRECT'], now: '' },
      [jp]: { alive: true },
      DIRECT: { alive: true }
    })

    assert.equal(liveness?.active, undefined)
    assert.deepEqual([...(liveness?.observed ?? [])], [['日本 01', true]])
  })

  it('reports no active member when every member is dead even if fallback still reports now', () => {
    const liveness = resolvePoolLiveness({
      [CURSOR_STABLE_POOL_GROUP_NAME]: { all: [jp, tw], now: jp, alive: false },
      [jp]: { alive: false },
      [tw]: { alive: false }
    })

    assert.equal(liveness?.active, undefined)
    assert.deepEqual(
      [...(liveness?.observed ?? [])],
      [
        ['日本 01', false],
        ['台湾 01', false]
      ]
    )
  })

  it('reports nothing while the pool group is not in the kernel', () => {
    assert.equal(resolvePoolLiveness({}), undefined)
    assert.equal(
      resolvePoolLiveness({ [CURSOR_STABLE_POOL_GROUP_NAME]: { alive: true } }),
      undefined
    )
  })
})
