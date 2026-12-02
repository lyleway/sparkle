import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  AGY_PIN_CHECK_INTERVAL_MS,
  AGY_PIN_UNKNOWN_STREAK_LIMIT,
  AGY_TENTATIVE_RETRY_MS,
  AGY_UPGRADE_SCAN_INTERVAL_MS,
  isTentativeRetryDue,
  isUpgradeScanDue,
  resolveAgyAuditBackoffMs,
  shouldRepairAgyPin,
  shouldRetryTentativePin
} from './sparkleAgyProbeCore'

describe('shouldRepairAgyPin', () => {
  it('repairs immediately when there is no pin or the retried probe still says unusable', () => {
    assert.equal(shouldRepairAgyPin({ pinVerdict: null, unknownStreak: 0 }), true)
    assert.equal(shouldRepairAgyPin({ pinVerdict: 'unusable', unknownStreak: 0 }), true)
  })

  it('tolerates one timeout round and repairs on consecutive timeouts', () => {
    assert.equal(shouldRepairAgyPin({ pinVerdict: 'unknown', unknownStreak: 1 }), false)
    assert.equal(
      shouldRepairAgyPin({ pinVerdict: 'unknown', unknownStreak: AGY_PIN_UNKNOWN_STREAK_LIMIT }),
      true
    )
  })

  it('never repairs while the pin is usable, whatever the timeout streak was before', () => {
    assert.equal(shouldRepairAgyPin({ pinVerdict: 'usable', unknownStreak: 0 }), false)
    assert.equal(
      shouldRepairAgyPin({ pinVerdict: 'usable', unknownStreak: AGY_PIN_UNKNOWN_STREAK_LIMIT + 5 }),
      false
    )
  })
})

describe('shouldRetryTentativePin', () => {
  const noConclusion = { pinVerdict: 'unknown', tentative: true, unknownStreak: 1 } as const

  it('retries soon when an exit nobody verified yet gave no conclusion', () => {
    assert.equal(shouldRetryTentativePin(noConclusion), true)
  })

  it('leaves it to the repair once the unknown streak reaches the repair threshold', () => {
    assert.equal(
      shouldRetryTentativePin({ ...noConclusion, unknownStreak: AGY_PIN_UNKNOWN_STREAK_LIMIT }),
      false
    )
  })

  it('never retries and repairs for the same result', () => {
    for (
      let unknownStreak = 0;
      unknownStreak <= AGY_PIN_UNKNOWN_STREAK_LIMIT + 2;
      unknownStreak++
    ) {
      const input = { ...noConclusion, unknownStreak }
      assert.equal(
        shouldRetryTentativePin(input) && shouldRepairAgyPin(input),
        false,
        `streak ${unknownStreak}`
      )
    }
  })

  it('does not retry a result that is a conclusion', () => {
    for (const pinVerdict of ['usable', 'unusable', null] as const) {
      assert.equal(
        shouldRetryTentativePin({ ...noConclusion, pinVerdict }),
        false,
        String(pinVerdict)
      )
    }
  })

  it('does not retry when the round did not count the missing conclusion', () => {
    assert.equal(shouldRetryTentativePin({ ...noConclusion, unknownStreak: 0 }), false)
  })

  it('does not retry an exit that real requests already verified', () => {
    assert.equal(shouldRetryTentativePin({ ...noConclusion, tentative: false }), false)
  })
})

describe('isTentativeRetryDue', () => {
  const NOW = 1_700_000_000_000

  it('has nothing due when no retry was scheduled', () => {
    assert.equal(isTentativeRetryDue(0, NOW), false)
  })

  it('is due from the scheduled instant on', () => {
    assert.equal(isTentativeRetryDue(NOW + 1, NOW), false)
    assert.equal(isTentativeRetryDue(NOW, NOW), true)
    assert.equal(isTentativeRetryDue(NOW - 1, NOW), true)
  })

  it('comes well before the next regular check', () => {
    assert.ok(AGY_TENTATIVE_RETRY_MS > 0)
    assert.ok(AGY_TENTATIVE_RETRY_MS < AGY_PIN_CHECK_INTERVAL_MS)
  })
})

describe('resolveAgyAuditBackoffMs', () => {
  const INTERVAL = 3 * 60 * 1000

  it('does not back off after a round with at least one usable node', () => {
    assert.equal(resolveAgyAuditBackoffMs(INTERVAL, 0), 0)
  })

  it('grows the skip window on consecutive empty rounds and caps at 3x', () => {
    assert.equal(resolveAgyAuditBackoffMs(INTERVAL, 1), INTERVAL * 1)
    assert.equal(resolveAgyAuditBackoffMs(INTERVAL, 2), INTERVAL * 2)
    assert.equal(resolveAgyAuditBackoffMs(INTERVAL, 3), INTERVAL * 3)
    assert.equal(resolveAgyAuditBackoffMs(INTERVAL, 9), INTERVAL * 3)
  })

  it('never produces a negative window', () => {
    assert.equal(resolveAgyAuditBackoffMs(INTERVAL, -1), 0)
  })
})

describe('isUpgradeScanDue', () => {
  const NOW = 1_700_000_000_000

  it('waits for a whole interval since the last scan', () => {
    assert.equal(isUpgradeScanDue(NOW - AGY_UPGRADE_SCAN_INTERVAL_MS + 1, NOW), false)
    assert.equal(isUpgradeScanDue(NOW - AGY_UPGRADE_SCAN_INTERVAL_MS, NOW), true)
    assert.equal(isUpgradeScanDue(NOW, NOW), false)
  })

  it('is due at once when nothing was ever scanned', () => {
    assert.equal(isUpgradeScanDue(0, NOW), true)
  })

  it('is due again when the system clock was set back past the last scan', () => {
    assert.equal(isUpgradeScanDue(NOW + 1, NOW), true)
  })
})
