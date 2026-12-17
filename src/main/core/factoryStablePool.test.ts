import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { POOL_HEALTH_CHECK, poolNodeNameOf } from './cursorStablePoolCore'
import { POOL_STATE_VERSION } from './cursorStablePoolState'
import {
  GROUP,
  groupNames,
  groupOf,
  loadFactoryRig,
  proxy,
  subscription,
  type FactoryRig,
  type Json,
  type RigState
} from './factoryRig'

const poolOf = (names: string[], profileId = 'p1'): RigState['stablePool'] => ({
  version: POOL_STATE_VERSION,
  profileId,
  members: names.map((name) => ({ name, deadStrikes: 0 })),
  retiredAtMs: {}
})

const inlineNodeNames = (config: Json): string[] =>
  ((config.proxies as Array<{ name: string }> | undefined) ?? []).map(({ name }) => name)

describe('factory: Cursor stable pool', () => {
  let rig: FactoryRig
  let state: RigState

  before(async () => {
    rig = await loadFactoryRig()
    state = rig.state
  })
  beforeEach(() => rig.reset())
  after(() => rig.dispose())

  it('leaves the Cursor group on its regional groups while no pool has been built', async () => {
    const config = await rig.generate()

    assert.equal(config.proxies, undefined, 'nodes still live in providers only')
    const cursor = groupOf(config, CURSOR_DEDICATED_GROUP_NAME)
    assert.equal(cursor?.type, 'select')
    assert.ok((cursor?.proxies as string[]).includes('Sparkle-台湾'))
  })

  it('merges one shared fallback pool across 3 staggered Cursor groups without duplicating inline proxies', async () => {
    state.profile = subscription({
      proxies: [proxy('日本 01'), proxy('台湾 01'), proxy('美国 01')]
    })
    state.stablePool = poolOf(['日本 01', '台湾 01', '美国 01'])

    const config = await rig.generate()

    const jp = poolNodeNameOf('日本 01')
    const tw = poolNodeNameOf('台湾 01')
    const us = poolNodeNameOf('美国 01')
    assert.deepEqual(inlineNodeNames(config), [jp, tw, us], 'pool proxies are defined only once')

    const primary = groupOf(config, CURSOR_DEDICATED_GROUP_NAME)
    const latest = groupOf(config, CURSOR_LATEST_DEDICATED_GROUP_NAME)
    const cursor3 = groupOf(config, CURSOR_3_DEDICATED_GROUP_NAME)
    assert.equal(primary?.type, 'fallback')
    assert.deepEqual(primary?.proxies, [jp, tw, us])
    assert.deepEqual(latest?.proxies, [tw, us, jp])
    assert.deepEqual(cursor3?.proxies, [us, jp, tw])
    assert.equal(primary?.lazy, false, 'probing must continue while Cursor is idle')
    assert.equal(primary?.interval, 30)
    assert.equal(latest?.interval, 37)
    assert.equal(cursor3?.interval, 43)
    assert.equal(primary?.timeout, POOL_HEALTH_CHECK.timeout)
    assert.equal(
      groupNames(config).filter((name) => name.includes('Cursor')).length,
      3,
      'exactly three staggered Cursor groups exist'
    )
  })

  it('removes DIRECT and auto-switching groups from the merged fallback Cursor group', async () => {
    state.stablePool = poolOf(['日本 01'])

    const members = groupOf(await rig.generate(), CURSOR_DEDICATED_GROUP_NAME)?.proxies as string[]

    assert.deepEqual(members, [poolNodeNameOf('日本 01')])
    for (const removed of ['DIRECT', '自动选择', 'Sparkle-台湾', 'Sparkle-日本']) {
      assert.equal(members.includes(removed), false, removed)
    }
  })

  it('copies the node as the subscription defines it, under the pool name', async () => {
    state.profile = subscription({
      proxies: [proxy('日本 01', { port: 8443 }), proxy('台湾 01')]
    })
    state.stablePool = poolOf(['日本 01'])

    const config = await rig.generate()

    const [copy] = config.proxies as Array<Record<string, unknown>>
    assert.equal(copy.name, poolNodeNameOf('日本 01'))
    assert.equal(copy.port, 8443)
    assert.equal(copy.server, '日本 01.example.com')
  })

  it('skips members that have left the subscription and ignores a pool built for another one', async () => {
    state.stablePool = poolOf(['日本 01', '已下架节点'])
    assert.deepEqual(inlineNodeNames(await rig.generate()), [poolNodeNameOf('日本 01')])

    state.stablePool = poolOf(['日本 01'], 'another-profile')
    const config = await rig.generate()
    assert.equal(groupOf(config, CURSOR_DEDICATED_GROUP_NAME)?.type, 'select')
    assert.equal(config.proxies, undefined)
  })

  it('does not build a pool when Cursor optimisation is off', async () => {
    state.appConfig = { cursorBidiOptimize: false }
    state.stablePool = poolOf(['日本 01'])

    const config = await rig.generate()

    assert.equal(groupOf(config, CURSOR_DEDICATED_GROUP_NAME)?.type, 'select')
    assert.equal(config.proxies, undefined)
  })

  it('keeps the rest of the configuration free of pool traffic rules and dangling references', async () => {
    state.stablePool = poolOf(['日本 01'])

    const config = await rig.generate()

    const known = new Set([...groupNames(config), ...inlineNodeNames(config), 'DIRECT', 'REJECT'])
    for (const group of config['proxy-groups'] as Array<{ proxies?: string[] }>) {
      for (const member of group.proxies ?? []) {
        assert.ok(known.has(member), `dangling member ${member}`)
      }
    }
    assert.ok(
      state.logs.every((line) => !line.includes('dropped unknown group members')),
      'the inline pool nodes are known targets, not strays to drop'
    )
    assert.ok(groupNames(config).includes(GROUP))
  })
})
