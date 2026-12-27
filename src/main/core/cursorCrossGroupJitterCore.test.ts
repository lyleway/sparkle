import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CURSOR_CROSS_GROUP_JITTER_WINDOW_MS,
  createCursorCrossGroupJitterGuard,
  parseExternalDialTimeoutGroup
} from './cursorCrossGroupJitterCore'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { poolNodeNameOf } from './cursorStablePoolCore'

const T0 = 1_700_000_000_000

describe('parseExternalDialTimeoutGroup', () => {
  it('accepts real external proxy group timeouts and rejects direct, probes, Cursor groups, and non-timeouts', () => {
    assert.equal(
      parseExternalDialTimeoutGroup(
        '[TCP] dial gemini专用 (match DomainSuffix/robinfrontend-pa.googleapis.com) 198.18.0.1:56963(Gemini) --> robinfrontend-pa.googleapis.com:443 error: 13.208.237.242:33228 connect error: context deadline exceeded'
      ),
      'gemini专用'
    )
    assert.equal(
      parseExternalDialTimeoutGroup(
        '[TCP] dial 📲 电报信息 (match IPCIDR/91.108.0.0/16) 198.18.0.1:53785(Telegram Lite) --> 91.108.56.151:443 error: 61.224.82.24:443 connect error: dial tcp 61.224.82.24:443: i/o timeout'
      ),
      '📲 电报信息'
    )
    assert.equal(
      parseExternalDialTimeoutGroup(
        '[TCP] dial 🔍 Google 198.18.0.1:57080(Chrome) --> www.google.com:443 error: failed to create session: context deadline exceeded'
      ),
      '🔍 Google'
    )

    assert.equal(
      parseExternalDialTimeoutGroup(
        '[TCP] dial 🔍 Google (match DomainSuffix/google.com) 198.18.0.1:57080(Chrome) --> www.google.com:443 error: context deadline exceeded\ncontext deadline exceeded'
      ),
      '🔍 Google'
    )

    const rejected = [
      '',
      '[UDP] dial 🔍 Google (match DomainSuffix/google.com) 198.18.0.1:1 --> a.com:443 error: i/o timeout',
      '[TCP] dial 🔍 Google (match DomainSuffix/google.com) 198.18.0.1:1 --> www.google.com:443 error: dial tcp 1.2.3.4:443: connect: network is unreachable\ncontext deadline exceeded',
      `[TCP] dial ${CURSOR_DEDICATED_GROUP_NAME} (match ProcessPath/Cursor) 198.18.0.1:1 --> api2.cursor.sh:443 error: context deadline exceeded`,
      `[TCP] dial ${CURSOR_LATEST_DEDICATED_GROUP_NAME} (match ProcessPath/Cursor) 198.18.0.1:1 --> api2.cursor.sh:443 error: context deadline exceeded\ncontext deadline exceeded`,
      `[TCP] dial ${CURSOR_LATEST_DEDICATED_GROUP_NAME} (match ProcessPath/Cursor) 198.18.0.1:1 --> api2.cursor.sh:443 error: i/o timeout`,
      `[TCP] dial ${CURSOR_3_DEDICATED_GROUP_NAME} (match ProcessPath/Cursor) 198.18.0.1:1 --> api2.cursor.sh:443 error: i/o timeout`,
      '[TCP] dial DIRECT (match IPCIDR/10.0.0.0/8) 198.18.0.1:1 --> test.staff.neworiental.org:80 error: dial tcp 10.104.130.226:80: i/o timeout',
      '[TCP] dial 🎯 全球直连 (match DomainSuffix/cn) 198.18.0.1:1 --> 119.44.2.13:443 error: dial tcp 119.44.2.13:443: i/o timeout',
      '[TCP] dial __sparkle_mail_probe__ 127.0.0.1:53962 --> dl.google.com:443 error: 61.224.82.24:443 connect error: i/o timeout',
      '[TCP] dial 🔍 Google (match DomainSuffix/google.com) 198.18.0.1:1 --> www.google.com:443 error: dns resolve failed: context deadline exceeded',
      '[TCP] dial 🔍 Google (match DomainSuffix/google.com) 198.18.0.1:1 --> www.google.com:443 error: dial tcp 1.2.3.4:443: connect: network is unreachable',
      '[TCP] dial 🔍 Google (match DomainSuffix/google.com) 198.18.0.1:1 --> www.google.com:443 error: failed to create session: EOF',
      '[TCP] dial 🔍 Google (match DomainSuffix/google.com) 198.18.0.1:1 --> www.google.com:443 error: failed to create session: connection reset by peer',
      '[TCP] dial 🔍 Google (match DomainSuffix/google.com) 198.18.0.1:1 --> www.google.com:443 error: dial tcp 1.2.3.4:443: connect: connection refused'
    ]
    for (const line of rejected) {
      assert.equal(parseExternalDialTimeoutGroup(line), undefined, line)
    }
  })
})

describe('createCursorCrossGroupJitterGuard', () => {
  it('deduplicates pooled vs raw physical node names so one dead node never triggers cross-group jitter', () => {
    const guard = createCursorCrossGroupJitterGuard()
    guard.recordNodeFailure(poolNodeNameOf('🇰🇷 韩国 01'), T0)
    guard.recordNodeFailure('🇰🇷 韩国 01', T0 + 2_000)
    assert.deepEqual(guard.counts(T0 + 2_000), { nodes: 1, externalGroups: 0 })
    assert.equal(guard.isActive(T0 + 2_000), false)

    guard.recordNodeFailure(poolNodeNameOf('日本JP-HY2'), T0 + 10_000)
    assert.deepEqual(guard.counts(T0 + 10_000), { nodes: 2, externalGroups: 0 })
    assert.equal(guard.isActive(T0 + 10_000), true)

    assert.equal(guard.isActive(T0 + CURSOR_CROSS_GROUP_JITTER_WINDOW_MS + 1), true)
    assert.equal(guard.isActive(T0 + 10_000 + CURSOR_CROSS_GROUP_JITTER_WINDOW_MS + 1), false)
  })

  it('activates on >=2 distinct external proxy timeout groups, handles clock rewind, bounds keys, and resets cleanly', () => {
    const guard = createCursorCrossGroupJitterGuard()
    guard.recordExternalDialTimeout('gemini专用', T0)
    assert.equal(guard.isActive(T0), false)
    guard.recordExternalDialTimeout('gemini专用', T0 + 1_000)
    assert.equal(guard.isActive(T0 + 1_000), false)
    guard.recordExternalDialTimeout('🔍 Google', T0 + 2_000)
    assert.equal(guard.isActive(T0 + 2_000), true)

    // Backwards clock jump prunes future entries without wedging jitter protection.
    assert.equal(guard.isActive(T0 - 1_000), false)

    for (let i = 0; i < 40; i += 1) {
      guard.recordExternalDialTimeout(`group-${i}`, T0 + 5_000 + i)
    }
    assert.equal(guard.counts(T0 + 5_100).externalGroups <= 32, true)
    guard.reset()
    assert.deepEqual(guard.counts(T0 + 5_100), { nodes: 0, externalGroups: 0 })
  })
})
