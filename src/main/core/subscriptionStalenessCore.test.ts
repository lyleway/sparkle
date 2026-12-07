import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { staleMergeSources, staleSubscription } from './subscriptionStalenessCore'
import { isRemoteProfileDue } from './profileUpdaterCore'
import { at, merged, remote } from './profileUpdaterRig'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOW = at(12, 11, 0)

const main = (overrides: Partial<ProfileItem> = {}): ProfileItem =>
  remote({ id: 'main', name: '主订阅', updated: NOW - HOUR, ...overrides })
const mobile = (overrides: Partial<ProfileItem> = {}): ProfileItem =>
  remote({ id: 'mobile', name: '移动订阅', updated: NOW - HOUR, ...overrides })

describe('staleSubscription', () => {
  it('names a daily subscription that has missed two schedules, and for how long', () => {
    const stale = staleSubscription(mobile({ updated: NOW - 6 * DAY - 3 * HOUR }), NOW)

    assert.deepEqual(stale, { name: '移动订阅', staleHours: 6 * 24 + 3 })
  })

  it('counts whole hours, rounding down', () => {
    const stale = staleSubscription(
      mobile({ updated: NOW - 3 * DAY - 5 * HOUR - 59 * 60_000 }),
      NOW
    )

    assert.equal(stale?.staleHours, 3 * 24 + 5)
  })

  it('stays quiet while a subscription has only missed one schedule, such as after a night of sleep', () => {
    assert.equal(staleSubscription(mobile({ updated: NOW - 2 * DAY + 1 }), NOW), undefined)
    assert.notEqual(staleSubscription(mobile({ updated: NOW - 2 * DAY }), NOW), undefined)
  })

  it('judges a subscription on an interval by that interval', () => {
    const hourly = { updateTime: undefined, interval: 60 }

    assert.equal(
      staleSubscription(mobile({ ...hourly, updated: NOW - 2 * HOUR + 1 }), NOW),
      undefined
    )
    assert.deepEqual(staleSubscription(mobile({ ...hourly, updated: NOW - 5 * HOUR }), NOW), {
      name: '移动订阅',
      staleHours: 5
    })
  })

  for (const [description, timing] of [
    ['never recorded', { updated: undefined }],
    ['recorded as zero', { updated: 0 }],
    ['dated in the future by a wrong clock', { updated: NOW + DAY }]
  ] as const) {
    it(`cannot tell how long ago a subscription was updated when its time is ${description}`, () => {
      assert.equal(staleSubscription(mobile(timing), NOW), undefined)
    })
  }

  // 与更新编排对账：编排不会自动更新的订阅，停更提示也不能点名，否则用户永远等不到它恢复。
  describe('names exactly the subscriptions that the updater would update automatically', () => {
    const ancient = at(1, 7, 0)

    for (const [description, overrides] of [
      ['a subscription on a daily schedule', {}],
      ['a subscription on an interval', { updateTime: undefined, interval: 60 }],
      ['a subscription with auto update turned off', { autoUpdate: false }],
      ['a subscription without an address', { url: undefined }],
      ['a subscription with no schedule at all', { updateTime: undefined, interval: undefined }],
      ['a local file', { type: 'local', url: undefined }]
    ] as const) {
      it(`for ${description}`, () => {
        const subscription = mobile({ ...overrides, updated: ancient })

        assert.equal(
          staleSubscription(subscription, NOW) !== undefined,
          isRemoteProfileDue(subscription, NOW)
        )
      })
    }
  })
})

describe('staleMergeSources', () => {
  function staleOf(items: readonly ProfileItem[]): ReturnType<typeof staleMergeSources> {
    return staleMergeSources(merged(), items, NOW)
  }

  it('names a source that has stopped updating, using the same rule as a single subscription', () => {
    const stale = staleOf([main(), mobile({ updated: NOW - 6 * DAY - 3 * HOUR })])

    assert.deepEqual(stale, [{ name: '移动订阅', staleHours: 6 * 24 + 3 }])
  })

  it('looks at the base and every source, each once, longest stale first', () => {
    // 默认的合并订阅以 main 为 base，来源列表里也有 main
    const stale = staleOf([main({ updated: NOW - 3 * DAY }), mobile({ updated: NOW - 9 * DAY })])

    assert.deepEqual(
      stale.map((source) => source.name),
      ['移动订阅', '主订阅']
    )
  })

  it('has nothing to say about a profile that is not a merge', () => {
    assert.deepEqual(staleMergeSources(main(), [main({ updated: NOW - 30 * DAY })], NOW), [])
  })

  it('ignores subscriptions that are not sources of this merge', () => {
    const outsider = remote({ id: 'other', name: '别的订阅', updated: NOW - 30 * DAY })

    assert.deepEqual(staleOf([main(), mobile(), outsider]), [])
  })

  it('skips a source that no longer exists instead of failing', () => {
    const spec = { base: 'main', sources: ['main', 'ghost'], regions: [], dedicatedRegions: [] }

    assert.deepEqual(staleMergeSources(merged({ merge: spec }), [main()], NOW), [])
  })
})
