import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  emptyEvidenceLedger,
  isHealthyReplacementEvidence,
  isSolidEvidence,
  openEventWindow,
  parseEvidenceLedger,
  rankByEvidence,
  recordCursorLogEvent,
  scoreNodeEvidence
} from './cursorNodeEvidenceCore'
import { parseCursorLogLine } from './cursorNodeEvidenceParse'
import { EVIDENCE_LEDGER_VERSION } from './cursorNodeEvidenceSchema'
import { poolNodeNameOf } from './cursorStablePoolCore'
import {
  collectPoolInlineProbeQuality,
  collectProviderProbeQuality,
  evaluateProbeHistoryQuality,
  mergeProbeQualityMaps,
  PROBE_QUALITY_INCUMBENT_SEVERE_SPIKE_MS,
  PROBE_QUALITY_SEVERE_SPIKE_MS
} from './proxyProbeQualityCore'

const NOW = Date.parse('2026-12-30T08:00:00.000Z')
const DAY_KEY = '2026-12-30'

describe('proxyProbeQualityCore', () => {
  it('deduplicates identical (time, delay) entries mirrored across history and extra[url]', () => {
    const t1 = '2026-12-30T07:00:00Z'
    const t2 = '2026-12-30T07:05:00Z'
    const summary = evaluateProbeHistoryQuality([
      {
        alive: true,
        history: [
          { time: t1, delay: 0 },
          { time: t2, delay: 120 }
        ],
        extra: {
          'https://www.gstatic.com/generate_204': {
            alive: true,
            history: [
              { time: t1, delay: 0 },
              { time: t2, delay: 120 }
            ]
          }
        }
      }
    ])
    assert.equal(summary.samples, 2)
    assert.equal(summary.timeouts, 1)
    assert.equal(summary.timeoutRate, 0.5)
    assert.equal(summary.latestFailed, false)
    assert.equal(summary.poorForAdmission, false, 'single timeout with <5 samples must not false-ban')
    assert.equal(summary.poorForIncumbent, false)
  })

  it('flags admission rejections on >=2 timeouts, >=10% rate (>=5 samples), >=3000ms spike, latest failure, or alive=false', () => {
    // 1) >=2 timeouts -> poorForAdmission; if rate >=20% also poorForIncumbent
    const twoTimeoutsLowRate = evaluateProbeHistoryQuality([
      {
        alive: true,
        history: [
          { time: '2026-12-30T01:00:00Z', delay: 0 },
          { time: '2026-12-30T01:05:00Z', delay: 0 },
          ...Array.from({ length: 18 }, (_, i) => ({
            time: `2026-12-30T02:${String(i).padStart(2, '0')}:00Z`,
            delay: 140
          }))
        ]
      }
    ])
    assert.equal(twoTimeoutsLowRate.timeouts, 2)
    assert.equal(twoTimeoutsLowRate.poorForAdmission, true)
    assert.equal(twoTimeoutsLowRate.poorForIncumbent, false)

    // 2) 1/10 timeout (10% rate at >=5 samples) -> poorForAdmission, not poorForIncumbent
    const tenPctRate = evaluateProbeHistoryQuality([
      {
        alive: true,
        history: [
          { time: '2026-12-30T01:00:00Z', delay: 0 },
          ...Array.from({ length: 9 }, (_, i) => ({
            time: `2026-12-30T01:${String(i + 1).padStart(2, '0')}:00Z`,
            delay: 160
          }))
        ]
      }
    ])
    assert.equal(tenPctRate.poorForAdmission, true)
    assert.equal(tenPctRate.poorForIncumbent, false)

    // 3) 3200ms spike (>=3000ms, <4000ms) -> poorForAdmission only; 4100ms spike -> both!
    const spike3200 = evaluateProbeHistoryQuality([
      { alive: true, history: [{ time: '2026-12-30T01:00:00Z', delay: PROBE_QUALITY_SEVERE_SPIKE_MS + 200 }] }
    ])
    assert.equal(spike3200.poorForAdmission, true)
    assert.equal(spike3200.poorForIncumbent, false)

    const spike4100 = evaluateProbeHistoryQuality([
      { alive: true, history: [{ time: '2026-12-30T01:00:00Z', delay: PROBE_QUALITY_INCUMBENT_SEVERE_SPIKE_MS + 100 }] }
    ])
    assert.equal(spike4100.poorForAdmission, true)
    assert.equal(spike4100.poorForIncumbent, true)

    // 4) Latest probe failed or explicit alive=false with untimed/invalid entries safely ignored
    const latestFail = evaluateProbeHistoryQuality([
      {
        alive: false,
        history: [
          { time: '', delay: -5 },
          { time: '', delay: Number.NaN },
          { time: '', delay: 110 },
          { time: '', delay: 0 }
        ]
      }
    ])
    assert.equal(latestFail.samples, 2)
    assert.equal(latestFail.latestFailed, true)
    assert.equal(latestFail.alive, false)
    assert.equal(latestFail.poorForAdmission, true)
  })

  it('collects provider & inline pool histories and conservatively merges both maps without dilution', () => {
    const provMap = collectProviderProbeQuality(
      {
        p1: {
          proxies: [
            { name: '德国-优化', alive: true, history: [{ time: '2026-12-30T01:00:00Z', delay: 180 }] },
            { name: '韩国KR-HY2', alive: true, history: [{ time: '2026-12-30T01:00:00Z', delay: 75 }] },
            { alive: true, history: [] }
          ]
        },
        'sparkle-fast': {
          proxies: [
            { name: '德国-优化', alive: true, history: [{ time: '2026-12-30T01:05:00Z', delay: 190 }] }
          ]
        }
      },
      ['p1', 'sparkle-fast', 'missing-provider']
    )
    assert.equal(provMap.get('德国-优化')?.samples, 2)
    assert.equal(provMap.get('德国-优化')?.poorForIncumbent, false)
    assert.equal(provMap.get('韩国KR-HY2')?.poorForAdmission, false)

    const inlineMap = collectPoolInlineProbeQuality({
      [poolNodeNameOf('德国-优化')]: {
        alive: true,
        history: [
          { time: '2026-12-30T02:00:00Z', delay: 0 },
          { time: '2026-12-30T02:05:00Z', delay: 0 },
          { time: '2026-12-30T02:10:00Z', delay: 220 },
          { time: '2026-12-30T02:15:00Z', delay: 230 },
          { time: '2026-12-30T02:20:00Z', delay: 240 }
        ]
      },
      [poolNodeNameOf('新入池死节点')]: { alive: false, history: [] },
      [poolNodeNameOf('空历史活节点')]: { alive: true, history: [] },
      普通非池节点: { alive: false, history: [{ time: '2026-12-30T02:00:00Z', delay: 0 }] }
    })
    assert.equal(inlineMap.get('德国-优化')?.poorForIncumbent, true)
    assert.equal(inlineMap.get('新入池死节点')?.poorForAdmission, true)
    assert.equal(inlineMap.has('空历史活节点'), false)
    assert.equal(inlineMap.has('普通非池节点'), false)

    const merged = mergeProbeQualityMaps(provMap, inlineMap)
    assert.equal(merged.get('德国-优化')?.poorForIncumbent, true, 'pool inline 40% timeout must not be diluted by healthy provider history')
    assert.equal(merged.get('德国-优化')?.poorForAdmission, true)
    assert.equal(merged.get('德国-优化')?.timeoutRate, 0.4)
    assert.equal(merged.get('新入池死节点')?.alive, false)
    assert.equal(merged.get('韩国KR-HY2')?.poorForAdmission, false)
  })
})

describe('cursorNodeEvidence v21: headTimeouts, fast-bad rules, and verified zero-loss veteran promotion', () => {
  it('parses and records core-*.log head-timeout events with 5m dedupe, context-canceled ignore, grace suppression, and schema v21 round-trip', () => {
    assert.equal(EVIDENCE_LEDGER_VERSION, 21)
    const parsed = parseCursorLogLine(
      'time="2026-12-30T07:10:00.000000+08:00" level=error msg="台湾-优化2-GPT failed to get the second response from http://www.gstatic.com/generate_204: Head \\"http://www.gstatic.com/generate_204\\": context deadline exceeded"'
    )
    assert.deepEqual(parsed, {
      kind: 'head-timeout',
      atMs: Date.parse('2026-12-30T07:10:00.000000+08:00'),
      node: '台湾-优化2-GPT'
    })
    assert.equal(
      parseCursorLogLine(
        'time="2026-12-30T07:11:00.000000+08:00" level=error msg="台湾-优化2-GPT failed to get the second response from http://www.gstatic.com/generate_204: Head \\"http://www.gstatic.com/generate_204\\": context canceled"'
      ),
      undefined,
      'shutdown/reload context canceled must not count as node head-timeout'
    )
    const parsedPoolCopy = parseCursorLogLine(
      `time="2026-12-30T07:20:00.000000+08:00" level=error msg="${poolNodeNameOf('台湾-优化2-GPT')} failed to get the second response from http://www.gstatic.com/generate_204: context deadline exceeded"`
    )
    assert.equal(parsedPoolCopy?.kind, 'head-timeout')

    const ledger = emptyEvidenceLedger()
    const win = openEventWindow(ledger, NOW)
    const base = NOW - 60 * 60_000
    // Startup grace suppresses first head-timeout
    recordCursorLogEvent(ledger, { kind: 'startup', atMs: base }, win)
    recordCursorLogEvent(ledger, { kind: 'head-timeout', atMs: base + 10_000, node: '台湾-优化2-GPT' }, win)
    assert.equal(ledger.headTimeouts['台湾-优化2-GPT'], undefined)

    // After grace: 5m dedupe keeps 4 distinct waves out of 5 events (normalizing pool prefix) -> >3 demotes out of healthy replacement
    const t0 = base + 3 * 60_000
    for (const [idx, offsetMs] of [0, 60_000, 6 * 60_000, 12 * 60_000, 18 * 60_000].entries()) {
      recordCursorLogEvent(
        ledger,
        {
          kind: 'head-timeout',
          atMs: t0 + offsetMs,
          node: idx === 0 ? poolNodeNameOf('台湾-优化2-GPT') : '台湾-优化2-GPT'
        },
        win
      )
    }
    const recorded = ledger.headTimeouts['台湾-优化2-GPT'] as number[] | undefined
    assert.equal(recorded?.length, 4)

    const roundTrip = parseEvidenceLedger(JSON.parse(JSON.stringify(ledger)))
    assert.deepEqual(roundTrip?.headTimeouts['台湾-优化2-GPT'], ledger.headTimeouts['台湾-优化2-GPT'])

    const scores = scoreNodeEvidence(ledger, NOW)
    const ev = scores.get('台湾-优化2-GPT')
    assert.equal(ev?.headTimeouts72h, 4)
    assert.equal(isSolidEvidence(ev), false)
    assert.equal(isHealthyReplacementEvidence(ev), false)
  })

  it('fast-bans high-risk evicted nodes, small-sample all-fail nodes, and extreme-rate nodes while promoting verified zero-loss veterans ahead of untested nodes', () => {
    const ledger = emptyEvidenceLedger()
    ledger.days[DAY_KEY] = {
      '德国-优化': [70, 1, 1], // 12.8% rate + 1 real eviction -> highRiskEvicted bad
      '全败新节点': [0, 5, 0], // 0/5 all-fail -> smallSampleAllFailed bad
      '极差节点': [20, 5, 0], // 20% rate, 25 att -> extremeFailureRate bad
      '零损老将': [528, 0, 0], // 528 att, 0 loss, ub ~0.72% <= 1% -> Bucket 1 solid veteran!
      '微损偶发': [528, 1, 0] // 1 dial fail -> stays Bucket 2 (not bad, not promoted)
    }
    const scores = scoreNodeEvidence(ledger, NOW)
    assert.equal(scores.get('德国-优化')?.tier, 'bad')
    assert.equal(scores.get('全败新节点')?.tier, 'bad')
    assert.equal(scores.get('极差节点')?.tier, 'bad')
    assert.equal(scores.get('零损老将')?.tier, 'unknown')
    assert.equal(isSolidEvidence(scores.get('零损老将')), true)
    assert.equal(scores.get('微损偶发')?.tier, 'unknown')

    // Verified zero-loss veteran (Bucket 1) strictly outranks untested node (Bucket 2), and all 3 fast-bad nodes are excluded
    const ranked = rankByEvidence(
      ['德国-优化', '全败新节点', '极差节点', '未测节点', '零损老将'],
      scores
    )
    assert.deepEqual(ranked, ['零损老将', '未测节点'])
  })
})
