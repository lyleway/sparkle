// [INPUT] sparkleAgyLogLines::format*/parse*/AGY_GUARD_CAUSES (POS: agy 出口换节点与守卫告警的日志行)
// [OUTPUT] （无导出，仅测试）
// [POS] 写与读同源的契约：存活守卫、修复扫描、首选地区升级写出的每一种行，验收读得回来；文案本身逐字钉死，
// 因为日志是运维排查与事后验收共同依赖的外部形状，悄悄改文案等于让验收认不出出口什么时候被换掉。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  AGY_ADMISSION_BASES,
  AGY_GUARD_CAUSES,
  formatGuardSwitchLog,
  formatGuardWarnLog,
  formatRepairLog,
  formatUpgradeLog,
  parseGuardWarnLog,
  parsePinChangeLog
} from './sparkleAgyLogLines'

/** 真实订阅里的节点名带空格、旗帜与「优化」之类的后缀。 */
const NODES = ['台湾-1', '🇯🇵 日本 02', '日本JP-HY2', '台湾-优化2-GPT']

describe('log text', () => {
  it('writes the guard switch line with the basis the exit was admitted on', () => {
    assert.equal(
      formatGuardSwitchLog('台湾-1', 'unreachable', '台湾-2', 4, 'proven'),
      '[SparkleAgyLiveness]: pin 台湾-1 unreachable, switched to 台湾-2 (tested 4, proven); real agy check next\n'
    )
    assert.equal(
      formatGuardSwitchLog('台湾-1', 'stalling real requests', '台湾-2', 4, 'verified'),
      '[SparkleAgyLiveness]: pin 台湾-1 stalling real requests, switched to 台湾-2 (tested 4, verified); verified by real agy request\n'
    )
    assert.equal(
      formatGuardSwitchLog('台湾-1', 'failing real traffic', '台湾-2', 4, 'last-resort'),
      '[SparkleAgyLiveness]: pin 台湾-1 failing real traffic, switched to 台湾-2 (tested 4, last-resort); real agy check next\n'
    )
  })

  it('writes the repair and upgrade lines', () => {
    assert.equal(
      formatRepairLog('台湾-1', '台湾-2', { probed: 1, usable: 1, pool: 1 }),
      '[SparkleAgyProbe]: repaired pin 台湾-1 -> 台湾-2 probed=1 usable=1 pool=1\n'
    )
    assert.equal(
      formatUpgradeLog('台湾-1', '日本-1', { probed: 1, pool: 2 }),
      '[SparkleAgyProbe]: upgraded pin 台湾-1 -> 日本-1 probed=1 pool=2\n'
    )
  })

  it('writes the guard warning line', () => {
    assert.equal(
      formatGuardWarnLog(
        'pin 台湾-1 stalling real requests, none of 5 candidate(s) reachable; keep it'
      ),
      '[SparkleAgyLiveness]: WARN pin 台湾-1 stalling real requests, none of 5 candidate(s) reachable; keep it\n'
    )
  })
})

describe('reading back what was written', () => {
  for (const cause of AGY_GUARD_CAUSES) {
    for (const basis of AGY_ADMISSION_BASES) {
      it(`reads a guard switch caused by "${cause}" and admitted as "${basis}"`, () => {
        for (const from of NODES) {
          for (const to of NODES.filter((node) => node !== from)) {
            const line = formatGuardSwitchLog(from, cause, to, 7, basis)
            const change = { source: 'guard', from, cause, to, basis }

            assert.deepEqual(parsePinChangeLog(line), change)
            assert.deepEqual(parsePinChangeLog(line.trimEnd()), change)
          }
        }
      })
    }
  }

  it('reads repairs, including the one that had no pin to leave', () => {
    for (const [from, to] of [
      ['🇯🇵 日本 01', '🇹🇼 台湾 01'],
      ['n/a', '台湾-2']
    ]) {
      assert.deepEqual(
        parsePinChangeLog(formatRepairLog(from, to, { probed: 3, usable: 2, pool: 9 })),
        { source: 'repair', from, to }
      )
    }
  })

  it('reads preferred-region upgrades', () => {
    assert.deepEqual(
      parsePinChangeLog(formatUpgradeLog('🇹🇼 台湾 02', '日本JP-HY2', { probed: 2, pool: 4 })),
      { source: 'upgrade', from: '🇹🇼 台湾 02', to: '日本JP-HY2' }
    )
  })

  it('reads the guard warning text back without the framing', () => {
    const detail =
      'pin 🇯🇵 日本 02 stalling real requests, but 3 switches already happened within 30min; keep it'

    assert.equal(parseGuardWarnLog(formatGuardWarnLog(detail)), detail)
    assert.equal(parseGuardWarnLog(formatGuardWarnLog(detail).trimEnd()), detail)
  })
})

describe('lines that are not exit changes of the current format', () => {
  const NOT_CHANGES = [
    '',
    'something unrelated',
    '[SparkleAgyProbe]: scan aborted because the probe is unavailable; keep 台湾-1',
    '[SparkleAgyProbe]: WARN switching to 日本-1 failed; keep 台湾-1',
    '[SparkleAgyLiveness]: WARN pin 台湾-1 unreachable, none of 5 candidate(s) reachable; keep it',
    '[SparkleAgyLiveness]: pin 台湾-1 exploding, switched to 台湾-2 (tested 4, proven); real agy check next',
    '[SparkleAgyLiveness]: pin 台湾-1 unreachable, switched to 台湾-2 (tested 4, guessed); real agy check next',
    '[SparkleAgyLiveness]: pin 台湾-1 unreachable, switched to 台湾-2 (tested 4, proven)',
    '[SparkleAgyLiveness]: pin 台湾-1 unreachable, switched to 台湾-2 (tested 4); real agy check next',
    '[SparkleAgyProbe]: repaired pin 台湾-1 -> 台湾-2',
    '2026-12-03T10:00:00.000Z [SparkleAgyProbe]: repaired pin 台湾-1 -> 台湾-2 probed=1 usable=1 pool=1'
  ]

  it('does not take them for a pin change', () => {
    for (const line of NOT_CHANGES) {
      assert.equal(parsePinChangeLog(line), undefined, line)
    }
  })

  it('does not take anything but the guard warning for a guard warning', () => {
    assert.equal(
      parseGuardWarnLog(formatGuardSwitchLog('台湾-1', 'unreachable', '台湾-2', 4, 'proven')),
      undefined
    )
    assert.equal(
      parseGuardWarnLog('[SparkleAgyProbe]: WARN switching to 日本-1 failed; keep 台湾-1'),
      undefined
    )
    assert.equal(parseGuardWarnLog('[SparkleAgyLiveness]: WARN '), undefined)
  })
})
