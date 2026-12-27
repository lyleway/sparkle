import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as nextMacrotask, setTimeout as delay } from 'node:timers/promises'
import type { ClientDisconnectWaveVerdict } from './cursorClientDisconnectGuardCore'
import { clearCursorH2CloseDiagCache } from './cursorH2CloseDiag'
import { parseCursorClientLogLine, parseCursorMoltenLogLine } from './cursorNodeEvidenceParse'
import type { LogSourceFile } from './cursorNodeEvidenceStore'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { poolNodeNameOf } from './cursorStablePoolCore'
import { CURSOR_HEALTH_SETTLE_MS } from './cursorStablePoolHealthCore'
import type * as DisconnectRuntime from './cursorStablePoolHealthDisconnect'

const T0 = Date.parse('2026-12-21T08:00:00.000Z')
const JP = poolNodeNameOf('日本JP-HY2')
const KR = poolNodeNameOf('韩国KR-HY2')

const agentHostLine = (atMs: number, reqId: string): string =>
  `${new Date(atMs).toISOString()} WARN @anysphere/agent-client:turn-runner: [AGENT_ERROR_DIAGNOSTICS] requestId=${reqId} decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Unavailable"}`

const agentHostCanceledLine = (atMs: number, reqId: string): string =>
  `${new Date(atMs).toISOString()} WARN @anysphere/agent-client:turn-runner: [AGENT_ERROR_DIAGNOSTICS] requestId=${reqId} decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","errorName":"ConnectError","connectCode":"Canceled"}`

const moltenTimeoutLine = (atMs: number, reqId: string): string =>
  `${new Date(atMs).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"timeout","request_id":"${reqId}"}`

describe('cursorStablePoolHealthDisconnect', () => {
  let root = ''
  let cursorBidiOptimize = true
  let powerReady = true
  let mod: typeof DisconnectRuntime

  const makeSource = (key: string, filePath: string, group: string, isMolten = false): LogSourceFile => ({
    key,
    filePath,
    size: 0,
    mtimeMs: T0,
    parse: (line) => {
      const event = isMolten ? parseCursorMoltenLogLine(line) : parseCursorClientLogLine(line)
      return event ? { ...event, group } : undefined
    }
  })

  before(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sparkle-disconnect-guard-'))
    mock.module('../utils/dirs', {
      exports: {
        dataDir: () => path.join(root, 'data'),
        logDir: () => path.join(root, 'logs')
      }
    })
    mock.module('../config', {
      exports: {
        getAppConfig: async () => ({ cursorBidiOptimize })
      }
    })
    mock.module('./systemPowerGuard', {
      exports: {
        isSystemPowerReady: () => powerReady
      }
    })
    delete require.cache[require.resolve('./cursorStablePoolHealthDisconnect')]
    mod = require('./cursorStablePoolHealthDisconnect') as typeof DisconnectRuntime
  })

  after(() => {
    mod.stopClientDisconnectGuard()
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    cursorBidiOptimize = true
    powerReady = true
    clearCursorH2CloseDiagCache()
    mod.stopClientDisconnectGuard()
  })

  it('seeks existing hot files to EOF on bootstrap (zero historical replay), tails appends via stat without re-discovery, and deduplicates daemon+molten', async () => {
    const dir = mkdtempSync(path.join(root, 'tail-'))
    const daemonFile = path.join(dir, 'daemon.log')
    const moltenFile = path.join(dir, 'molten.log')
    // 存量热文件即使已有新鲜断流，首次接入也必须跳过历史
    writeFileSync(
      daemonFile,
      `${agentHostLine(T0 - 1_000, '00000000-0001')}\n${agentHostLine(T0 - 500, '00000000-0002')}\n`,
      'utf8'
    )
    writeFileSync(moltenFile, `${moltenTimeoutLine(T0 - 200, '00000000-0003')}\n`, 'utf8')

    let listCalls = 0
    const listSources = async (): Promise<LogSourceFile[]> => {
      listCalls += 1
      return [
        makeSource('cursor-client:daemon:Cursor3:' + daemonFile, daemonFile, CURSOR_3_DEDICATED_GROUP_NAME, false),
        makeSource('cursor-client:Cursor3-data/molten/logs/molten.log', moltenFile, CURSOR_3_DEDICATED_GROUP_NAME, true)
      ]
    }
    const waves: ClientDisconnectWaveVerdict[] = []
    const deps: DisconnectRuntime.ClientDisconnectGuardDeps = {
      getActiveNode: (group) => (group === CURSOR_3_DEDICATED_GROUP_NAME ? JP : KR),
      getActiveSinceMs: () => T0 - CURSOR_HEALTH_SETTLE_MS - 10_000,
      isInLocalNetworkGrace: () => false,
      onWave: async (verdict) => {
        waves.push(verdict)
        return true
      }
    }

    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0, listSources), [])
    assert.equal(listCalls, 1)

    // 同一 requestId（复现 648eb40c）双写 daemon + molten → 绝不误触发；且普通 molten 增长不触发额外目录重枚举
    appendFileSync(daemonFile, `${agentHostLine(T0 + 2_000, '648eb40c-0001')}\n`, 'utf8')
    appendFileSync(moltenFile, `${moltenTimeoutLine(T0 + 2_500, '648eb40c-0001')}\n`, 'utf8')
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 10_000, listSources), [])
    assert.equal(listCalls, 1)

    // 再新增一条 molten 断流，仍不触发全目录重扫（listCalls 保持 1）
    appendFileSync(moltenFile, `${moltenTimeoutLine(T0 + 11_000, 'a1b2c3d4-0002')}\n`, 'utf8')
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 20_000, listSources), [])
    assert.equal(listCalls, 1)

    // 再过 15s 防抖期，波次落地触发回调（count=2）
    const fired = await mod.pollClientDisconnectsOnce(deps, T0 + 30_000, listSources)
    assert.deepEqual(fired, [
      { group: CURSOR_3_DEDICATED_GROUP_NAME, node: JP, count: 2, atMs: T0 + 11_000 }
    ])
    assert.deepEqual(waves, fired)
  })

  it('discovers newly spawned daemon.log directly from molten.log delta lines without re-scanning dirs, and retries when onWave returns false', async () => {
    const dir = mkdtempSync(path.join(root, 'delta-'))
    const moltenFile = path.join(dir, 'molten.log')
    const newDaemonFile = path.join(dir, 'daemon-new.log')
    writeFileSync(moltenFile, '', 'utf8')

    let listCalls = 0
    const listSources = async (): Promise<LogSourceFile[]> => {
      listCalls += 1
      return [
        makeSource('cursor-client:Cursor3-data/molten/logs/molten.log', moltenFile, CURSOR_3_DEDICATED_GROUP_NAME, true)
      ]
    }
    const outcomes = [false, true]
    const seen: ClientDisconnectWaveVerdict[] = []
    const deps: DisconnectRuntime.ClientDisconnectGuardDeps = {
      getActiveNode: () => JP,
      getActiveSinceMs: () => T0 - CURSOR_HEALTH_SETTLE_MS - 10_000,
      isInLocalNetworkGrace: () => false,
      onWave: async (verdict) => {
        seen.push(verdict)
        return outcomes.shift() ?? true
      }
    }

    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0, listSources), [])
    assert.equal(listCalls, 1)

    // 新 daemon.log 通过 molten.log 增量行直接挂载，零额外目录枚举
    writeFileSync(
      newDaemonFile,
      `${agentHostLine(T0 + 2_000, 'd1d1d1d1-0001')}\n${agentHostLine(T0 + 2_500, 'd2d2d2d2-0002')}\n`,
      'utf8'
    )
    appendFileSync(
      moltenFile,
      `${new Date(T0 + 2_000).toISOString()} [engine] info spawned agent-host-daemon pid=77 log=${newDaemonFile}\n`,
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 10_000, listSources), [])
    assert.equal(listCalls, 1)

    // 下一轮（T0+20s，距 T0+2.5s 已满 15s 防抖）读取新 daemon.log 并触发第 1 次切换（返回 false → 10s 短退避）；listCalls 仍为 1
    const first = await mod.pollClientDisconnectsOnce(deps, T0 + 20_000, listSources)
    assert.equal(listCalls, 1)
    assert.equal(first.length, 1)
    await nextMacrotask()
    // 退避 10s 内（T0+29s）不重放
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 29_000, listSources), [])
    // 10s 后重试并切换成功（返回 true → 锁 60s 冷却）
    const retry = await mod.pollClientDisconnectsOnce(deps, T0 + 30_000, listSources)
    assert.equal(retry.length, 1)
    await nextMacrotask()
    assert.equal(seen.length, 2)
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 40_000, listSources), [])
  })

  it('respects 60s settle grace, ignores non-pool nodes, clears pending waves on local-network grace, and handles disabled/power/deleted files', async () => {
    const dir = mkdtempSync(path.join(root, 'guards-'))
    const logFile = path.join(dir, 'agent.log')
    writeFileSync(logFile, '', 'utf8')

    let activeNode = JP
    let activeSinceMs = T0 - 5_000
    let inLocalGrace = false
    let sourcePresent = true
    const listSources = async (): Promise<LogSourceFile[]> =>
      sourcePresent
        ? [makeSource('cursor-client:Cursor-Latest/logs/agent.log', logFile, CURSOR_LATEST_DEDICATED_GROUP_NAME)]
        : []

    const deps: DisconnectRuntime.ClientDisconnectGuardDeps = {
      getActiveNode: () => activeNode,
      getActiveSinceMs: () => activeSinceMs,
      isInLocalNetworkGrace: () => inLocalGrace,
      onWave: async () => true
    }

    // Bootstrap empty file
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0, listSources), [])

    // 1. 站稳期 60s 内断流忽略
    appendFileSync(logFile, `${agentHostLine(T0 + 1_000, 'settle-1')}\n${agentHostLine(T0 + 1_500, 'settle-2')}\n`, 'utf8')
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 20_000, listSources), [])

    // 2. 非稳定池手动节点忽略
    activeSinceMs = T0 - CURSOR_HEALTH_SETTLE_MS - 10_000
    activeNode = 'manual-node'
    appendFileSync(logFile, `${agentHostLine(T0 + 21_000, 'man-1')}\n${agentHostLine(T0 + 21_500, 'man-2')}\n`, 'utf8')
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 40_000, listSources), [])

    // 3. 本机断网宽限期清空待决波次且推进偏移，宽限期结束后不补切
    activeNode = KR
    inLocalGrace = true
    appendFileSync(logFile, `${agentHostLine(T0 + 41_000, 'net-1')}\n${agentHostLine(T0 + 41_500, 'net-2')}\n`, 'utf8')
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 45_000, listSources), [])
    inLocalGrace = false
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 75_000, listSources), [])

    // 4. cursorBidiOptimize === false / powerReady === false 均静默跳过
    cursorBidiOptimize = false
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 80_000, listSources), [])
    cursorBidiOptimize = true
    powerReady = false
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 85_000, listSources), [])
    powerReady = true

    // 5. 文件删除后平滑跳过不抛错，clearClientDisconnectGroup 不影响兄弟组
    rmSync(logFile)
    sourcePresent = false
    assert.deepEqual(await mod.pollClientDisconnectsOnce(deps, T0 + 90_000, listSources), [])
    mod.clearClientDisconnectGroup(CURSOR_DEDICATED_GROUP_NAME)
  })

  it('guards against concurrent poll re-entrancy and discards in-flight results when reset mid-poll', async () => {
    let releaseList = (): void => undefined
    const waitList = new Promise<LogSourceFile[]>((resolve) => {
      releaseList = () => resolve([])
    })
    let calls = 0
    const slowList = async (): Promise<LogSourceFile[]> => {
      calls += 1
      return waitList
    }
    const deps: DisconnectRuntime.ClientDisconnectGuardDeps = {
      getActiveNode: () => JP,
      getActiveSinceMs: () => 0,
      isInLocalNetworkGrace: () => false,
      onWave: async () => true
    }

    const p1 = mod.pollClientDisconnectsOnce(deps, T0, slowList)
    const p2 = mod.pollClientDisconnectsOnce(deps, T0 + 100, slowList)
    // 让 getAppConfig() 微任务先落地，确保 reset 发生在 slowList 挂起中途
    await nextMacrotask()
    mod.resetClientDisconnectGuard()
    releaseList()
    assert.deepEqual(await Promise.all([p1, p2]), [[], []])
    assert.equal(calls, 1)

    // startClientDisconnectGuard 幂等启动并在待决波次临近到期时通过单次 flushTimer 精准唤醒
    const liveDir = mkdtempSync(path.join(root, 'wakeup-'))
    const liveLog = path.join(liveDir, 'agent.log')
    writeFileSync(liveLog, '', 'utf8')
    const liveNow = Date.now()
    const liveWaves: ClientDisconnectWaveVerdict[] = []
    const liveDeps: DisconnectRuntime.ClientDisconnectGuardDeps = {
      getActiveNode: () => JP,
      getActiveSinceMs: () => liveNow - CURSOR_HEALTH_SETTLE_MS - 30_000,
      isInLocalNetworkGrace: () => false,
      onWave: async (verdict) => {
        liveWaves.push(verdict)
        return true
      },
      h2DiagPath: path.join(liveDir, 'missing.jsonl')
    }
    const liveSources = async (): Promise<LogSourceFile[]> => [
      makeSource('cursor-client:Cursor-Latest/logs/agent.log', liveLog, CURSOR_LATEST_DEDICATED_GROUP_NAME)
    ]
    mod.startClientDisconnectGuard(liveDeps)
    mod.startClientDisconnectGuard(liveDeps)
    assert.deepEqual(await mod.pollClientDisconnectsOnce(liveDeps, liveNow, liveSources), [])
    // 写入距今 14.95s 前的 2 条断流，nextFlushDelayMs ≈ 50ms -> 触发 flushTimer 回调唤醒 runScheduledPoll
    appendFileSync(
      liveLog,
      `${agentHostLine(liveNow - 14_960, 'aa111111-0001')}\n${agentHostLine(liveNow - 14_950, 'bb222222-0002')}\n`,
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(liveDeps, liveNow, liveSources), [])
    await delay(120)
    assert.equal(liveWaves.length, 1)
    mod.stopClientDisconnectGuard()
  })

  it('corroborates Canceled abrupt TCP FIN (17:33:59) end-to-end while ignoring GOAWAY (16:24:47), missing diag file, and cross-group abrupt FIN waves', async () => {
    const latestHost1 = path.join(
      root,
      'Cursor-Latest-data',
      'logs',
      '20261221T080000',
      'window1',
      'exthost',
      'anysphere.cursor-agent-host'
    )
    const latestHost2 = path.join(
      root,
      'Cursor-Latest-data',
      'logs',
      '20261221T080000',
      'window2',
      'exthost',
      'anysphere.cursor-agent-host'
    )
    const cursor3MoltenDir = path.join(root, 'Cursor3-data', 'molten', 'logs')
    mkdirSync(latestHost1, { recursive: true })
    mkdirSync(latestHost2, { recursive: true })
    mkdirSync(cursor3MoltenDir, { recursive: true })

    const wb3Log = path.join(latestHost1, 'Cursor Agent Host.wb3.log')
    const wb4Log = path.join(latestHost2, 'Cursor Agent Host.wb4.log')
    const moltenLog = path.join(cursor3MoltenDir, 'molten.log')
    const cursor3DaemonLog = path.join(root, 'cursor3-live-daemon.log')
    const h2DiagFile = path.join(root, 'h2-close-diag.jsonl')

    writeFileSync(wb3Log, '', 'utf8')
    writeFileSync(wb4Log, '', 'utf8')
    writeFileSync(moltenLog, '', 'utf8')
    utimesSync(wb3Log, T0 / 1000, T0 / 1000)
    utimesSync(wb4Log, T0 / 1000, T0 / 1000)
    utimesSync(moltenLog, T0 / 1000, T0 / 1000)

    const waves: ClientDisconnectWaveVerdict[] = []
    let diagPath = path.join(root, 'missing-h2-diag.jsonl')
    const makeDeps = (): DisconnectRuntime.ClientDisconnectGuardDeps => ({
      getActiveNode: (group) => (group === CURSOR_LATEST_DEDICATED_GROUP_NAME ? JP : KR),
      getActiveSinceMs: () => T0 - CURSOR_HEALTH_SETTLE_MS - 10_000,
      isInLocalNetworkGrace: () => false,
      onWave: async (verdict) => {
        waves.push(verdict)
        return true
      },
      h2DiagPath: diagPath
    })

    // 1. 首次接入零历史回放（走真实默认 listCursorClientLogs）
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0), [])

    // 2. h2-close-diag.jsonl 缺失时安全降级：两条 Canceled 均被忽略
    appendFileSync(wb3Log, `${agentHostCanceledLine(T0 + 2_000, '11111111-0001')}\n`, 'utf8')
    appendFileSync(wb4Log, `${agentHostCanceledLine(T0 + 2_100, '11111111-0002')}\n`, 'utf8')
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 10_000), [])
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 25_000), [])
    assert.equal(waves.length, 0)

    // 3. 16:24:47 服务端 GOAWAY 排水：sawGoaway=true -> 0 触发
    diagPath = h2DiagFile
    writeFileSync(
      h2DiagFile,
      [
        JSON.stringify({
          ts: T0 + 30_000,
          pid: 5001,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: true
        }),
        JSON.stringify({
          ts: T0 + 30_002,
          pid: 5001,
          home: '.cursor-latest',
          event: 'session_close',
          sawGoaway: true,
          socketEnd: true
        })
      ].join('\n') + '\n',
      'utf8'
    )
    appendFileSync(wb3Log, `${agentHostCanceledLine(T0 + 30_010, '22222222-0001')}\n`, 'utf8')
    appendFileSync(wb4Log, `${agentHostCanceledLine(T0 + 30_080, '22222222-0002')}\n`, 'utf8')
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 35_000), [])
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 50_000), [])
    assert.equal(waves.length, 0)

    // 4. 17:33:59 代理节点未发 GOAWAY 直接 TCP FIN 强拆（2 窗口同节点）：15s 防抖后触发切换
    appendFileSync(
      h2DiagFile,
      [
        JSON.stringify({
          ts: T0 + 60_000,
          pid: 76424,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false
        }),
        JSON.stringify({
          ts: T0 + 60_001,
          pid: 76424,
          home: '.cursor-latest',
          event: 'stream_rst',
          rstCode: 8,
          gotResponse: true
        }),
        JSON.stringify({
          ts: T0 + 60_150,
          pid: 73999,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false
        }),
        JSON.stringify({
          ts: T0 + 60_151,
          pid: 73999,
          home: '.cursor-latest',
          event: 'stream_rst',
          rstCode: 8,
          gotResponse: true
        })
      ].join('\n') + '\n',
      'utf8'
    )
    utimesSync(h2DiagFile, (T0 + 60_500) / 1000, (T0 + 60_500) / 1000)
    appendFileSync(wb3Log, `${agentHostCanceledLine(T0 + 60_010, '33333333-0001')}\n`, 'utf8')
    appendFileSync(wb4Log, `${agentHostCanceledLine(T0 + 60_160, '33333333-0002')}\n`, 'utf8')
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 65_000), [])
    const fired = await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 76_000)
    assert.deepEqual(fired, [
      {
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        node: JP,
        count: 2,
        atMs: T0 + 60_160
      }
    ])
    assert.equal(waves.length, 1)
    await nextMacrotask()

    // 5. 跨组同时强拆（Latest on JP + Cursor3 通过 molten.log 增量行动态挂载的 daemon.log on KR 5s 内同断）-> 15s 跨组防抖拦截，零误切
    // 先在 T0+126s 完成常规 60s 重枚举，确保 T0+145s 的 daemon.log 必须走增量 onLine 动态挂载路径
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 126_000), [])
    writeFileSync(cursor3DaemonLog, '', 'utf8')
    appendFileSync(
      moltenLog,
      `${new Date(T0 + 140_000).toISOString()} [engine] info spawned agent-host-daemon pid=88 log=${cursor3DaemonLog}\n`,
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 145_000), [])

    appendFileSync(
      h2DiagFile,
      [
        JSON.stringify({
          ts: T0 + 150_000,
          pid: 80001,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false
        }),
        JSON.stringify({
          ts: T0 + 150_001,
          pid: 80001,
          home: '.cursor-latest',
          event: 'stream_rst',
          rstCode: 8,
          gotResponse: true
        }),
        JSON.stringify({
          ts: T0 + 153_000,
          pid: 80002,
          home: '.cursor3',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false
        }),
        JSON.stringify({
          ts: T0 + 153_001,
          pid: 80002,
          home: '.cursor3',
          event: 'stream_rst',
          rstCode: 8,
          gotResponse: true
        })
      ].join('\n') + '\n',
      'utf8'
    )
    utimesSync(h2DiagFile, (T0 + 154_000) / 1000, (T0 + 154_000) / 1000)
    appendFileSync(wb3Log, `${agentHostCanceledLine(T0 + 150_010, '44444444-0001')}\n`, 'utf8')
    appendFileSync(wb4Log, `${agentHostCanceledLine(T0 + 150_050, '44444444-0002')}\n`, 'utf8')
    appendFileSync(
      cursor3DaemonLog,
      `${agentHostCanceledLine(T0 + 153_010, '55555555-0001')}\n`,
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 155_000), [])
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 175_000), [])
    assert.equal(waves.length, 1, 'cross-group simultaneous abrupt FIN must not trigger switch')
  })

  it('blocks lingering pre-switch connections from blaming the successor node (17:33:59 regression, with and without h2-close-diag) while still switching on cold-boot pre-existing connections and genuine post-switch failures', async () => {
    const latestHost = path.join(
      root,
      'Cursor-Latest-data',
      'logs',
      '20261221T090000',
      'window1',
      'exthost',
      'anysphere.cursor-agent-host'
    )
    const cursor3MoltenDir = path.join(root, 'Cursor3-data', 'molten', 'logs')
    mkdirSync(latestHost, { recursive: true })
    mkdirSync(cursor3MoltenDir, { recursive: true })

    const agentLog = path.join(latestHost, 'Cursor Agent Host.born.log')
    const moltenLog = path.join(cursor3MoltenDir, 'molten.log')
    const h2DiagFile = path.join(root, 'h2-born-diag.jsonl')
    writeFileSync(agentLog, '', 'utf8')
    writeFileSync(moltenLog, '', 'utf8')
    writeFileSync(h2DiagFile, '', 'utf8')
    utimesSync(agentLog, T0 / 1000, T0 / 1000)
    utimesSync(moltenLog, T0 / 1000, T0 / 1000)

    let switchedAtMs = T0 - 16 * 60_000
    let diagPath = h2DiagFile
    const waves: ClientDisconnectWaveVerdict[] = []
    const makeDeps = (): DisconnectRuntime.ClientDisconnectGuardDeps => ({
      getActiveNode: () => KR,
      getActiveSinceMs: () => T0 - 16 * 60_000,
      getActiveSwitchedAtMs: () => switchedAtMs,
      isInLocalNetworkGrace: () => false,
      onWave: async (verdict) => {
        waves.push(verdict)
        return true
      },
      h2DiagPath: diagPath
    })

    // 首次接入零历史回放
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0), [])

    // 场景 1（复现 17:33:59）：16m 前由 日本-优化2 切到 KR；3 条连接分别出生在切叶前 7s、前 3s 与切叶后 307ms（<5s 握手重叠）-> 全部拦下，零误切 KR
    const failAt = T0 + 1_000
    writeFileSync(
      h2DiagFile,
      [
        JSON.stringify({
          ts: failAt - 6,
          pid: 73999,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false,
          ageMs: failAt - 6 - (switchedAtMs - 7_000)
        }),
        JSON.stringify({
          ts: failAt - 5,
          pid: 73999,
          home: '.cursor-latest',
          event: 'stream_rst',
          rstCode: 8,
          gotResponse: true
        }),
        JSON.stringify({
          ts: failAt + 94,
          pid: 34235,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false,
          ageMs: failAt + 94 - (switchedAtMs - 3_000)
        }),
        JSON.stringify({
          ts: failAt + 95,
          pid: 34235,
          home: '.cursor-latest',
          event: 'stream_rst',
          rstCode: 8,
          gotResponse: true
        }),
        JSON.stringify({
          ts: failAt + 194,
          pid: 76424,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false,
          ageMs: failAt + 194 - (switchedAtMs + 307)
        }),
        JSON.stringify({
          ts: failAt + 195,
          pid: 76424,
          home: '.cursor-latest',
          event: 'stream_rst',
          rstCode: 8,
          gotResponse: true
        })
      ].join('\n') + '\n',
      'utf8'
    )
    utimesSync(h2DiagFile, (failAt + 500) / 1000, (failAt + 500) / 1000)
    appendFileSync(
      agentLog,
      [
        agentHostCanceledLine(failAt, 'aa173359-0001'),
        agentHostCanceledLine(failAt + 100, 'aa173359-0002'),
        agentHostCanceledLine(failAt + 200, 'aa173359-0003')
      ].join('\n') + '\n',
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 5_000), [])
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 25_000), [])
    assert.equal(waves.length, 0, 'pre-switch lingering connections must never blame successor KR')

    // 场景 2（无 h2-close-diag 时）：靠 Selected Agent Host turn runtime 与 Molten duration_ms 照样拦截切叶前老连接
    diagPath = path.join(root, 'absent-h2.jsonl')
    switchedAtMs = T0 + 30_000
    appendFileSync(
      agentLog,
      [
        `${new Date(T0 + 28_000).toISOString()} INFO Selected Agent Host turn runtime {"generationUUID":"bb222222-0001"}`,
        `${new Date(T0 + 29_000).toISOString()} INFO Selected Agent Host turn runtime {"generationUUID":"bb222222-0002"}`
      ].join('\n') + '\n',
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 35_000), [])
    appendFileSync(
      agentLog,
      [
        agentHostLine(T0 + 95_000, 'bb222222-0001'),
        agentHostLine(T0 + 95_200, 'bb222222-0002')
      ].join('\n') + '\n',
      'utf8'
    )
    appendFileSync(
      moltenLog,
      `${new Date(T0 + 95_400).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"timeout","request_id":"cc333333-0001","duration_ms":"80000","pre_network_ms":"5000"}\n` +
        `${new Date(T0 + 95_600).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"timeout","request_id":"cc333333-0002","duration_ms":"80000","pre_network_ms":"5000"}\n`,
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 100_000), [])
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 120_000), [])
    assert.equal(waves.length, 0, 'turnStart and molten duration_ms must protect successor without h2 diag')

    // 场景 3（GUI 冷启动未发生切叶：switchedAtMs = 0）：即使老连接出生在 1 小时前，真断流仍正常触发快切
    switchedAtMs = 0
    appendFileSync(
      moltenLog,
      `${new Date(T0 + 130_000).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"timeout","request_id":"dd444444-0001","duration_ms":"3600000"}\n` +
        `${new Date(T0 + 130_500).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"timeout","request_id":"dd444444-0002","duration_ms":"3600000"}\n`,
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 135_000), [])
    const coldFired = await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 150_000)
    assert.equal(coldFired.length, 1)
    assert.equal(coldFired[0].group, CURSOR_3_DEDICATED_GROUP_NAME)
    await nextMacrotask()

    // 场景 4（真实切叶后新建连接断流：bornAtMs >= switchedAtMs + 5s）：精准放行触发切换
    switchedAtMs = T0 + 160_000
    appendFileSync(
      agentLog,
      [
        `${new Date(T0 + 170_000).toISOString()} INFO Selected Agent Host turn runtime {"generationUUID":"ee555555-0001"}`,
        `${new Date(T0 + 171_000).toISOString()} INFO Selected Agent Host turn runtime {"generationUUID":"ee555555-0002"}`,
        agentHostLine(T0 + 230_000, 'ee555555-0001'),
        agentHostLine(T0 + 230_200, 'ee555555-0002')
      ].join('\n') + '\n',
      'utf8'
    )
    assert.deepEqual(await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 235_000), [])
    const postFired = await mod.pollClientDisconnectsOnce(makeDeps(), T0 + 250_000)
    assert.equal(postFired.length, 1)
    assert.equal(postFired[0].group, CURSOR_LATEST_DEDICATED_GROUP_NAME)
  })
})
