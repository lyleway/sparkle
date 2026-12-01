#!/usr/bin/env tsx
// [INPUT] scripts/sparkleStaleMihomoSocketHygieneCore.ts (POS: 僵尸 socket 的判定与删除决策) ·
//         SPARKLE_MIHOMO_SOCKET · SPARKLE_NONINTERACTIVE · osascript（权限不足时的一次限时提权）
// [OUTPUT] 控制器 socket 探测失败（ECONNREFUSED 等）时删除残留文件；删不掉只告警，退出码仍为 0
// [POS] 升级静默阶段里的卫生步骤。此时 GUI 与内核已停，所以提权既不能无限期等人，也不能在非交互模式下弹框。
import { execFileSync } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import http from 'node:http'
import {
  formatStaleMihomoApiSocketAction,
  removeStaleMihomoApiSocket
} from './sparkleStaleMihomoSocketHygieneCore'

const SOCKET_PATH = process.env.SPARKLE_MIHOMO_SOCKET ?? '/tmp/sparkle-mihomo-api.sock'

function probeSocket(): Promise<string | null> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath: SOCKET_PATH,
        path: '/connections',
        method: 'GET',
        headers: { Host: 'localhost' },
        timeout: 2000
      },
      (res) => {
        res.resume()
        resolve(
          res.statusCode && res.statusCode >= 200 && res.statusCode < 500
            ? null
            : `status=${res.statusCode}`
        )
      }
    )
    req.on('error', (error) => {
      resolve(error instanceof Error ? error.message : String(error))
    })
    req.on('timeout', () => {
      req.destroy(new Error('probe timeout'))
    })
    req.end()
  })
}

/** 到点由 Node 杀掉 osascript 并抛错，调用方据此放弃而不是继续等一个没人应答的密码框。 */
function removeWithAdminPrompt(socketPath: string, timeoutMs: number): void {
  const quotedPath = socketPath.replace(/'/g, "'\\''")
  execFileSync(
    'osascript',
    ['-e', `do shell script "rm -f '${quotedPath}'" with administrator privileges`],
    { stdio: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL' }
  )
}

async function main(): Promise<void> {
  const exists = existsSync(SOCKET_PATH)
  const probeError = exists ? await probeSocket() : null
  const input = { exists, probeError }

  const action = formatStaleMihomoApiSocketAction(SOCKET_PATH, input)
  if (!action) {
    console.log(`[sparkle-socket-hygiene] OK socket=${SOCKET_PATH} exists=${exists}`)
    return
  }

  const outcome = removeStaleMihomoApiSocket(SOCKET_PATH, {
    unlink: unlinkSync,
    adminRemove: removeWithAdminPrompt,
    nonInteractive: process.env.SPARKLE_NONINTERACTIVE === '1'
  })
  if (outcome.kind === 'left-in-place') {
    console.error(`[sparkle-socket-hygiene] WARN: left ${SOCKET_PATH} in place: ${outcome.reason}`)
    return
  }
  console.log(
    `[sparkle-socket-hygiene] ${action}${outcome.kind === 'removed-with-admin' ? ' (admin rm)' : ''}`
  )
}

void main().catch((error) => {
  const msg = error instanceof Error ? error.message : String(error)
  console.error(`[sparkle-socket-hygiene] FAIL: ${msg}`)
  process.exit(1)
})
