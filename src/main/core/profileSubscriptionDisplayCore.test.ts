import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  formatSubscriptionExpireDate,
  mergeProfileUpdateCardLabel,
  mergeProfileUpdateTooltipLabel,
  normalizeSubscriptionExpireTimestamp,
  profileFailureNotice,
  subscriptionExpireDisplayLabel,
  subscriptionUpdateCardLabel,
  subscriptionUpdateTooltipLabel
} from './profileSubscriptionDisplayCore'

describe('profileSubscriptionDisplayCore', () => {
  it('keeps unix seconds expire unchanged', () => {
    const sec = 1_807_190_400
    assert.equal(normalizeSubscriptionExpireTimestamp(sec), sec)
    assert.match(formatSubscriptionExpireDate(sec), /^2027-/)
  })

  it('normalizes millisecond expire to seconds', () => {
    const sec = 1_807_190_400
    assert.equal(normalizeSubscriptionExpireTimestamp(sec * 1000), sec)
  })

  it('labels expire display to avoid update-time confusion', () => {
    assert.match(subscriptionExpireDisplayLabel(1_807_190_400), /^到期 2027-/)
  })

  it('shows daily schedule alongside relative update label', () => {
    assert.equal(
      subscriptionUpdateCardLabel(1788313034000, '1 天前', '07:00', 240),
      '每日 07:00 · 更新 1 天前'
    )
    assert.match(subscriptionUpdateTooltipLabel(1788313034000, '07:00', 240), /定时 07:00/)
  })

  it('labels a merged profile as following its sources instead of showing a schedule', () => {
    assert.equal(
      mergeProfileUpdateCardLabel(1788313034000, '5 分钟前', []),
      '跟随来源 · 更新 5 分钟前'
    )
    assert.equal(mergeProfileUpdateCardLabel(undefined, '', []), '跟随来源 · 更新 —')
    assert.match(
      mergeProfileUpdateTooltipLabel(1788313034000, []),
      /^上次更新：.*来源订阅更新后自动重建$/
    )
  })

  describe('a merged profile whose sources stopped updating', () => {
    const MOBILE = { name: '移动订阅', staleHours: 6 * 24 + 3 }
    const RING = { name: '魔戒', staleHours: 3 * 24 }

    it('marks the card label with a warning sign and changes nothing else', () => {
      assert.equal(
        mergeProfileUpdateCardLabel(1788313034000, '11 小时前', [MOBILE]),
        '⚠ 跟随来源 · 更新 11 小时前'
      )
    })

    it('says in the tooltip which source, for how long, and that its earlier nodes are in use', () => {
      assert.match(
        mergeProfileUpdateTooltipLabel(1788313034000, [MOBILE]),
        /^上次更新：.* · 来源订阅更新后自动重建 · ⚠ 来源「移动订阅」已 6 天未更新，合并订阅暂用它之前的节点$/
      )
    })

    it('names every source in the order given and speaks of their nodes in the plural', () => {
      assert.match(
        mergeProfileUpdateTooltipLabel(undefined, [MOBILE, RING]),
        /⚠ 来源「移动订阅」已 6 天未更新、「魔戒」已 3 天未更新，合并订阅暂用它们之前的节点$/
      )
    })

    it('counts in hours below a day, never saying zero', () => {
      for (const [staleHours, spoken] of [
        [23, '23 小时'],
        [5, '5 小时'],
        [0, '1 小时']
      ] as const) {
        assert.match(
          mergeProfileUpdateTooltipLabel(undefined, [{ name: '移动订阅', staleHours }]),
          new RegExp(`已 ${spoken}未更新`)
        )
      }
    })

    it('rounds down to whole days', () => {
      assert.match(
        mergeProfileUpdateTooltipLabel(undefined, [{ name: '移动订阅', staleHours: 47 }]),
        /已 1 天未更新/
      )
    })

    it('speaks English as well', () => {
      assert.equal(
        mergeProfileUpdateCardLabel(1788313034000, '11 hours ago', [MOBILE], 'en'),
        '⚠ Follows sources · Updated 11 hours ago'
      )
      assert.match(
        mergeProfileUpdateTooltipLabel(undefined, [MOBILE, { name: '魔戒', staleHours: 24 }], 'en'),
        /⚠ Sources not updating: "移动订阅" for 6 days, "魔戒" for 1 day; the merged profile keeps using their earlier nodes$/
      )
    })
  })

  describe('a subscription that stopped updating', () => {
    const MOBILE = { name: '移动订阅', staleHours: 6 * 24 + 3 }

    it('marks the card label with a warning sign and changes nothing else', () => {
      assert.equal(
        subscriptionUpdateCardLabel(1788313034000, '7 天前', '07:00', 240, MOBILE),
        '⚠ 每日 07:00 · 更新 7 天前'
      )
    })

    it('says in the tooltip for how long, and where to find out why', () => {
      assert.match(
        subscriptionUpdateTooltipLabel(1788313034000, '07:00', 240, MOBILE),
        /^上次更新：.* · 定时 07:00 · ⚠ 已 6 天未成功更新，点击刷新可查看原因$/
      )
    })

    it('counts in hours below a day, never saying zero, and rounds down to whole days', () => {
      for (const [staleHours, spoken] of [
        [47, '1 天'],
        [23, '23 小时'],
        [0, '1 小时']
      ] as const) {
        assert.match(
          subscriptionUpdateTooltipLabel(undefined, '07:00', 240, { name: '移动订阅', staleHours }),
          new RegExp(`已 ${spoken}未成功更新`)
        )
      }
    })

    it('speaks English as well', () => {
      assert.equal(
        subscriptionUpdateCardLabel(1788313034000, '7 days ago', '07:00', 240, MOBILE, 'en'),
        '⚠ Daily 07:00 · Updated 7 days ago'
      )
      assert.match(
        subscriptionUpdateTooltipLabel(1788313034000, '07:00', 240, MOBILE, 'en'),
        /^Last update: .* · Scheduled 07:00 · ⚠ Not updated for 6 days; press refresh to see why$/
      )
    })

    it('leaves a healthy subscription exactly as it was', () => {
      assert.equal(
        subscriptionUpdateCardLabel(1788313034000, '1 day ago', '07:00', 240, undefined, 'en'),
        'Daily 07:00 · Updated 1 day ago'
      )
      assert.doesNotMatch(subscriptionUpdateTooltipLabel(1788313034000, '07:00', 240), /⚠/)
      assert.equal(subscriptionUpdateTooltipLabel(undefined, undefined, undefined), '上次更新：—')
    })
  })

  describe('profileFailureNotice', () => {
    const REASON = '请求失败：Request failed with status code 400'

    it('names the subscription that failed to update and keeps the reason in the body', () => {
      assert.deepEqual(profileFailureNotice(REASON, { id: 'mobile', name: '移动订阅' }), {
        title: '移动订阅 更新失败',
        body: REASON
      })
    })

    it('leaves the reason alone when no existing subscription is being updated', () => {
      assert.deepEqual(profileFailureNotice(REASON), { title: REASON })
      // 刚导入的订阅还没有 id，失败时没有可点名的对象
      assert.deepEqual(profileFailureNotice(REASON, { name: '新订阅' }), { title: REASON })
    })
  })
})
