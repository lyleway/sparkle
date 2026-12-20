import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  ACTIVE_SESSION_BULK_DELTA_BYTES,
  evaluateActiveSessionGate,
  findActiveStreamingConnections,
  findRunningMonitorSessions
} from './activeSessionGuardCore'
import { assertNothingChanged, EXIT, assertExit } from './testing/installAssertions'
import { InstallSandbox } from './testing/installSandbox'
import { OLD_BUNDLE, serviceWorld } from './testing/installWorld'

const CLI_PATH = join(import.meta.dirname, 'active-session-guard.mts')
const TSX_BIN = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx')

function runCli(args: readonly string[], env: Record<string, string | undefined>) {
  return new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(TSX_BIN, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('close', (code) => resolve({ code, stderr }))
  })
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
}

describe('activeSessionGuardCore', () => {
  it('extracts only running monitor sessions safely', () => {
    assert.deepEqual(findRunningMonitorSessions(undefined), [])
    assert.deepEqual(findRunningMonitorSessions({ snapshot: { attributionByStableId: null } }), [])
    assert.deepEqual(
      findRunningMonitorSessions({
        snapshot: {
          attributionByStableId: {
            a: {
              client: 'Cursor-Zhu-data',
              proxyNode: '🇯🇵 日本 02',
              conversation: { id: '12345678-aaaa' },
              ownOutcome: { kind: 'running' }
            },
            b: { ownOutcome: { kind: 'completed' } },
            c: { ownOutcome: { kind: 'disconnected' } }
          }
        }
      }),
      [{ client: 'Cursor-Zhu-data', conversationShort: '12345678', proxyNode: '🇯🇵 日本 02' }]
    )
  })

  it('ignores idle HTTP/2 keepalive and loopback/probe noise while flagging growing AI streams and bulk transfers', () => {
    const sample1 = {
      connections: [
        {
          id: 'idle-ai',
          upload: 5000,
          download: 9000,
          metadata: { host: 'api2.cursor.sh', process: 'Cursor Helper' }
        },
        {
          id: 'live-ai',
          upload: 1000,
          download: 2000,
          metadata: { host: 'agentn.global.api5.cursor.sh', process: 'Cursor Helper (Plugin)' }
        },
        {
          id: 'live-agy',
          upload: 100,
          download: 200,
          metadata: { host: 'example.net', process: 'agy' }
        },
        {
          id: 'probe',
          upload: 100,
          download: 200,
          chains: ['__sparkle_mail_probe__'],
          metadata: { host: 'dl.google.com', process: 'Sparkle' }
        },
        {
          id: 'bulk',
          upload: 0,
          download: 1000,
          metadata: { host: 'objects.githubusercontent.com', process: 'git-remote-http' }
        }
      ]
    }
    const sample2 = {
      connections: [
        { ...sample1.connections[0] },
        { ...sample1.connections[1], download: 2512 },
        { ...sample1.connections[2], download: 350 },
        { ...sample1.connections[3], download: 5000 },
        { ...sample1.connections[4], download: 1000 + ACTIVE_SESSION_BULK_DELTA_BYTES },
        {
          id: 'new-ai',
          upload: 300,
          download: 0,
          metadata: { host: 'api.anthropic.com', process: 'claude' }
        }
      ]
    }
    const active = findActiveStreamingConnections(sample1, sample2)
    assert.deepEqual(
      active.map((item) => [item.id, item.reason]),
      [
        ['bulk', 'bulk-transfer'],
        ['live-ai', 'ai-stream'],
        ['new-ai', 'ai-stream'],
        ['live-agy', 'ai-process']
      ]
    )
    assert.equal(evaluateActiveSessionGate({ force: false, runningSessions: [], activeConnections: active }).allowed, false)
    assert.deepEqual(evaluateActiveSessionGate({ force: true, runningSessions: [], activeConnections: active }), {
      allowed: true,
      forced: true,
      reasons: []
    })
  })
})

describe('active-session-guard.mts CLI & installer integration', () => {
  let server: Server | undefined
  let sockServer: Server | undefined
  let tmpDir: string | undefined
  let sandbox: InstallSandbox | undefined

  afterEach(async () => {
    await closeServer(server)
    await closeServer(sockServer)
    server = undefined
    sockServer = undefined
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true })
      tmpDir = undefined
    }
    sandbox?.dispose()
    sandbox = undefined
  })

  it('blocks on running monitor session and on growing /connections stream while allowing idle keepalive and --force', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sparkle-guard-test-'))
    const sockPath = join(tmpDir, 'mihomo.sock')
    let monitorRunning = true
    let connTick = 0

    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          snapshot: {
            attributionByStableId: monitorRunning
              ? { r1: { client: 'Cursor3-data', conversation: { id: 'abcdef1234' }, ownOutcome: { kind: 'running' } } }
              : {}
          }
        })
      )
    })
    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', resolve)
    })
    const addr = server.address() as { port: number }
    const baseEnv = {
      SPARKLE_MONITOR_STATE_URL: `http://127.0.0.1:${addr.port}/api/state`,
      SPARKLE_MIHOMO_SOCKET: sockPath,
      SPARKLE_CONFIG: join(tmpDir, 'missing-config.yaml'),
      SPARKLE_SERVICE_SOCKET: join(tmpDir, 'missing-service.sock'),
      SPARKLE_FORCE_UPGRADE: undefined
    }

    // 1. Monitor reports running session -> exit 2
    const r1 = await runCli([], baseEnv)
    assert.equal(r1.code, 2)
    assert.match(r1.stderr, /monitor running: Cursor3-data conv=abcdef12/)

    // 2. --force bypasses with explicit warning -> exit 0
    const rForce = await runCli(['--force'], baseEnv)
    assert.equal(rForce.code, 0)
    assert.match(rForce.stderr, /WARN: bypassed via --force/)

    // 3. Unknown flag rejected -> exit 1
    const rBad = await runCli(['--forc'], baseEnv)
    assert.equal(rBad.code, 1)
    assert.match(rBad.stderr, /unknown argument/)

    // 4. Monitor offline + /connections growing AI stream -> exit 2; idle keepalive -> exit 0
    monitorRunning = false
    let growing = true
    sockServer = createServer((_req, res) => {
      connTick += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          connections: [
            {
              id: 'ai-1',
              upload: 100,
              download: growing ? connTick * 1024 : 1024,
              metadata: { host: 'api2.cursor.sh', process: 'Cursor Helper' }
            }
          ]
        })
      )
    })
    await new Promise<void>((resolve) => {
      sockServer!.listen(sockPath, resolve)
    })
    const offlineEnv = { ...baseEnv, SPARKLE_MONITOR_STATE_URL: 'http://127.0.0.1:1/api/state' }

    const rStream = await runCli([], offlineEnv)
    assert.equal(rStream.code, 2)
    assert.match(rStream.stderr, /ai-stream: Cursor Helper -> api2\.cursor\.sh/)

    growing = false
    const rIdle = await runCli([], offlineEnv)
    assert.equal(rIdle.code, 0)
    assert.match(rIdle.stderr, /PASS/)
  })

  it('refuses install-sparkle-local.sh on active session even with SPARKLE_FORCE_REINSTALL=1, and allows --force', async () => {
    sandbox = new InstallSandbox(serviceWorld())
    const blocked = await sandbox.run({ SIM_ACTIVE_SESSION: '1', SPARKLE_FORCE_REINSTALL: '1' })
    assertExit(blocked, EXIT.failed)
    assert.match(blocked.output, /active session guard blocked install/)
    assertNothingChanged(sandbox, OLD_BUNDLE.version)

    const forced = await sandbox.run({ SIM_ACTIVE_SESSION: '1', SPARKLE_FORCE_UPGRADE: '1' })
    assertExit(forced, EXIT.ok)
    assert.match(forced.output, /WARN: active session guard bypassed/)
  })
})
