#!/usr/bin/env tsx
// [INPUT] scripts/activeSessionGuardCore.ts (POS: 运行会话硬门禁纯逻辑) ·
//         scripts/lib/serviceSignedRequest.ts (POS: 脚本侧调用 sparkle-service 的唯一签名实现) ·
//         --force / SPARKLE_FORCE_UPGRADE=1 · SPARKLE_MONITOR_STATE_URL · SPARKLE_MIHOMO_SOCKET
// [OUTPUT] 退出码 0 放行（无运行会话，或显式 --force / SPARKLE_FORCE_UPGRADE=1 强制放行并告警）·
//          退出码 2 拒绝（检测到运行会话或活跃传输）· 退出码 1 非法参数
// [POS] agent-sparkle-upgrade.sh 与 install-sparkle-local.sh 共用的停核前运行会话硬门禁 CLI；
//       纯只读（仅 GET monitor /api/state 与 mihomo /connections），绝不修改任何状态或中断连接。
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  evaluateActiveSessionGate,
  findActiveStreamingConnections,
  findRunningMonitorSessions,
  type MihomoConnectionsSnapshot
} from './activeSessionGuardCore'
import {
  callService,
  requestOverSocket,
  serviceAuthPath,
  serviceSocketPath
} from './lib/serviceSignedRequest'

const MONITOR_STATE_URL =
  process.env.SPARKLE_MONITOR_STATE_URL ?? 'http://127.0.0.1:17389/api/state'
const DIRECT_SOCKET = process.env.SPARKLE_MIHOMO_SOCKET ?? '/tmp/sparkle-mihomo-api.sock'
const SERVICE_SOCKET = serviceSocketPath()
const SERVICE_AUTH_PATH = serviceAuthPath()
const SPARKLE_CONFIG_PATH =
  process.env.SPARKLE_CONFIG ??
  path.join(process.env.HOME ?? '', 'Library/Application Support/sparkle/config.yaml')
const REQUEST_TIMEOUT_MS = 2_000
const SAMPLE_GAP_MS = 1_000

function parseArgs(argv: readonly string[]): { force: boolean } {
  let force = process.env.SPARKLE_FORCE_UPGRADE === '1'
  for (const arg of argv) {
    if (arg === '--force') {
      force = true
    } else {
      console.error(`[active-session-guard] FAIL: unknown argument: ${arg} (supported: --force)`)
      process.exit(1)
    }
  }
  return { force }
}

async function fetchMonitorState(): Promise<unknown | undefined> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await fetch(MONITOR_STATE_URL, { signal: controller.signal })
      if (!response.ok) {
        return undefined
      }
      return (await response.json()) as unknown
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return undefined
  }
}

function prefersServiceMode(): boolean {
  if (existsSync(SPARKLE_CONFIG_PATH)) {
    const configText = readFileSync(SPARKLE_CONFIG_PATH, 'utf8')
    if (/corePermissionMode:\s*service/i.test(configText)) {
      return true
    }
  }
  return existsSync(SERVICE_SOCKET) && !existsSync(DIRECT_SOCKET)
}

async function readConnectionsViaService(): Promise<MihomoConnectionsSnapshot | undefined> {
  if (!existsSync(SERVICE_SOCKET) || !existsSync(SERVICE_AUTH_PATH)) {
    return undefined
  }
  const res = await callService({
    method: 'GET',
    pathWithQuery: '/core/controller/connections',
    socketPath: SERVICE_SOCKET,
    authPath: SERVICE_AUTH_PATH,
    timeoutMs: REQUEST_TIMEOUT_MS
  })
  if (res.statusCode < 200 || res.statusCode >= 300) {
    return undefined
  }
  return JSON.parse(res.body.toString('utf8')) as MihomoConnectionsSnapshot
}

async function readConnectionsViaDirect(): Promise<MihomoConnectionsSnapshot | undefined> {
  if (!existsSync(DIRECT_SOCKET)) {
    return undefined
  }
  const res = await requestOverSocket({
    socketPath: DIRECT_SOCKET,
    method: 'GET',
    path: '/connections',
    timeoutMs: REQUEST_TIMEOUT_MS
  })
  if (res.statusCode < 200 || res.statusCode >= 300) {
    return undefined
  }
  return JSON.parse(res.body.toString('utf8')) as MihomoConnectionsSnapshot
}

async function readConnectionsOnce(): Promise<MihomoConnectionsSnapshot | undefined> {
  const tryOrder = prefersServiceMode()
    ? [readConnectionsViaService, readConnectionsViaDirect]
    : [readConnectionsViaDirect, readConnectionsViaService]
  for (const fn of tryOrder) {
    try {
      const snap = await fn()
      if (snap) {
        return snap
      }
    } catch {
      // try next controller path
    }
  }
  return undefined
}

async function main(): Promise<void> {
  const { force } = parseArgs(process.argv.slice(2))
  if (force) {
    console.error(
      '[active-session-guard] WARN: bypassed via --force / SPARKLE_FORCE_UPGRADE=1 — active sessions may be interrupted'
    )
    process.exit(0)
  }

  const [monitorState, firstConnections] = await Promise.all([
    fetchMonitorState(),
    readConnectionsOnce()
  ])
  if (monitorState === undefined) {
    console.error(
      '[active-session-guard] note: monitor /api/state unreachable — checking mihomo /connections only'
    )
  }
  let secondConnections: MihomoConnectionsSnapshot | undefined
  if (firstConnections) {
    await sleep(SAMPLE_GAP_MS)
    secondConnections = (await readConnectionsOnce()) ?? (await readConnectionsOnce())
  }

  const runningSessions = findRunningMonitorSessions(monitorState)
  const activeConnections =
    firstConnections && secondConnections
      ? findActiveStreamingConnections(firstConnections, secondConnections)
      : []

  const result = evaluateActiveSessionGate({
    force: false,
    runningSessions,
    activeConnections
  })
  if (!result.allowed) {
    console.error(
      '[active-session-guard] BLOCKED: active session(s) detected — refusing to stop/upgrade Sparkle:'
    )
    for (const reason of result.reasons) {
      console.error(`  - ${reason}`)
    }
    console.error(
      '[active-session-guard] Wait until idle, or re-run with --force / SPARKLE_FORCE_UPGRADE=1 to override.'
    )
    process.exit(2)
  }

  const detail = firstConnections
    ? 'no running sessions or active streams'
    : 'no active proxy controller and no running monitor sessions'
  console.error(`[active-session-guard] PASS (${detail})`)
}

void main().catch((error) => {
  const msg = error instanceof Error ? error.message : String(error)
  console.error(`[active-session-guard] FAIL: ${msg}`)
  process.exit(1)
})
