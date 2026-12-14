import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assessSubscriptionHealth,
  EXPIRY_GUARD_MS,
  filterHealthySubscriptionEntries,
  formatExcludedSubscriptions,
  mapMergedNodeOwners,
  MIN_REMAINING_BYTES
} from './subscriptionQuotaCore'

const GIB = 1024 ** 3
const HOUR_MS = 60 * 60 * 1000
const NOW = Date.parse('2026-12-14T12:00:00Z')

const quota = (
  usedGib: number,
  totalGib: number,
  expireHoursFromNow: number | undefined = 30 * 24
): SubscriptionUserInfo => ({
  upload: 0,
  download: Math.round(usedGib * GIB),
  total: Math.round(totalGib * GIB),
  expire:
    expireHoursFromNow === undefined
      ? Number.NaN
      : Math.floor((NOW + expireHoursFromNow * HOUR_MS) / 1000)
})

describe('assessSubscriptionHealth', () => {
  it('treats missing extra or unlimited expiry/total as healthy', () => {
    assert.deepEqual(assessSubscriptionHealth(undefined, NOW), { healthy: true })
    assert.deepEqual(assessSubscriptionHealth(quota(100, 420, undefined), NOW), { healthy: true })
    assert.deepEqual(
      assessSubscriptionHealth({ upload: 0, download: 0, total: 0, expire: 0 }, NOW),
      { healthy: true }
    )
  })

  it('rejects a 100 GiB subscription that has already used 99 GiB (below 2 GiB floor)', () => {
    const result = assessSubscriptionHealth(quota(99, 100), NOW)
    assert.equal(result.healthy, false)
    if (!result.healthy) {
      assert.equal(result.reason, 'low-quota')
      assert.match(result.detail, /1\.00 GiB/)
    }
  })

  it('rejects mid-sized plans below 5% remaining and below 10 GiB, while keeping multi-TB plans with ample GiB left', () => {
    // 100 GiB 剩 4 GiB（4% < 5% 且 < 10 GiB）→ 拒绝
    assert.equal(assessSubscriptionHealth(quota(96, 100), NOW).healthy, false)
    // 100 GiB 剩 6 GiB（6% ≥ 5% 且 ≥ 2 GiB）→ 放行
    assert.equal(assessSubscriptionHealth(quota(94, 100), NOW).healthy, true)
    // 4600 GiB 超大套餐剩 100 GiB（2.17% < 5%，但余量 100 GiB ≥ 10 GiB）→ 不误杀
    assert.equal(assessSubscriptionHealth(quota(4500, 4600), NOW).healthy, true)
    // 4600 GiB 超大套餐剩 1.5 GiB（< 2 GiB 硬底线）→ 拒绝
    assert.equal(
      assessSubscriptionHealth(quota(4600 - MIN_REMAINING_BYTES / GIB + 0.5, 4600), NOW).healthy,
      false
    )
  })

  it('rejects expired or expiring-within-48h subscriptions and accepts those beyond 48h', () => {
    const expired = assessSubscriptionHealth(quota(10, 100, -1), NOW)
    assert.equal(expired.healthy, false)
    if (!expired.healthy) {
      assert.equal(expired.reason, 'expiring')
      assert.equal(expired.detail, 'expired')
    }

    const soon = assessSubscriptionHealth(quota(10, 100, EXPIRY_GUARD_MS / HOUR_MS - 1), NOW)
    assert.equal(soon.healthy, false)
    if (!soon.healthy) {
      assert.equal(soon.reason, 'expiring')
    }

    assert.equal(
      assessSubscriptionHealth(quota(10, 100, EXPIRY_GUARD_MS / HOUR_MS + 1), NOW).healthy,
      true
    )
  })
})

describe('mapMergedNodeOwners & filterHealthySubscriptionEntries', () => {
  it('maps merged nodes including deduplicated suffixes back to their source subscriptions', () => {
    const owners = mapMergedNodeOwners(
      [
        { id: 's1', name: '主订阅', extra: quota(99, 100), proxyNames: ['日本 01', '香港 01'] },
        { id: 's2', name: '备用订阅', extra: quota(10, 200), proxyNames: ['日本 01', '台湾 02'] }
      ],
      ['日本', '台湾']
    )

    assert.equal(owners.get('日本 01')?.name, '主订阅')
    assert.equal(owners.get('日本 01 · 备用订阅')?.name, '备用订阅')
    assert.equal(owners.get('台湾 02')?.name, '备用订阅')
    assert.equal(owners.has('香港 01'), false)

    const entries = ['日本 01', '日本 01 · 备用订阅', '台湾 02', '未知来源节点']
    const filtered = filterHealthySubscriptionEntries(entries, (name) => name, owners, NOW)
    assert.deepEqual(filtered.kept, ['日本 01 · 备用订阅', '台湾 02', '未知来源节点'])
    assert.equal(filtered.fallbackKeptAll, false)
    assert.equal(filtered.excludedSources.length, 1)
    assert.match(formatExcludedSubscriptions(filtered.excludedSources), /主订阅.*1 nodes/)
  })

  it('falls back to keeping all entries when every subscription is low-quota or expiring', () => {
    const owners = new Map([
      ['A', { name: '快用完', extra: quota(99.5, 100) }],
      ['B', { name: '快到期', extra: quota(10, 100, 12) }]
    ])

    const filtered = filterHealthySubscriptionEntries(['A', 'B'], (name) => name, owners, NOW)
    assert.deepEqual(filtered.kept, ['A', 'B'])
    assert.equal(filtered.fallbackKeptAll, true)
    assert.equal(filtered.excludedSources.length, 2)
  })
})
