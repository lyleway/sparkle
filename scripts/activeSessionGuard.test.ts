import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  ACTIVE_SESSION_AI_MIN_DELTA_BYTES,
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

  it('ignores idle HTTP/2 & WebSocket keepalive heartbeats, play.googleapis.com telemetry, and loopback/probe noise while flagging real AI streams (>=2KB/s) and bulk transfers', () => {
    const sample1 = {
      connections: [
        {
          id: 'idle-ai',
          upload: 5000,
          download: 9000,
          metadata: { host: 'api2.cursor.sh', process: 'Cursor Helper' }
        },
        {
          id: 'ws-ping-codex',
          upload: 1000,
          download: 2000,
          metadata: { host: 'ws.chatgpt.com', process: 'Codex (Aperitif)' }
        },
        {
          id: 'h2-ping-cursor',
          upload: 2000,
          download: 4000,
          metadata: { host: 'api2geo.cursor.sh', process: 'Cursor Helper (Plugin)' }
        },
        {
          id: 'telemetry-play',
          upload: 0,
          download: 0,
          metadata: { host: 'play.googleapis.com', process: 'agy' }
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
        { ...sample1.connections[1], download: 2152 }, // +152B idle WS ping -> ignored
        { ...sample1.connections[2], download: 4517 }, // +517B idle H2 heartbeat -> ignored
        { ...sample1.connections[3], download: 13242 }, // play.googleapis.com metrics telemetry -> ignored
        { ...sample1.connections[4], download: 2000 + ACTIVE_SESSION_AI_MIN_DELTA_BYTES + 512 },
        { ...sample1.connections[5], download: 200 + ACTIVE_SESSION_AI_MIN_DELTA_BYTES },
        { ...sample1.connections[6], download: 5000 },
        { ...sample1.connections[7], download: 1000 + ACTIVE_SESSION_BULK_DELTA_BYTES },
        {
          id: 'new-ai',
          upload: ACTIVE_SESSION_AI_MIN_DELTA_BYTES + 300,
          download: 0,
          metadata: { host: 'api.anthropic.com', process: 'claude' }
        },
        {
          id: 'tiny-new-ping',
          upload: 58,
          download: 0,
          metadata: { host: 'api2.cursor.sh', process: 'Cursor Helper' }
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

  it('sparkle_use_system_rm bypasses Homebrew rm wrappers without interfering with sandbox rm stubs', () => {
    const loginHomeLib = join(import.meta.dirname, 'lib', 'login-home.sh')
    const tmp = mkdtempSync(join(tmpdir(), 'sparkle-rm-guard-test-'))
    try {
      const stubRm = join(tmp, 'rm')
      writeFileSync(stubRm, '#!/bin/bash\necho "SANDBOX_STUB_RM:$*"\n')
      chmodSync(stubRm, 0o755)
      // 1) Custom sandbox PATH rm stub MUST remain untouched
      const sandboxOut = execFileSync(
        '/bin/bash',
        ['-c', `PATH="${tmp}:/usr/bin:/bin"; source "${loginHomeLib}"; sparkle_use_system_rm; rm -f /nonexistent`],
        { encoding: 'utf8' }
      )
      assert.match(sandboxOut, /SANDBOX_STUB_RM:-f \/nonexistent/)

      // 2) Simulated /opt/homebrew/bin/rm wrapper via PATH (if present on host) resolves to /bin/rm function
      const hostOut = execFileSync(
        '/bin/bash',
        [
          '-c',
          `source "${loginHomeLib}"; sparkle_use_system_rm; type -t rm; rm -f "${join(tmp, 'does-not-exist')}"`
        ],
        { encoding: 'utf8' }
      )
      const resolved = hostOut.trim()
      assert.ok(resolved === 'function' || resolved === 'file', `unexpected rm type: ${resolved}`)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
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

    // 4. Monitor offline + /connections growing AI stream (>=2KB/s) -> exit 2; tiny keepalive ping (128B) -> exit 0
    monitorRunning = false
    let mode: 'stream' | 'keepalive' | 'idle' = 'stream'
    sockServer = createServer((_req, res) => {
      connTick += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      const download =
        mode === 'stream'
          ? connTick * ACTIVE_SESSION_AI_MIN_DELTA_BYTES
          : mode === 'keepalive'
            ? connTick * 128
            : 1024
      res.end(
        JSON.stringify({
          connections: [
            {
              id: 'ai-1',
              upload: 100,
              download,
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

    mode = 'keepalive'
    const rKeepalive = await runCli([], offlineEnv)
    assert.equal(rKeepalive.code, 0)
    assert.match(rKeepalive.stderr, /PASS/)

    mode = 'idle'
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
