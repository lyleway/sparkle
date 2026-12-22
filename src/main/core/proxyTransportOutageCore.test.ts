import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildProxyEndpointIndex,
  CORRELATED_OUTAGE_MIN_NODES,
  createProxyTransportOutageTracker,
  EMPTY_PROXY_ENDPOINT_INDEX,
  extractProxyDialErrorEndpoint,
  extractProxyDialErrorNode,
  HOST_CIRCUIT_OPEN_MS,
  OUTAGE_EPISODE_MERGE_MS,
  parseProxyTransportDialError,
  resolveProxyEndpointNode
} from './proxyTransportOutageCore'

const BASE_MS = Date.parse('2026-12-22T02:00:00.000Z')
const MIN = 60_000

const coreWarningLine = (
  atMs: number,
  group: string,
  srcPort: number,
  dst: string,
  err: string
): string =>
  `time="${new Date(atMs).toISOString()}" level=warning msg="[TCP] dial ${group} (match Match) 198.18.0.1:${srcPort}(Chrome) --> ${dst} error: ${err}"`

const livePayload = (group: string, srcPort: number, dst: string, err: string): string =>
  `[TCP] dial ${group} (match Match) 198.18.0.1:${srcPort}(Chrome) --> ${dst} error: ${err}`

describe('buildProxyEndpointIndex & resolveProxyEndpointNode', () => {
  it('builds conflict-free exact host:port and unique domain-port maps while rejecting conflicts and IP-literal ports', () => {
    const index = buildProxyEndpointIndex([
      null,
      { name: '', server: 'a.example.com', port: 443 },
      { name: 'bad-port', server: 'a.example.com', port: 70_000 },
      { name: '🇯🇵 日本 02', server: 'JP.tls.yytls.top', port: 27004 },
      { name: '🇹🇼 台湾 02', server: 'tw.tls.yytls.top', port: 27005 },
      { name: '🇺🇸 美国 02', server: 'us.tls.yytls.top', port: 27001 },
      { name: 'IP节点', server: '45.77.12.34', port: 28001 },
      // 共享端口 443：精确 host:port 唯一，但绝不进入 uniqueDomainPort
      { name: '共享端口A', server: 'a.shared.example.com', port: 443 },
      { name: '共享端口B', server: 'b.shared.example.com', port: 443 },
      // 完全冲突的同 host:port：两边都必须剔除，宁漏不误
      { name: '冲突1', server: 'dup.example.com', port: 9001 },
      { name: '冲突2', server: 'dup.example.com', port: 9001 }
    ])

    // 精确匹配（忽略大小写）
    assert.equal(resolveProxyEndpointNode('jp.tls.yytls.top', 27004, index), '🇯🇵 日本 02')
    assert.equal(resolveProxyEndpointNode('45.77.12.34', 28001, index), 'IP节点')
    assert.equal(resolveProxyEndpointNode('a.shared.example.com', 443, index), '共享端口A')
    // 解析后 IP 命中全订阅唯一域名端口
    assert.equal(resolveProxyEndpointNode('18.167.96.56', 27005, index), '🇹🇼 台湾 02')
    // 纯 IP 节点端口不进入 uniqueDomainPort（防止其他 IP 的同端口误归因）
    assert.equal(resolveProxyEndpointNode('99.99.99.99', 28001, index), undefined)
    // 共享端口绝不瞎猜
    assert.equal(resolveProxyEndpointNode('1.2.3.4', 443, index), undefined)
    // 同 host:port 重名冲突双方均剔除
    assert.equal(resolveProxyEndpointNode('dup.example.com', 9001, index), undefined)
    // 非法端口/空主机
    assert.equal(resolveProxyEndpointNode('', 27004, index), undefined)
    assert.equal(resolveProxyEndpointNode('jp.tls.yytls.top', 0, index), undefined)
  })
})

describe('extractProxyDialErrorEndpoint & parseProxyTransportDialError', () => {
  const index = buildProxyEndpointIndex([
    { name: '🇯🇵 日本 02', server: 'jp.tls.yytls.top', port: 27004 },
    { name: '🇹🇼 台湾 02', server: 'tw.tls.yytls.top', port: 27005 },
    { name: 'IPv6节点', server: '2606:4700::1', port: 8443 }
  ])

  it('extracts proxy server endpoints across IPv4/domain/IPv6 while excluding destination host:port', () => {
    assert.deepEqual(
      extractProxyDialErrorEndpoint(
        'failed to create session: dial tcp 18.167.96.56:27005: connect: connection refused',
        'api2.cursor.sh',
        443
      ),
      { host: '18.167.96.56', port: 27005 }
    )
    assert.deepEqual(
      extractProxyDialErrorEndpoint(
        'jp.tls.yytls.top:27004 connect error: context deadline exceeded',
        'github.com',
        443
      ),
      { host: 'jp.tls.yytls.top', port: 27004 }
    )
    assert.deepEqual(
      extractProxyDialErrorEndpoint(
        'dial tcp [2606:4700::1]:8443: i/o timeout',
        'example.com',
        443
      ),
      { host: '2606:4700::1', port: 8443 }
    )
    // 若错误里的地址与目标站点完全一致（说明不是代理端点），严格排除
    assert.equal(
      extractProxyDialErrorEndpoint('dial tcp api2.cursor.sh:443: i/o timeout', 'api2.cursor.sh', 443),
      undefined
    )
    assert.equal(
      extractProxyDialErrorNode(
        'failed to create session: dial tcp 18.167.96.56:27005: connect: connection refused',
        'api2.cursor.sh',
        443,
        index
      ),
      '🇹🇼 台湾 02'
    )
    assert.equal(
      extractProxyDialErrorNode('dial tcp 18.167.96.56:27005: i/o timeout', 'a.com', 443, undefined),
      undefined
    )
    assert.equal(
      extractProxyDialErrorNode(
        'dial tcp 18.167.96.56:27005: i/o timeout',
        'a.com',
        443,
        EMPTY_PROXY_ENDPOINT_INDEX
      ),
      undefined
    )
  })

  it('parses offline core warning lines and live payloads while ignoring direct/internal groups, local network errors, and target HTTP errors', () => {
    const offline = parseProxyTransportDialError(
      coreWarningLine(
        BASE_MS,
        '🔍 Google',
        50001,
        'www.google.com:443',
        'jp.tls.yytls.top:27004 connect error: context deadline exceeded'
      ),
      index
    )
    assert.deepEqual(offline, {
      atMs: BASE_MS,
      group: '🔍 Google',
      connection: '198.18.0.1:50001>www.google.com',
      endpointHost: 'jp.tls.yytls.top',
      endpointPort: 27004,
      node: '🇯🇵 日本 02',
      configuredServer: 'jp.tls.yytls.top'
    })

    const live = parseProxyTransportDialError(
      livePayload(
        '自动选择',
        50002,
        'github.com:443',
        'failed to create session: dial tcp 18.167.96.56:27005: connect: connection refused'
      ),
      index,
      BASE_MS + 1000
    )
    assert.equal(live?.node, '🇹🇼 台湾 02')
    assert.equal(live?.configuredServer, 'tw.tls.yytls.top')
    assert.equal(live?.endpointHost, '18.167.96.56')

    // 无法唯一映射到节点时仍保留 endpointHost/Port 供物理入口双端口熔断，node 为 undefined
    const unmapped = parseProxyTransportDialError(
      livePayload(
        '自动选择',
        50003,
        'github.com:443',
        '45.77.12.34:443 connect error: dial tcp 45.77.12.34:443: i/o timeout'
      ),
      index,
      BASE_MS + 2000
    )
    assert.equal(unmapped?.node, undefined)
    assert.equal(unmapped?.endpointHost, '45.77.12.34')
    assert.equal(unmapped?.endpointPort, 443)

    // 对称覆盖 Trojan/VLESS/VMess 的 connect error: read tcp ... connection reset by peer 以及无 (ProcessName) 告警
    const rstWithoutProc = parseProxyTransportDialError(
      `time="${new Date(BASE_MS + 3000).toISOString()}" level=warning msg="[TCP] dial 🔍 Google (match DomainSuffix/googleapis.com) 198.18.0.1:55468 --> play.googleapis.com:443 error: jp.tls.yytls.top:27004 connect error: read tcp 10.203.80.168:55471->3.112.245.152:27004: read: connection reset by peer"`,
      index
    )
    assert.equal(rstWithoutProc?.node, '🇯🇵 日本 02')
    assert.equal(rstWithoutProc?.endpointHost, 'jp.tls.yytls.top')
    assert.equal(rstWithoutProc?.endpointPort, 27004)

    for (const ignored of [
      // 直连策略组（如 Ⓜ️ 微软服务 走 DIRECT）解析出目标站 IP 时的裸 dial tcp 必须严格排除，防止污染跨入口联动豁免
      coreWarningLine(
        BASE_MS,
        'Ⓜ️ 微软服务',
        55140,
        'www.msedge.net:443',
        'dial tcp 204.79.197.197:443: i/o timeout'
      ),
      coreWarningLine(
        BASE_MS,
        'DIRECT',
        1,
        'a.com:443',
        '1.2.3.4:27004 connect error: dial tcp 1.2.3.4:27004: i/o timeout'
      ),
      coreWarningLine(
        BASE_MS,
        '🎯 全球直连',
        1,
        'a.com:443',
        '1.2.3.4:27004 connect error: dial tcp 1.2.3.4:27004: i/o timeout'
      ),
      coreWarningLine(
        BASE_MS,
        '🍎 苹果服务',
        1,
        'a.com:443',
        '1.2.3.4:27004 connect error: dial tcp 1.2.3.4:27004: i/o timeout'
      ),
      coreWarningLine(
        BASE_MS,
        '__sparkle_probe__',
        1,
        'a.com:443',
        '1.2.3.4:27004 connect error: dial tcp 1.2.3.4:27004: i/o timeout'
      ),
      coreWarningLine(
        BASE_MS,
        '🔍 Google',
        1,
        'a.com:443',
        '1.2.3.4:27004 connect error: dial tcp 1.2.3.4:27004: connect: network is unreachable'
      ),
      coreWarningLine(
        BASE_MS,
        '🔍 Google',
        1,
        'a.com:443',
        'x509: certificate signed by unknown authority'
      ),
      livePayload('🔍 Google', 1, 'a.com:443', 'dial tcp 1.2.3.4:27004: i/o timeout') // missing fallbackAtMs
    ]) {
      assert.equal(parseProxyTransportDialError(ignored, index), undefined, ignored)
    }
  })
})

describe('createProxyTransportOutageTracker', () => {
  const obs = (
    atMs: number,
    node: string | undefined,
    endpointHost: string,
    endpointPort: number,
    connId: number,
    configuredServer?: string
  ) => ({
    atMs,
    group: '🔍 Google',
    connection: `198.18.0.1:${50000 + connId}>www.google.com`,
    endpointHost,
    endpointPort,
    ...(node ? { node } : {}),
    ...(configuredServer ? { configuredServer } : {})
  })

  it('triggers single-node outage only after >=5 distinct connections spanning >=3 distinct minutes, merges within 60m, and triggers again after >60m', () => {
    const tracker = createProxyTransportOutageTracker()
    // 同 1 分钟内 6 条不同连接（仅跨 1 分钟 < 3 分钟）→ 不触发
    for (let i = 0; i < 6; i += 1) {
      assert.equal(
        tracker.recordFailure(obs(BASE_MS + i * 1000, '🇯🇵 日本 02', 'jp.tls.yytls.top', 27004, i))
          .episodeTriggered,
        undefined
      )
    }
    // 跨到第 2 分钟（2 分钟 < 3 分钟）→ 仍不触发
    assert.equal(
      tracker.recordFailure(obs(BASE_MS + MIN, '🇯🇵 日本 02', 'jp.tls.yytls.top', 27004, 10))
        .episodeTriggered,
      undefined
    )
    // 跨到第 3 分钟（累计 >=5 连接、跨 3 分钟）→ 精确触发第 1 次宕机波段
    const ep1 = tracker.recordFailure(
      obs(BASE_MS + 2 * MIN, '🇯🇵 日本 02', 'jp.tls.yytls.top', 27004, 11)
    )
    assert.deepEqual(ep1.episodeTriggered, { node: '🇯🇵 日本 02', atMs: BASE_MS + 2 * MIN })

    // 60 分钟归并窗内继续报错 → 不重复触发
    const epMerged = tracker.recordFailure(
      obs(BASE_MS + 30 * MIN, '🇯🇵 日本 02', 'jp.tls.yytls.top', 27004, 12)
    )
    assert.equal(epMerged.episodeTriggered, undefined)

    // 超过 60 分钟后出现新一波跨 3 分钟 >=5 连接 → 触发第 2 次宕机波段
    const wave2Start = BASE_MS + 30 * MIN + OUTAGE_EPISODE_MERGE_MS + MIN
    for (let m = 0; m < 3; m += 1) {
      for (let c = 0; c < 2; c += 1) {
        const res = tracker.recordFailure(
          obs(
            wave2Start + m * MIN + c * 1000,
            '🇯🇵 日本 02',
            'jp.tls.yytls.top',
            27004,
            100 + m * 10 + c
          )
        )
        if (m === 2 && c === 0) {
          assert.deepEqual(res.episodeTriggered, {
            node: '🇯🇵 日本 02',
            atMs: wave2Start + 2 * MIN
          })
        } else {
          assert.equal(res.episodeTriggered, undefined)
        }
      }
    }
  })

  it('suppresses correlated outages across >=3 distinct endpointHosts in 60s, while NOT suppressing 3 ports on 1 dying physical host', () => {
    assert.equal(CORRELATED_OUTAGE_MIN_NODES, 3)

    // 1) 3 个不同物理入口在 60s 内同时报错（公司出口/运营商级抖动）→ 豁免
    const ispTracker = createProxyTransportOutageTracker()
    ispTracker.recordFailure(obs(BASE_MS, '节点A', '1.1.1.1', 27001, 1))
    ispTracker.recordFailure(obs(BASE_MS + 10_000, '节点B', '2.2.2.2', 27002, 2))
    const thirdHost = ispTracker.recordFailure(obs(BASE_MS + 20_000, '节点C', '3.3.3.3', 27003, 3))
    assert.equal(thirdHost.episodeTriggered, undefined)
    assert.equal(thirdHost.hostCircuitOpened, undefined)

    // 2) 同一物理机 gpfq1.linuxlh.xin 上 3 个不同端口同时崩掉 → 仅 1 个 endpointHost，绝不被误判为运营商联动，立刻触发物理入口熔断
    const singleHostTracker = createProxyTransportOutageTracker()
    singleHostTracker.recordFailure(obs(BASE_MS, '端口1', 'gpfq1.linuxlh.xin', 20001, 1))
    const secondPort = singleHostTracker.recordFailure(
      obs(BASE_MS + 5_000, '端口2', 'gpfq1.linuxlh.xin', 20002, 2)
    )
    assert.deepEqual(secondPort.hostCircuitOpened, ['gpfq1.linuxlh.xin'])
    const thirdPort = singleHostTracker.recordFailure(
      obs(BASE_MS + 10_000, '端口3', 'gpfq1.linuxlh.xin', 20003, 3)
    )
    assert.equal(thirdPort.hostCircuitOpened, undefined)
    assert.equal(singleHostTracker.isHostCircuitOpen('gpfq1.linuxlh.xin', BASE_MS + 15_000), true)
  })

  it('never trips host circuit breaker on single-port failures, trips 5m breaker on >=2 distinct ports (matching both IP and configured server), and expires cleanly', () => {
    const tracker = createProxyTransportOutageTracker()
    // 单端口反复失败 10 次（保护同 IP 健康兄弟端口，如 🇹🇼 台湾 02）→ 绝不熔断物理入口
    for (let i = 0; i < 10; i += 1) {
      const res = tracker.recordFailure(
        obs(BASE_MS + i * 1000, '🇹🇼 台湾 02', '18.167.96.56', 27005, i, 'tw.tls.yytls.top')
      )
      assert.equal(res.hostCircuitOpened, undefined)
    }
    assert.equal(tracker.isHostCircuitOpen('18.167.96.56', BASE_MS + 20_000), false)
    assert.equal(tracker.isHostCircuitOpen('tw.tls.yytls.top', BASE_MS + 20_000), false)

    // 60s 内同一 IP 的第 2 个不同端口也失败 → 同时熔断物理 IP 与涉及的配置域名 5 分钟
    const opened = tracker.recordFailure(
      obs(BASE_MS + 25_000, '🇯🇵 日本 02', '18.167.96.56', 27004, 99, 'jp.tls.yytls.top')
    )
    assert.deepEqual(
      [...(opened.hostCircuitOpened ?? [])].sort(),
      ['18.167.96.56', 'jp.tls.yytls.top', 'tw.tls.yytls.top']
    )
    assert.equal(tracker.isHostCircuitOpen('18.167.96.56', BASE_MS + 30_000), true)
    assert.equal(tracker.isHostCircuitOpen('jp.tls.yytls.top', BASE_MS + 30_000), true)
    assert.equal(
      tracker.isHostCircuitOpen('other-alias.example.com', BASE_MS + 30_000, ['18.167.96.56']),
      true
    )
    assert.equal(tracker.getOpenCircuitHosts(BASE_MS + 30_000).length, 3)

    // 5 分钟后自动恢复，永不永久拉黑
    const expiredAt = BASE_MS + 25_000 + HOST_CIRCUIT_OPEN_MS
    assert.equal(tracker.isHostCircuitOpen('18.167.96.56', expiredAt), false)
    assert.equal(tracker.getOpenCircuitHosts(expiredAt).length, 0)

    tracker.prune(expiredAt + 120 * MIN)
    tracker.reset()
    assert.equal(tracker.getOpenCircuitHosts(BASE_MS).length, 0)
  })
})
