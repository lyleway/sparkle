import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { staleMergeSources } from './mergeSourceStalenessCore'
import { isRemoteProfileDue } from './profileUpdaterCore'
import { at, merged, remote } from './profileUpdaterRig'

describe('staleMergeSources', () => {
  const HOUR = 60 * 60 * 1000
  const DAY = 24 * HOUR
  const NOW = at(12, 11, 0)

  const main = (overrides: Partial<ProfileItem> = {}): ProfileItem =>
    remote({ id: 'main', name: '主订阅', updated: NOW - HOUR, ...overrides })
  const mobile = (overrides: Partial<ProfileItem> = {}): ProfileItem =>
    remote({ id: 'mobile', name: '移动订阅', updated: NOW - HOUR, ...overrides })

  function staleOf(items: readonly ProfileItem[]): ReturnType<typeof staleMergeSources> {
    return staleMergeSources(merged(), items, NOW)
  }

  it('names a daily source that has missed two schedules, and for how long', () => {
    const stale = staleOf([main(), mobile({ updated: NOW - 6 * DAY - 3 * HOUR })])

    assert.deepEqual(stale, [{ name: '移动订阅', staleHours: 6 * 24 + 3 }])
  })

  it('stays quiet while a source has only missed one schedule, such as after a night of sleep', () => {
    assert.deepEqual(staleOf([main(), mobile({ updated: NOW - 2 * DAY + 1 })]), [])
    assert.equal(staleOf([main(), mobile({ updated: NOW - 2 * DAY })]).length, 1)
  })

  it('judges a source on an interval by that interval', () => {
    const hourly = { updateTime: undefined, interval: 60 }

    assert.deepEqual(staleOf([main(), mobile({ ...hourly, updated: NOW - 2 * HOUR + 1 })]), [])
    assert.deepEqual(staleOf([main(), mobile({ ...hourly, updated: NOW - 5 * HOUR })]), [
      { name: '移动订阅', staleHours: 5 }
    ])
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

  for (const [description, timing] of [
    ['never recorded', { updated: undefined }],
    ['recorded as zero', { updated: 0 }],
    ['dated in the future by a wrong clock', { updated: NOW + DAY }]
  ] as const) {
    it(`cannot tell how long ago a source was updated when its time is ${description}`, () => {
      assert.deepEqual(staleOf([main(), mobile(timing)]), [])
    })
  }

  // 与更新编排对账：编排不会自动更新的订阅，停更提示也不能点名，否则用户永远等不到它恢复。
  describe('names exactly the sources that the updater would update automatically', () => {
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
        const source = mobile({ ...overrides, updated: ancient })

        assert.equal(staleOf([main(), source]).length === 1, isRemoteProfileDue(source, NOW))
      })
    }
  })
})
