import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  AUTO_SELECT_GROUP_NAME,
  CURSOR_AUTO_SELECT_GROUP_NAME,
  STRIPE_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { HONG_KONG_FILTER_GROUP_NAME } from './customProxyGroups'
import {
  buildStripeDedicatedGroupMembers,
  ensureStripeDedicatedGroup,
  refreshStripeDedicatedGroupMembers
} from './stripeDedicatedGroup'

interface GroupRecord {
  name: string
  type?: string
  proxies?: string[]
}

function groupsOf(profile: MihomoConfig): GroupRecord[] {
  return (profile['proxy-groups'] as GroupRecord[] | undefined) ?? []
}

function stripeGroupOf(profile: MihomoConfig): GroupRecord | undefined {
  return groupsOf(profile).find((group) => group.name === STRIPE_DEDICATED_GROUP_NAME)
}

describe('stripeDedicatedGroup', () => {
  it('puts 自动选择 first and lists every Sparkle region group including Hong Kong, never unrelated groups', () => {
    const members = buildStripeDedicatedGroupMembers([
      { name: 'Sparkle-台湾' },
      { name: AUTO_SELECT_GROUP_NAME },
      { name: CURSOR_AUTO_SELECT_GROUP_NAME },
      { name: 'grok 专用' },
      { name: '🚀 节点选择' },
      { name: 'Sparkle-日本' },
      { name: HONG_KONG_FILTER_GROUP_NAME },
      { name: 'Sparkle-自动-Cursor' },
      { name: 'Sparkle-美国' }
    ])

    assert.deepEqual(members, [
      AUTO_SELECT_GROUP_NAME,
      'Sparkle-台湾',
      'Sparkle-日本',
      HONG_KONG_FILTER_GROUP_NAME,
      'Sparkle-美国'
    ])
  })

  it('uses DIRECT as a safe placeholder before any auto or region group has been built', () => {
    const profile = {
      'proxy-groups': [{ name: '主代理', type: 'select', proxies: ['SG-01'] }]
    } as unknown as MihomoConfig

    ensureStripeDedicatedGroup(profile)

    assert.deepEqual(stripeGroupOf(profile), {
      name: STRIPE_DEDICATED_GROUP_NAME,
      type: 'select',
      proxies: ['DIRECT']
    })
  })

  it('refreshes its members from the built auto-select and regional groups without duplicates', () => {
    const profile = {
      'proxy-groups': [
        { name: '主代理', type: 'select', proxies: ['SG-01'] },
        { name: 'Sparkle-台湾', type: 'url-test', proxies: ['TW-01'] },
        { name: 'Sparkle-日本', type: 'url-test', proxies: ['JP-01'] },
        { name: AUTO_SELECT_GROUP_NAME, type: 'fallback', proxies: ['SG-01'] },
        { name: HONG_KONG_FILTER_GROUP_NAME, type: 'url-test', proxies: ['HK-01'] }
      ]
    } as unknown as MihomoConfig

    ensureStripeDedicatedGroup(profile)
    refreshStripeDedicatedGroupMembers(profile)
    refreshStripeDedicatedGroupMembers(profile)

    assert.equal(
      groupsOf(profile).filter((group) => group.name === STRIPE_DEDICATED_GROUP_NAME).length,
      1
    )
    assert.deepEqual(stripeGroupOf(profile)?.proxies, [
      AUTO_SELECT_GROUP_NAME,
      'Sparkle-台湾',
      'Sparkle-日本',
      HONG_KONG_FILTER_GROUP_NAME
    ])
  })

  it('replaces a stale same-named group with the fresh select group', () => {
    const profile = {
      'proxy-groups': [
        {
          name: STRIPE_DEDICATED_GROUP_NAME,
          type: 'url-test',
          proxies: ['stale']
        },
        { name: AUTO_SELECT_GROUP_NAME, type: 'fallback', proxies: ['SG-01'] }
      ]
    } as unknown as MihomoConfig

    ensureStripeDedicatedGroup(profile)

    assert.equal(
      groupsOf(profile).filter((group) => group.name === STRIPE_DEDICATED_GROUP_NAME).length,
      1
    )
    assert.equal(stripeGroupOf(profile)?.type, 'select')
    assert.deepEqual(stripeGroupOf(profile)?.proxies, [AUTO_SELECT_GROUP_NAME])
  })

  it('falls back to DIRECT when there is still no auto or region group to pick', () => {
    const profile = {
      'proxy-groups': [{ name: STRIPE_DEDICATED_GROUP_NAME, type: 'select', proxies: ['旧成员'] }]
    } as unknown as MihomoConfig

    refreshStripeDedicatedGroupMembers(profile)

    assert.deepEqual(stripeGroupOf(profile)?.proxies, ['DIRECT'])
  })
})
