// [INPUT] tcpDialFailureCore::parseTcpDialFailureGroup/createTcpDialFailureWatch/TCP_DIAL_FAILURE_MEMORY/TcpDialFailureWatch (POS: 内核「TCP 拨号失败」告警的纯解析与按组观察) ·
//         sparkleAgyProbeWorld::AGY_GROUP/dialFailureLine (POS: sparkleAgyProbe 行为测试的共享状态与夹具数据)
// [OUTPUT] 内核逐连接拨号失败告警的解析契约，以及按组观察（首次触发 / 冷却 / 时钟回拨 / 只看自己的组 / 近期失败数按窗口计且内存有界）的纯函数断言
// [POS] 告警观察的纯判定层：不碰定时器、不碰网络。入口行为与订阅接线见各专用组的存活层测试；
// 告警行格式一旦变化，这里的解析用例与 `pnpm run verify:failover` 会先于线上失效。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createTcpDialFailureWatch,
  isLocalIpv4NetworkDown,
  isLocalNetworkFailure,
  isNonNodeDialFailure,
  LOCAL_NETWORK_GRACE_MS,
  parseTcpDialFailureGroup,
  parseTcpDialLine,
  parseTcpDialTarget,
  TCP_DIAL_FAILURE_MEMORY,
  type TcpDialFailureWatch
} from './tcpDialFailureCore'
import { AGY_GROUP, dialFailureLine } from './sparkleAgyProbeWorld'

describe('parseTcpDialFailureGroup', () => {
  const groupOf = (payload: string | undefined): string | undefined =>
    parseTcpDialFailureGroup({ payload })

  it('extracts the egress group from the warning mihomo logs for a failed TCP dial', () => {
    assert.equal(groupOf(dialFailureLine(AGY_GROUP)), AGY_GROUP)
  })

  it('keeps spaces and CJK in group names and survives parentheses in the source process name', () => {
    const line = (group: string, source: string): string =>
      `[TCP] dial ${group} (match DomainSuffix/gemini.google.com) ${source} --> gemini.google.com:443 error: i/o timeout`

    assert.equal(groupOf(line('Sparkle-台湾', '198.18.0.1:59188')), 'Sparkle-台湾')
    assert.equal(groupOf(line('grok 专用', '127.0.0.1:63819(Sparkle)')), 'grok 专用')
    assert.equal(
      groupOf(line('gemini专用', '198.18.0.1:59188(Google Chrome Helper (Aperitif))')),
      'gemini专用'
    )
    assert.equal(groupOf(line('📲 电报信息', '198.18.0.1:53785(Telegram Lite)')), '📲 电报信息')
    assert.deepEqual(
      parseTcpDialLine(
        '[TCP] dial __sparkle_mail_probe__ 127.0.0.1:53962 --> dl.google.com:443 error: i/o timeout'
      ),
      { group: '__sparkle_mail_probe__', error: 'i/o timeout' }
    )
  })

  it('parses multi-line errors joined by real newlines without losing the group', () => {
    const group = '🎯 Cursor Latest 专用'
    const payload = `[TCP] dial ${group} (match ProcessPathRegex(/Applications/Cursor-Latest\\.app/)) 198.18.0.1:53283(Cursor Helper) --> api3.cursor.sh:443 error: context deadline exceeded\ncontext deadline exceeded`
    assert.deepEqual(parseTcpDialLine(payload), {
      group,
      error: 'context deadline exceeded\ncontext deadline exceeded'
    })
    assert.equal(groupOf(payload), group)

    const joined = `[TCP] dial 自动选择 198.18.0.1:50000 --> api2.cursor.sh:443 error: dial tcp 1.2.3.4:443: i/o timeout\ncontext deadline exceeded`
    assert.deepEqual(parseTcpDialLine(joined), {
      group: '自动选择',
      error: 'dial tcp 1.2.3.4:443: i/o timeout\ncontext deadline exceeded'
    })
  })

  it('ignores everything that is not a failed TCP dial', () => {
    const unrelated = [
      'because 自动选择 failed multiple times, activate health check',
      dialFailureLine(AGY_GROUP).replace('[TCP]', '[UDP]'),
      dialFailureLine(AGY_GROUP).replace('[TCP] ', ''),
      '',
      undefined
    ]

    for (const payload of unrelated) {
      assert.equal(groupOf(payload), undefined, String(payload))
    }
  })

  it('extracts target hosts cleanly in parseTcpDialTarget and classifies IPv4 local-network-down identically to the ledger', () => {
    assert.deepEqual(
      parseTcpDialTarget(
        '[TCP] dial 🎯 Cursor 主专用 (match ProcessPathRegex/Cursor) 198.18.0.1:50000(Cursor Helper (Plugin)) --> api3.cursor.sh:443 error: context deadline exceeded'
      ),
      { group: '🎯 Cursor 主专用', error: 'context deadline exceeded', host: 'api3.cursor.sh' }
    )
    assert.deepEqual(
      parseTcpDialTarget(
        '[TCP] dial 🎯 Cursor 主专用 (match ProcessPathRegex/Cursor) 127.0.0.1:1234 --> [2001:db8::1]:443 error: no route to host'
      ),
      { group: '🎯 Cursor 主专用', error: 'no route to host', host: '[2001:db8::1]' }
    )
    assert.deepEqual(parseTcpDialTarget('[TCP] dial foo (match bar) error: timeout'), {
      group: 'foo',
      error: 'timeout'
    })
    assert.deepEqual(
      parseTcpDialTarget('[TCP] dial foo 127.0.0.1:1234 --> api2.cursor.sh error: i/o timeout'),
      { group: 'foo', error: 'i/o timeout', host: 'api2.cursor.sh' }
    )
    assert.equal(LOCAL_NETWORK_GRACE_MS, 30_000)

    const globalV4 =
      '[TCP] dial 🎯 全球直连 (match DomainSuffix/qq.com) 192.168.1.5:1234(WeChat) --> 111.30.144.1:443 error: dial tcp 111.30.144.1:443: connect: network is unreachable'
    const dualStackV4 =
      '[TCP] dial 🎯 全球直连 (match DomainSuffix/qq.com) [::]:1234(WeChat) --> 111.30.144.1:443 error: connect: network is down'
    const ipv6Only =
      '[TCP] dial 🎯 全球直连 127.0.0.1:1234 --> [2001:db8::1]:443 error: dial tcp6 [2001:db8::1]:443: connect: no route to host'
    const lanOnly =
      '[TCP] dial DIRECT 127.0.0.1:1234 --> 192.168.1.50:22 error: dial tcp 192.168.1.50:22: connect: no route to host'

    assert.equal(isLocalNetworkFailure(globalV4), true)
    assert.equal(isLocalIpv4NetworkDown(globalV4), true)
    assert.equal(isLocalIpv4NetworkDown(dualStackV4), true)
    assert.equal(isLocalNetworkFailure(ipv6Only), true)
    assert.equal(isLocalIpv4NetworkDown(ipv6Only), false)
    assert.equal(isLocalNetworkFailure(lanOnly), true)
    assert.equal(isLocalIpv4NetworkDown(lanOnly), false)
    assert.equal(
      isLocalIpv4NetworkDown('[UDP] dial DIRECT --> 1.1.1.1:53 error: network is down'),
      false
    )
  })
})

describe('isNonNodeDialFailure', () => {
  it('recognizes local network, DNS, and cancellation failures as non-node', () => {
    for (const error of [
      'dial tcp: connect: network is unreachable',
      'connect: no route to host',
      'network is down',
      'failed to create session: dns resolve failed: context deadline exceeded',
      'failed to create session: dns resolve failed: all DNS requests failed, first error: opening quic connection',
      'dial tcp: lookup api2.cursor.sh: no such host',
      'dial tcp: lookup api2.cursor.sh: i/o timeout',
      'dial tcp: lookup api2.cursor.sh on 127.0.0.1:53: server misbehaving',
      'temporary failure in name resolution',
      'getaddrinfo ENOTFOUND api2.cursor.sh',
      'EAI_AGAIN',
      "couldn't find ip",
      'context canceled',
      'context cancelled'
    ]) {
      assert.equal(isNonNodeDialFailure(error), true, error)
    }
  })

  it('keeps timeouts and node-tunnel EOF/reset/refused failures as node-relevant', () => {
    for (const error of [
      'context deadline exceeded',
      'context deadline exceeded\ncontext deadline exceeded',
      'dial tcp 56.155.134.216:27001: i/o timeout',
      'failed to create session: read tcp 192.168.1.12:55013->56.155.134.216:27001: read: connection reset by peer',
      'gpfq1.linuxlh.xin:16617 connect error: unexpected EOF',
      'dial tcp: connect: connection refused',
      'failed to create session: EOF'
    ]) {
      assert.equal(isNonNodeDialFailure(error), false, error)
    }
  })

  it('returns false for empty or missing error text', () => {
    assert.equal(isNonNodeDialFailure(undefined), false)
    assert.equal(isNonNodeDialFailure(''), false)
  })
})

describe('createTcpDialFailureWatch', () => {
  const SECOND = 1000
  const COOLDOWN_MS = 30 * SECOND
  const failure = { payload: dialFailureLine(AGY_GROUP) }
  const otherGroupFailure = { payload: dialFailureLine('grok 专用', '127.0.0.1:63819(Sparkle)') }

  /** 每隔 stepMs 喂一条同样的告警，返回触发的时刻。 */
  function feed(
    watch: TcpDialFailureWatch,
    log: { payload?: string },
    count: number,
    stepMs: number,
    startMs = 0
  ): number[] {
    const fired: number[] = []
    for (let index = 0; index < count; index++) {
      const at = startMs + index * stepMs
      if (watch.observe(log, at)) {
        fired.push(at)
      }
    }
    return fired
  }

  it('triggers on the first failure of its own group', () => {
    const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)

    assert.equal(watch.observe(failure, 5 * SECOND), true)
  })

  it('stays silent for the cooldown, then triggers again if the failures go on', () => {
    const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)

    // 每秒一条、持续 200 s：触发点是 0 s 与之后每满一个冷却期的那一条。
    assert.deepEqual(
      feed(watch, failure, 200, SECOND),
      [0, 1, 2, 3, 4, 5, 6].map((cooldowns) => cooldowns * COOLDOWN_MS)
    )
  })

  it('counts the cooldown edge as expired and one millisecond earlier as still cooling', () => {
    const triggeredAgainAt = (gapMs: number): boolean => {
      const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)
      watch.observe(failure, 0)
      return watch.observe(failure, gapMs)
    }

    assert.equal(triggeredAgainAt(COOLDOWN_MS - 1), false)
    assert.equal(triggeredAgainAt(COOLDOWN_MS), true)
  })

  it('does not stay silent after the clock jumps backwards', () => {
    const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)
    watch.observe(failure, 10 * 60 * SECOND)

    assert.equal(watch.observe(failure, 5 * 60 * SECOND), true)
  })

  it('watches only the group it was created for', () => {
    assert.deepEqual(
      feed(createTcpDialFailureWatch('grok 专用', COOLDOWN_MS), failure, 60, SECOND),
      []
    )
    assert.equal(
      feed(createTcpDialFailureWatch('grok 专用', COOLDOWN_MS), otherGroupFailure, 60, SECOND)
        .length,
      2
    )
  })

  it('never reacts to logs that are not TCP dial failures', () => {
    const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)
    const healthCheckAlert = {
      payload: `because ${AGY_GROUP} failed multiple times, activate health check`
    }

    assert.deepEqual(feed(watch, healthCheckAlert, 100, 1), [])
    assert.equal(watch.observe({}, 0), false)
    assert.equal(watch.recentFailures(100, Number.POSITIVE_INFINITY), 0)
  })

  it('ignores non-node dial failures such as DNS and local no-route', () => {
    const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)
    for (const payload of [
      `[TCP] dial ${AGY_GROUP} (match DomainKeyword/cloudcode-pa) 127.0.0.1:1(curl) --> daily-cloudcode-pa.googleapis.com:443 error: failed to create session: dns resolve failed: context deadline exceeded`,
      `[TCP] dial ${AGY_GROUP} (match DomainKeyword/cloudcode-pa) 127.0.0.1:1(curl) --> daily-cloudcode-pa.googleapis.com:443 error: dial tcp: lookup daily-cloudcode-pa.googleapis.com: i/o timeout`,
      `[TCP] dial ${AGY_GROUP} (match DomainKeyword/cloudcode-pa) 127.0.0.1:1(curl) --> daily-cloudcode-pa.googleapis.com:443 error: dial tcp: connect: network is unreachable`,
      `[TCP] dial ${AGY_GROUP} (match DomainKeyword/cloudcode-pa) 127.0.0.1:1(curl) --> daily-cloudcode-pa.googleapis.com:443 error: context canceled`
    ]) {
      assert.equal(watch.observe({ payload }, 1_000), false, payload)
    }
    assert.equal(watch.recentFailures(2_000, 60 * SECOND), 0)
  })

  describe('recentFailures', () => {
    it('counts only this group’s failures, cooldown or not', () => {
      const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)
      feed(watch, failure, 3, SECOND)
      feed(watch, otherGroupFailure, 5, SECOND)

      assert.equal(watch.recentFailures(3 * SECOND, 60 * SECOND), 3)
    })

    it('counts the window edge as inside and one millisecond more as outside', () => {
      const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)
      watch.observe(failure, 0)

      assert.equal(watch.recentFailures(60 * SECOND, 60 * SECOND), 1)
      assert.equal(watch.recentFailures(60 * SECOND + 1, 60 * SECOND), 0)
    })

    it('remembers a bounded number of failures however many arrive', () => {
      const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)
      feed(watch, failure, TCP_DIAL_FAILURE_MEMORY * 50, 1)

      assert.equal(
        watch.recentFailures(TCP_DIAL_FAILURE_MEMORY * 50, 60 * SECOND),
        TCP_DIAL_FAILURE_MEMORY
      )
    })

    it('forgets the oldest failure first when the memory is full', () => {
      const watch = createTcpDialFailureWatch(AGY_GROUP, COOLDOWN_MS)
      feed(watch, failure, TCP_DIAL_FAILURE_MEMORY, SECOND)
      watch.observe(failure, 100 * SECOND)

      // 记忆装满后新来的一条挤掉最老的（0 s）：整段窗口也只数得到 MEMORY 条，最新的那条一定还在。
      assert.equal(watch.recentFailures(100 * SECOND, SECOND), 1)
      assert.equal(watch.recentFailures(100 * SECOND, 99 * SECOND), TCP_DIAL_FAILURE_MEMORY)
      assert.equal(watch.recentFailures(100 * SECOND, 100 * SECOND), TCP_DIAL_FAILURE_MEMORY)
      assert.equal(watch.recentFailures(100 * SECOND, 98 * SECOND), TCP_DIAL_FAILURE_MEMORY - 1)
    })
  })
})
