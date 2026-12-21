import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import { setImmediate as nextMacrotask } from 'node:timers/promises'
import type { ClientDisconnectWaveVerdict } from './cursorClientDisconnectGuardCore'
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

    // startClientDisconnectGuard 幂等启动且不阻塞事件循环退出
    mod.startClientDisconnectGuard(deps)
    mod.startClientDisconnectGuard(deps)
    mod.stopClientDisconnectGuard()
  })
})
