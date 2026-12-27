import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  extractMoltenDaemonLogPaths,
  parseCursorAppLogLine,
  parseCursorClientLogLine,
  parseCursorClientTurnStartLine,
  parseCursorLogLine,
  parseCursorMoltenLogLine
} from './cursorNodeEvidenceParse'
import { buildProxyEndpointIndex } from './proxyTransportOutageCore'

const TIME = '2026-12-07T06:55:35.555640000+08:00'
const AT_MS = Date.parse('2026-12-07T06:55:35.555+08:00')

const route = (host: string, using: string, process = 'Cursor Helper (Plugin)'): string =>
  `time="${TIME}" level=info msg="[TCP] 198.18.0.1:49898(${process}) --> ${host}:443 match ProcessPathRegex(^/Applications/Cursor-Latest\\\\.app/) using ${using}"`

const failure = (host: string, error: string, source = '198.18.0.1:60432'): string =>
  `time="${TIME}" level=warning msg="[TCP] dial 🎯 Cursor 专用 (match AND/((Domain,api2.cursor.sh) && (ProcessPathRegex,^/Applications/Cursor-Latest\\\\.app/))) ${source}(Cursor Helper (Plugin)) --> ${host}:443 error: ${error}"`

describe('parseCursorLogLine', () => {
  describe('route lines', () => {
    it('reads the outermost group and the leaf node', () => {
      assert.deepEqual(parseCursorLogLine(route('api2.cursor.sh', '🎯 Cursor 专用[🇹🇼 台湾 02]')), {
        kind: 'route',
        atMs: AT_MS,
        group: '🎯 Cursor 专用',
        leaf: '🇹🇼 台湾 02'
      })
    })

    it('keeps node names that carry separators and punctuation', () => {
      const event = parseCursorLogLine(
        route('api3.cursor.sh', '🎯 Cursor 专用[🇭🇰 台湾 V3 | 深港隧道、ChatGPT | 3x]')
      )
      assert.equal(event?.kind === 'route' && event.leaf, '🇭🇰 台湾 V3 | 深港隧道、ChatGPT | 3x')
    })

    it('recognises Cursor hosts that were expanded through a CDN CNAME', () => {
      const event = parseCursorLogLine(
        route('api2.cursor.sh.cdn.cloudflare.net', '🎯 Cursor 专用[🇯🇵 日本 02]')
      )
      assert.equal(event?.kind, 'route')
    })

    it('copes with process names that contain spaces and parentheses', () => {
      const event = parseCursorLogLine(
        route('api2.cursor.sh', '🤖 OpenAI[日本JP-HY2]', 'Cursor Helper (Renderer)')
      )
      assert.equal(event?.kind === 'route' && event.group, '🤖 OpenAI')
    })

    it('ignores traffic to other hosts', () => {
      assert.equal(
        parseCursorLogLine(route('www.google.com', '🎯 Cursor 专用[🇹🇼 台湾 02]')),
        undefined
      )
      assert.equal(
        parseCursorLogLine(route('notcursor.sh.evil.example', '🎯 Cursor 专用[🇹🇼 台湾 02]')),
        undefined
      )
    })
  })

  describe('failure lines', () => {
    it('reads the group and identifies the connection by source and target', () => {
      assert.deepEqual(parseCursorLogLine(failure('api2.cursor.sh', 'dial tcp: i/o timeout')), {
        kind: 'failure',
        atMs: AT_MS,
        group: '🎯 Cursor 专用',
        connection: '198.18.0.1:60432>api2.cursor.sh'
      })
    })

    it('emits local-network-down for IPv4/host local network failures (any group) and drops IPv6-only unreachable targets', () => {
      for (const error of [
        'connect: network is unreachable',
        'dial tcp: connect: no route to host',
        'Network is down',
        'write udp [::]:54321->35.78.85.68:27004: sendmsg: network is unreachable'
      ]) {
        assert.deepEqual(
          parseCursorLogLine(failure('api2.cursor.sh', error)),
          { kind: 'local-network-down', atMs: AT_MS },
          error
        )
      }
      // 非 Cursor 分组的本机 IPv4 无路由同样标志整机断网，触发 30 秒恢复宽限窗
      const grokUnreach = `time="${TIME}" level=warning msg="[TCP] dial grok 专用 (match DomainSuffix/grok.com) 127.0.0.1:49748(Sparkle) --> grok.com:443 error: dial tcp 1.2.3.4:443: connect: network is unreachable"`
      assert.deepEqual(parseCursorLogLine(grokUnreach), {
        kind: 'local-network-down',
        atMs: AT_MS
      })
      // 纯 IPv6 目标或私网/局域网目标不可达不代表本机公网 IPv4 断网，仅丢弃不触发全局宽限
      for (const nonGlobalError of [
        'dial tcp [2606:4700::1]:443: connect: network is unreachable',
        'dial tcp6 [2606:4700::1]:443: connect: no route to host',
        'write udp [::]:54321->[2606:4700::1]:443: sendmsg: network is unreachable',
        'dial tcp 192.168.1.99:8080: connect: no route to host',
        'dial tcp 10.0.0.5:443: connect: no route to host',
        'dial tcp 172.16.0.10:443: connect: network is unreachable'
      ]) {
        assert.equal(
          parseCursorLogLine(failure('api2.cursor.sh', nonGlobalError)),
          undefined,
          nonGlobalError
        )
      }
    })

    it('ignores failures to non-Cursor hosts when no endpointIndex is supplied, and parses exactNode + non-Cursor transport-dial-failure when endpointIndex is supplied', () => {
      assert.equal(parseCursorLogLine(failure('github.com', 'i/o timeout')), undefined)

      const index = buildProxyEndpointIndex([
        { name: '🇺🇸 美国 02', server: 'us.tls.yytls.top', port: 27001 },
        { name: '🇯🇵 日本 02', server: 'jp.tls.yytls.top', port: 27004 }
      ])
      const cursorWithExact = parseCursorLogLine(
        failure(
          'api2.cursor.sh',
          'failed to create session: dial tcp us.tls.yytls.top:27001: connect: connection refused'
        ),
        index
      )
      assert.equal(cursorWithExact?.kind, 'failure')
      if (cursorWithExact?.kind === 'failure') {
        assert.equal(cursorWithExact.exactNode, '🇺🇸 美国 02')
        assert.equal(cursorWithExact.transportObservation?.node, '🇺🇸 美国 02')
      }

      const nonCursorOutage = parseCursorLogLine(
        `time="${TIME}" level=warning msg="[TCP] dial 🔍 Google (match Match) 198.18.0.1:60433(Chrome) --> www.google.com:443 error: jp.tls.yytls.top:27004 connect error: context deadline exceeded"`,
        index
      )
      assert.equal(nonCursorOutage?.kind, 'transport-dial-failure')
      if (nonCursorOutage?.kind === 'transport-dial-failure') {
        assert.equal(nonCursorOutage.observation.node, '🇯🇵 日本 02')
      }
    })

    it('skips DNS failures and cancellations instead of blaming the node', () => {
      for (const error of [
        'failed to create session: dns resolve failed: context deadline exceeded',
        'failed to create session: dns resolve failed: all DNS requests failed, first error: opening quic connection',
        'dial tcp: lookup api2.cursor.sh: no such host',
        'context canceled'
      ]) {
        assert.equal(parseCursorLogLine(failure('api2.cursor.sh', error)), undefined, error)
      }
    })

    it('still records node-tunnel resets and EOFs as failures', () => {
      for (const error of [
        'failed to create session: read tcp 192.168.1.12:55013->56.155.134.216:27001: read: connection reset by peer',
        'gpfq1.linuxlh.xin:16617 connect error: unexpected EOF'
      ]) {
        assert.deepEqual(
          parseCursorLogLine(failure('api2.cursor.sh', error)),
          {
            kind: 'failure',
            atMs: AT_MS,
            group: '🎯 Cursor 专用',
            connection: '198.18.0.1:60432>api2.cursor.sh'
          },
          error
        )
      }
    })
  })

  describe('startup lines', () => {
    it('recognises mihomo provider initialization and API listening lines', () => {
      assert.deepEqual(
        parseCursorLogLine(
          `time="${TIME}" level=info msg="Start initial compatible provider default"`
        ),
        { kind: 'startup', atMs: AT_MS }
      )
      assert.deepEqual(
        parseCursorLogLine(
          `time="${TIME}" level=info msg="RESTful API listening at: 127.0.0.1:9090"`
        ),
        { kind: 'startup', atMs: AT_MS }
      )
    })
  })

  it('ignores everything else', () => {
    for (const line of [
      '',
      'not a log line about cursor',
      `time="${TIME}" level=info msg="[UDP] 198.18.0.1:5353(Cursor) --> api2.cursor.sh:443 match Match using DIRECT"`,
      `time="${TIME}" level=debug msg="[TCP] x --> api2.cursor.sh:443 match Match using G[N]"`,
      `time="not-a-time" level=info msg="[TCP] 198.18.0.1:1(Cursor) --> api2.cursor.sh:443 match Match using G[N]"`
    ]) {
      assert.equal(parseCursorLogLine(line), undefined, line)
    }
  })
})

describe('parseCursorClientLogLine', () => {
  const localTs = '2026-12-14 17:10:54.892'
  const expectedMs = Date.parse('2026-12-14T17:10:54.892')

  it('parses socket_reset and stallAborted transport disconnects from Cursor Agent Host logs (both auto-retry on and off)', () => {
    const resetLine = `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=abc decision=RETRY (countAsServerError=false, countAsTransportError=true) {"transportFailureKind":"socket_reset","stallAborted":false}`
    const stallLine = `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=def decision=RETRY (countAsServerError=false, countAsTransportError=true) {"transportFailureKind":"stall","stallAborted":true,"connectCode":"Canceled"}`
    const manualOffLine = `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=ghi decision=THROW RetriableError {"decision":"THROW RetriableError","willRetry":false,"abortOrigin":"none","transportFailureKind":"socket_reset","stallAborted":false,"connectCode":"Unavailable"}`

    assert.deepEqual(parseCursorClientLogLine(resetLine), {
      kind: 'client-disconnect',
      atMs: expectedMs
    })
    assert.deepEqual(parseCursorClientLogLine(stallLine), {
      kind: 'client-disconnect',
      atMs: expectedMs
    })
    assert.deepEqual(parseCursorClientLogLine(manualOffLine), {
      kind: 'client-disconnect',
      atMs: expectedMs
    })
    const withHexReqId = `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=1a2b3c4d-5678 decision=RETRY (countAsServerError=false, countAsTransportError=true) {"transportFailureKind":"socket_reset","stallAborted":false}`
    assert.deepEqual(parseCursorClientLogLine(withHexReqId), {
      kind: 'client-disconnect',
      atMs: expectedMs,
      requestId: '1a2b3c4d-5678'
    })
  })

  it('ignores non-stall Canceled (H2 CANCEL 0x8), ResourceExhausted, owner aborts, local network/DNS errors, and server H2 stream resets', () => {
    for (const line of [
      `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=RETRY (countAsServerError=false, countAsTransportError=true) {"transportFailureKind":"socket_reset","stallAborted":false,"connectCode":"Canceled"}`,
      `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=THROW RetriableError {"abortOrigin":"none","transportFailureKind":"socket_reset","stallAborted":false,"connectCode":"Canceled"}`,
      `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=RETRY (countAsServerError=false, countAsTransportError=true) {"transportFailureKind":"other","stallAborted":false,"connectCode":"ResourceExhausted"}`,
      `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=THROW (countAsServerError=true, countAsTransportError=false) {"transportFailureKind":"socket_reset","stallAborted":false}`,
      `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=THROW RetriableError {"abortOrigin":"owner","transportFailureKind":"socket_reset","stallAborted":false}`,
      `${localTs} [info] unrelated line mentioning socket_reset`,
      '2026-12-15 20:58:04.968 [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true {"transportFailureKind":"socket_reset","connectCause":{"code":"EHOSTUNREACH","name":"Error"}}',
      '2026-12-15 20:58:04.968 [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true {"transportFailureKind":"socket_reset","connectCause":{"code":"ENETUNREACH","name":"Error"}}',
      '2026-12-15 20:58:04.968 [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true {"transportFailureKind":"socket_reset","connectCause":{"code":"ENETDOWN","name":"Error"}}',
      '2026-12-15 20:58:04.968 [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true {"transportFailureKind":"socket_reset","connectCause":{"code":"ENOTFOUND","name":"Error"}}',
      '2026-12-15 20:58:04.968 [warning] [AGENT_ERROR_DIAGNOSTICS] decision=THROW RetriableError {"transportFailureKind":"socket_reset","connectCause":{"code":"EAI_AGAIN","name":"Error"}}',
      '2026-12-16 10:34:24.214 [warning] [AGENT_ERROR_DIAGNOSTICS] decision=THROW RetriableError {"transportFailureKind":"socket_reset","connectCause":{"code":"ERR_HTTP2_STREAM_ERROR","name":"Error"}}',
      '2026-12-16 10:34:24.214 [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true {"transportFailureKind":"socket_reset","errorMessage":"NGHTTP2_INTERNAL_ERROR"}',
      '2026-12-16 10:34:24.214 [warning] [AGENT_ERROR_DIAGNOSTICS] decision=THROW RetriableError {"transportFailureKind":"socket_reset","errorMessage":"NGHTTP2_REFUSED_STREAM"}',
      '2026-12-19 11:03:44.204 [warning] [AGENT_ERROR_DIAGNOSTICS] decision=THROW RetriableError {"transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCause":{"code":"ERR_STREAM_PREMATURE_CLOSE","name":"Error"},"connectCode":"Unknown"}',
      'not-a-timestamp [warning] [AGENT_ERROR_DIAGNOSTICS] countAsTransportError=true {"transportFailureKind":"socket_reset"}'
    ]) {
      assert.equal(parseCursorClientLogLine(line), undefined, line)
    }
  })

  it('admits non-stall Canceled only when it has a requestId and passes optional confirmCanceledAbruptFin corroboration', () => {
    const canceledWithReqId = `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=1a2b3c4d-5678-90ab decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Canceled"}`
    const canceledNoReqId = `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Canceled"}`
    const ownerCanceled = `${localTs} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=1a2b3c4d-5678-90ab decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"owner","connectCode":"Canceled"}`

    assert.equal(parseCursorClientLogLine(canceledWithReqId), undefined)
    assert.equal(
      parseCursorClientLogLine(canceledWithReqId, { confirmCanceledAbruptFin: () => false }),
      undefined
    )

    const observedAtMs: number[] = []
    assert.deepEqual(
      parseCursorClientLogLine(canceledWithReqId, {
        confirmCanceledAbruptFin: (atMs) => {
          observedAtMs.push(atMs)
          return true
        }
      }),
      {
        kind: 'client-disconnect',
        atMs: expectedMs,
        requestId: '1a2b3c4d-5678-90ab'
      }
    )
    assert.deepEqual(observedAtMs, [expectedMs])

    // 缺少合法 requestId 或用户主动取消即使回调返回 true 也严禁放行
    assert.equal(
      parseCursorClientLogLine(canceledNoReqId, { confirmCanceledAbruptFin: () => true }),
      undefined
    )
    assert.equal(
      parseCursorClientLogLine(ownerCanceled, { confirmCanceledAbruptFin: () => true }),
      undefined
    )

    // 合并 abrupt_fin 的 bornAtMs 与 turnStart 的 bornAtMs 时取更早合法值（兼容复用旧 H2 套接字与握手延迟）
    assert.deepEqual(
      parseCursorClientLogLine(canceledWithReqId, {
        confirmCanceledAbruptFin: () => ({ bornAtMs: expectedMs - 1_001_000 }),
        resolveBornAtMs: (_atMs, reqId) =>
          reqId === '1a2b3c4d-5678-90ab' ? expectedMs - 1_003_400 : undefined
      }),
      {
        kind: 'client-disconnect',
        atMs: expectedMs,
        requestId: '1a2b3c4d-5678-90ab',
        bornAtMs: expectedMs - 1_003_400
      }
    )
  })

  it('parses Selected Agent Host turn runtime lines (local and UTC ISO timestamps) for per-request birth time', () => {
    const localStart = `${localTs} [info] Selected Agent Host turn runtime {"runtime":"connect","generationUUID":"fe3b2ee6-9388-467d-840a-38e568b64fb9","actionCase":"resumeAction"}`
    assert.deepEqual(parseCursorClientTurnStartLine(localStart), {
      requestId: 'fe3b2ee6-9388-467d-840a-38e568b64fb9',
      atMs: expectedMs
    })
    const isoStart = `2026-12-21T08:37:28.115Z INFO @anysphere/agent-host:turn-routing: Selected Agent Host turn runtime {"generationUUID":"df582f58-a523-40ce-be27-9c2dcb013f97"}`
    assert.deepEqual(parseCursorClientTurnStartLine(isoStart), {
      requestId: 'df582f58-a523-40ce-be27-9c2dcb013f97',
      atMs: Date.parse('2026-12-21T08:37:28.115Z')
    })
    assert.equal(parseCursorClientTurnStartLine(`${localTs} [info] unrelated line`), undefined)
    assert.equal(
      parseCursorClientTurnStartLine(
        `${localTs} [info] Selected Agent Host turn runtime {"noId":true}`
      ),
      undefined
    )
  })
})

describe('parseCursorMoltenLogLine', () => {
  const ts = '2026-12-16T08:16:20.705Z'
  const expectedMs = Date.parse(ts)

  it('parses timeout and reset agent.turn.outcome lines from Molten logs while excluding ERR_STREAM_PREMATURE_CLOSE', () => {
    const timeoutLine = `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_type":"non_retriable","error_code":"unavailable","transport_error":"timeout"}`
    const resetLine = `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_type":"non_retriable","error_code":"aborted","transport_error":"reset","transport_code":"ECONNRESET"}`
    const prematureLine = `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_type":"non_retriable","error_code":"unknown","transport_error":"reset","transport_code":"ERR_STREAM_PREMATURE_CLOSE"}`

    for (const line of [timeoutLine, resetLine]) {
      assert.deepEqual(
        parseCursorMoltenLogLine(line),
        { kind: 'client-disconnect', atMs: expectedMs },
        line
      )
    }
    const resetWithId = `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_type":"non_retriable","error_code":"aborted","transport_error":"reset","transport_code":"ECONNRESET","request_id":"648eb40c-1234","duration_ms":"581771.8","pre_network_ms":"10964.8"}`
    assert.deepEqual(parseCursorMoltenLogLine(resetWithId), {
      kind: 'client-disconnect',
      atMs: expectedMs,
      requestId: '648eb40c-1234',
      bornAtMs: expectedMs - 570_807
    })
    // 若 h2-close-diag 指示底层复用更老套接字，取更早者
    assert.deepEqual(
      parseCursorMoltenLogLine(resetWithId, {
        resolveBornAtMs: () => expectedMs - 3_031_228
      }),
      {
        kind: 'client-disconnect',
        atMs: expectedMs,
        requestId: '648eb40c-1234',
        bornAtMs: expectedMs - 3_031_228
      }
    )
    assert.equal(parseCursorMoltenLogLine(prematureLine), undefined)
  })

  it('ignores server H2 resets, local unreach/dns, refused, quota errors, and successful Molten outcomes', () => {
    for (const line of [
      `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"internal","transport_error":"http2"}`,
      `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"internal","transport_error":"unreach"}`,
      `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"dns"}`,
      `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"refused"}`,
      `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"resource_exhausted"}`,
      `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unknown"}`,
      `${ts} [engine] info [composer] agent.turn.outcome {"outcome":"success"}`,
      `not-a-timestamp [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"timeout"}`
    ]) {
      assert.equal(parseCursorMoltenLogLine(line), undefined, line)
    }
  })
})

describe('parseCursorAppLogLine', () => {
  const ts = '2026-12-14T11:49:52.544Z'
  const expectedMs = Date.parse(ts)

  it('parses pin starts, confirmed dead, cooldown left, and degraded switch evictions from Sparkle app logs', () => {
    assert.deepEqual(parseCursorAppLogLine(`${ts} [CursorStablePool]: pinned 🇺🇸 美国 02`), {
      kind: 'pool-pin',
      atMs: expectedMs,
      node: '🇺🇸 美国 02'
    })
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: pin lost on 🇺🇸 美国 02, confirmed dead; following the pool's fallback`
      ),
      { kind: 'pool-eviction', atMs: expectedMs, node: '🇺🇸 美国 02', confirmedDead: true }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: pinned 🇯🇵 日本 I1 | AI、Netflix(JP) | 3x (left 🇺🇸 美国 02)`
      ),
      {
        kind: 'pool-eviction',
        atMs: expectedMs,
        node: '🇺🇸 美国 02',
        nextNode: '🇯🇵 日本 I1 | AI、Netflix(JP) | 3x'
      }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: degraded switch 🇯🇵 日本 01 -> 🇯🇵 日本 I1 | AI、Netflix(JP) | 3x (dial-failures, count=6)`
      ),
      {
        kind: 'pool-eviction',
        atMs: expectedMs,
        node: '🇯🇵 日本 01',
        degraded: true,
        nextNode: '🇯🇵 日本 I1 | AI、Netflix(JP) | 3x'
      }
    )
  })

  it('ignores non-eviction pool logs and unrelated app logs', () => {
    for (const line of [
      `${ts} [CursorStablePool]: restored pin on 🇺🇸 美国 02 after a single probe blip`,
      `${ts} [CursorStablePool]: admitted 🇯🇵 日本 01 (api2.cursor.sh 261ms / 258ms, 179 KB/s)`,
      `${ts} [AutoSelectSticky]: confirmed dead 🇺🇸 美国 02`
    ]) {
      assert.equal(parseCursorAppLogLine(line), undefined, line)
    }
  })

  it('parses per-group [group] prefixed CursorStablePool pin and eviction lines', () => {
    const ts = '2026-12-16T12:27:26.638Z'
    const atMs = Date.parse(ts)
    assert.deepEqual(
      parseCursorAppLogLine(`${ts} [CursorStablePool]: [🎯 Cursor 3 专用] pinned JMS-s3`),
      {
        kind: 'pool-pin',
        atMs,
        group: '🎯 Cursor 3 专用',
        node: 'JMS-s3'
      }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: [🎯 Cursor Latest 专用] degraded switch JMS-s3 -> 🇯🇵 日本 02 (dial-failures, count=6)`
      ),
      {
        kind: 'pool-eviction',
        atMs,
        group: '🎯 Cursor Latest 专用',
        node: 'JMS-s3',
        degraded: true,
        nextNode: '🇯🇵 日本 02'
      }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: [🎯 Cursor 主专用] pin lost on 🇯🇵 日本 02, confirmed dead; following the pool's fallback`
      ),
      {
        kind: 'pool-eviction',
        atMs,
        group: '🎯 Cursor 主专用',
        node: '🇯🇵 日本 02',
        confirmedDead: true
      }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: [🎯 Cursor 主专用] rebalanced 日本JP-HY2 -> 新加坡 02 (avoid shared node)`
      ),
      {
        kind: 'pool-pin',
        atMs,
        group: '🎯 Cursor 主专用',
        node: '新加坡 02',
        switched: true
      }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: [🎯 Cursor 主专用] rebalanced 日本JP-HY2 -> 台湾 02 (evacuate degraded node)`
      ),
      {
        kind: 'pool-pin',
        atMs,
        group: '🎯 Cursor 主专用',
        node: '台湾 02',
        switched: true
      }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: [🎯 Cursor 3 专用] switched 越南VN-A -> 🇭🇰 日本 M2 | 深港隧道、Netflix(JP)、AI | 3x (cross-group jitter; short quarantine)`
      ),
      {
        kind: 'pool-pin',
        atMs,
        group: '🎯 Cursor 3 专用',
        node: '🇭🇰 日本 M2 | 深港隧道、Netflix(JP)、AI | 3x',
        switched: true
      }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: [🎯 Cursor 主专用] dial-burst switch 🇯🇵 日本 02 -> 韩国KR-HY2 (dial-burst, count=2)`
      ),
      {
        kind: 'pool-eviction',
        atMs,
        group: '🎯 Cursor 主专用',
        node: '🇯🇵 日本 02',
        nextNode: '韩国KR-HY2'
      }
    )
    assert.deepEqual(
      parseCursorAppLogLine(
        `${ts} [CursorStablePool]: evicted 🇯🇵 日本 02, 🇺🇸 美国 02 (judged dead for 3 consecutive rounds)`
      ),
      {
        kind: 'pool-dead-eviction',
        atMs,
        nodes: ['🇯🇵 日本 02', '🇺🇸 美国 02']
      }
    )
  })
})

describe('Cursor3 agent-host-daemon log support', () => {
  it('parses UTC ISO timestamped [AGENT_ERROR_DIAGNOSTICS] disconnects from daemon.log and excludes Canceled', () => {
    const isoTs = '2026-12-17T04:33:33.263Z'
    const pingTimeout = `${isoTs} WARN @anysphere/agent-client:turn-runner: [AGENT_ERROR_DIAGNOSTICS] requestId=905aad35 decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Unavailable"}`
    assert.deepEqual(parseCursorClientLogLine(pingTimeout), {
      kind: 'client-disconnect',
      atMs: Date.parse(isoTs),
      requestId: '905aad35'
    })

    const canceled = `${isoTs} WARN @anysphere/agent-client:turn-runner: [AGENT_ERROR_DIAGNOSTICS] requestId=bbe5c9aa decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Canceled"}`
    assert.equal(parseCursorClientLogLine(canceled), undefined)
  })

  it('extracts deduplicated absolute agent-host-daemon log paths from molten.log text', () => {
    const text = [
      '2026-12-17T01:00:00.000Z [engine] info spawned agent-host-daemon pid=123 log=/Users/demo/.cursor3/.grok/agent-host-daemon/daemon.log',
      '2026-12-17T02:00:00.000Z [engine] info spawned agent-host-daemon pid=456 log=/Users/demo/.cursor3/.grok/agent-host-daemon/daemon.log',
      '2026-12-17T02:05:00.000Z [engine] info spawned agent-host-daemon pid=789 log=relative/daemon.log',
      '2026-12-17T03:00:00.000Z [engine] info spawned agent-host-daemon pid=999 log=/tmp/other-daemon.log'
    ].join('\n')
    assert.deepEqual(extractMoltenDaemonLogPaths(text), [
      '/Users/demo/.cursor3/.grok/agent-host-daemon/daemon.log',
      '/tmp/other-daemon.log'
    ])
  })
})
