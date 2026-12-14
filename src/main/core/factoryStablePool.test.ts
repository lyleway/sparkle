import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'
import { CURSOR_DEDICATED_GROUP_NAME, CURSOR_STABLE_POOL_GROUP_NAME } from './cursorProxyGroup'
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

    assert.equal(groupOf(config, CURSOR_STABLE_POOL_GROUP_NAME), undefined)
    assert.equal(config.proxies, undefined, 'nodes still live in providers only')
    const members = groupOf(config, CURSOR_DEDICATED_GROUP_NAME)?.proxies as string[]
    assert.ok(members.includes('Sparkle-台湾'))
  })

  it('serves the Cursor group from a fallback pool of inline copies of the admitted nodes', async () => {
    state.stablePool = poolOf(['日本 01', '台湾 01'])

    const config = await rig.generate()

    assert.deepEqual(inlineNodeNames(config), [
      poolNodeNameOf('日本 01'),
      poolNodeNameOf('台湾 01')
    ])
    const pool = groupOf(config, CURSOR_STABLE_POOL_GROUP_NAME)
    assert.equal(pool?.type, 'fallback')
    assert.deepEqual(pool?.proxies, [poolNodeNameOf('日本 01'), poolNodeNameOf('台湾 01')])
    assert.equal(pool?.lazy, false, 'probing must continue while Cursor is idle')
    assert.equal(pool?.interval, POOL_HEALTH_CHECK.interval)
    assert.equal(pool?.timeout, POOL_HEALTH_CHECK.timeout)
    const names = groupNames(config)
    assert.equal(
      names.indexOf(CURSOR_STABLE_POOL_GROUP_NAME),
      names.indexOf(CURSOR_DEDICATED_GROUP_NAME) + 1,
      'the pool is listed right after the Cursor group'
    )
  })

  it('makes the pool the Cursor group default and removes the members that switch nodes by themselves', async () => {
    state.stablePool = poolOf(['日本 01'])

    const members = groupOf(await rig.generate(), CURSOR_DEDICATED_GROUP_NAME)?.proxies as string[]

    assert.equal(members[0], CURSOR_STABLE_POOL_GROUP_NAME)
    assert.ok(members.includes('DIRECT'))
    for (const volatile of ['自动选择', 'Sparkle-台湾', 'Sparkle-日本']) {
      assert.equal(members.includes(volatile), false, volatile)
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
    assert.equal(groupOf(config, CURSOR_STABLE_POOL_GROUP_NAME), undefined)
    assert.equal(config.proxies, undefined)
  })

  it('does not build a pool when Cursor optimisation is off', async () => {
    state.appConfig = { cursorBidiOptimize: false }
    state.stablePool = poolOf(['日本 01'])

    const config = await rig.generate()

    assert.equal(groupOf(config, CURSOR_STABLE_POOL_GROUP_NAME), undefined)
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
