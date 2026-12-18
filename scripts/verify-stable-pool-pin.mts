#!/usr/bin/env tsx
// [INPUT] cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池 `select` 单控制面在位守卫控制器) ·
//         cursorStablePoolCore::poolNodeNameOf (POS: Cursor 稳定池的纯逻辑) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME (POS: Sparkle 分组命名的唯一出处) ·
//         mihomoIsolatedHarness::reserveFreePorts/startMihomo/startSocksNode… (POS: 隔离内核端到端夹具)
// [OUTPUT] pnpm run verify:pool-pin [内核路径]: 退出码 0 = `select` 单控制面守卫与真实 mihomo 内核契约成立
// [POS] Cursor 稳定池 `select` 单控制面在位守卫对真实 mihomo 内核的端到端校验（隔离实例，约 15 秒；只接触自己创建的进程、端口与目录）。

import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { StablePoolPinDeps } from '../src/main/core/cursorStablePoolPin'
import {
  closeServer,
  requireCoreBinary,
  reserveFreePorts,
  say,
  startHttpTarget,
  startMihomo,
  startSocksNode,
  waitFor,
  type RunningCore
} from './mihomoIsolatedHarness'

const requireSource = createRequire(import.meta.url)
const { createStablePoolPin } = requireSource(
  '../src/main/core/cursorStablePoolPin'
) as typeof import('../src/main/core/cursorStablePoolPin')
const { poolNodeNameOf } = requireSource(
  '../src/main/core/cursorStablePoolCore'
) as typeof import('../src/main/core/cursorStablePoolCore')
const { CURSOR_DEDICATED_GROUP_NAME: GROUP } = requireSource(
  '../src/main/core/cursorProxyGroup'
) as typeof import('../src/main/core/cursorProxyGroup')

const ROOT = path.resolve(import.meta.dirname, '..')
const PROBE_HOST = 'probe.test'
const PROBE_URL = `http://${PROBE_HOST}/`
const [FIRST, SECOND, THIRD] = ['甲', '乙', '丙'].map(poolNodeNameOf)
const STEP_TIMEOUT_MS = 15_000

interface Member {
  name: string
  port: number
}

interface Pool {
  controllerPort: number
  mixedPort: number
  members: readonly Member[]
}

function buildConfig({ controllerPort, mixedPort, members }: Pool): string {
  const names = members.map((member) => member.name)
  return [
    `mixed-port: ${mixedPort}`,
    `external-controller: 127.0.0.1:${controllerPort}`,
    'allow-lan: false',
    'mode: rule',
    'log-level: info',
    'ipv6: false',
    'profile: { store-selected: true }',
    'proxies:',
    ...members.map(
      (member) =>
        `  - { name: ${member.name}, type: socks5, server: 127.0.0.1, port: ${member.port} }`
    ),
    'proxy-groups:',
    `  - { name: ${GROUP}, type: select, proxies: [${names.join(', ')}] }`,
    'rules:',
    `  - MATCH,${GROUP}`
  ].join('\n')
}

const groupRoute = `/proxies/${encodeURIComponent(GROUP)}`

const groupState = (core: RunningCore): Promise<ControllerGroupDetail> =>
  core.getJson<ControllerGroupDetail>(groupRoute)

const probeOnce = async (core: RunningCore, node: string): Promise<boolean> => {
  const result = await core.request(
    'GET',
    `/proxies/${encodeURIComponent(node)}/delay?url=${encodeURIComponent(PROBE_URL)}&timeout=1500`
  )
  return result.status === 200 && ((JSON.parse(result.text) as { delay?: number }).delay ?? 0) > 0
}

function createDeps(core: RunningCore, log: string[]): StablePoolPinDeps {
  return {
    loadGroup: () => groupState(core),
    probe: async (node) => {
      if (await probeOnce(core, node)) {
        return true
      }
      await sleep(300)
      return probeOnce(core, node)
    },
    select: async (node) => {
      const result = await core.request('PUT', groupRoute, { name: node })
      assert.equal(result.status, 204, 'select 切换成员应返回 204')
    },
    failover: async (failedNode) => {
      const state = await groupState(core)
      for (const candidate of state.all) {
        if (candidate === failedNode) continue
        if (await probeOnce(core, candidate)) {
          const result = await core.request('PUT', groupRoute, { name: candidate })
          assert.equal(result.status, 204)
          log.push(`confirmed-dead:${failedNode}->${candidate}`)
          say(`控制器 确认死亡 ${failedNode} -> ${candidate}`)
          return true
        }
      }
      return false
    },
    log: async (message) => {
      log.push(message)
      say(`控制器 ${message}`)
    }
  }
}

async function runScenario(
  core: RunningCore,
  alive: Map<string, boolean>,
  reloadWithout: (node: string) => Promise<void>
): Promise<void> {
  const { version } = JSON.parse((await core.request('GET', '/version')).text) as ControllerVersion
  say(`内核 ${version} 就绪`)
  const log: string[] = []
  const pin = createStablePoolPin(createDeps(core, log))

  say('阶段 1：select 冷启动默认落首个成员，稳态探活无切换')
  await waitFor(async () => (await groupState(core)).now === FIRST, STEP_TIMEOUT_MS, '默认首个成员')
  await pin.pollOnce({ probeActive: true })
  assert.equal((await groupState(core)).now, FIRST)
  assert.equal(log.length, 0)

  say('阶段 2：持续死亡 → 两轮独立复测双挂 → 切换至存活备选乙')
  alive.set(FIRST, false)
  await pin.pollOnce({ probeActive: true })
  assert.equal((await groupState(core)).now, SECOND)
  assert.ok(log.includes(`confirmed-dead:${FIRST}->${SECOND}`))

  say('阶段 3：原节点甲恢复，select 出口纹丝不动绝不回切')
  alive.set(FIRST, true)
  assert.equal(await probeOnce(core, FIRST), true)
  await pin.pollOnce({ probeActive: true })
  assert.equal((await groupState(core)).now, SECOND)

  say('阶段 4：全池不可达（本机静默断网）→ 找不到健康替补时原地保底不乱切')
  alive.set(FIRST, false)
  alive.set(SECOND, false)
  alive.set(THIRD, false)
  await pin.pollOnce({ probeActive: true })
  assert.equal((await groupState(core)).now, SECOND, '全灭时不得乱切')

  say('阶段 5：移除当前选中成员乙并重载，自动对齐到存活成员丙')
  alive.set(THIRD, true)
  await reloadWithout(SECOND)
  await pin.pollOnce({ probeActive: true })
  assert.equal((await groupState(core)).now, THIRD)
}

async function main(): Promise<void> {
  const binary = requireCoreBinary(ROOT, process.argv[2] ?? process.env.SPARKLE_POOL_PIN_E2E_CORE)
  process.once('SIGINT', () => process.exit(130))

  const [controllerPort, mixedPort, probeTarget, ...nodePorts] = await reserveFreePorts(6)
  const members = [FIRST, SECOND, THIRD].map((name, index) => ({ name, port: nodePorts[index] }))
  const pool: Pool = { controllerPort, mixedPort, members }
  const alive = new Map(members.map((member) => [member.name, true]))
  const targets = new Map([[PROBE_HOST, probeTarget]])
  const servers = await Promise.all([
    startHttpTarget(probeTarget, 204, ''),
    ...members.map((member) =>
      startSocksNode(member.port, targets, () => alive.get(member.name) === true, 0)
    )
  ])

  const workDir = path.join(ROOT, 'node_modules/.cache/verify-pool-pin', String(process.pid))
  let core: RunningCore | undefined
  try {
    const running = await startMihomo({
      binary,
      workDir,
      config: buildConfig(pool),
      controllerPort
    })
    core = running
    const reloadWithout = async (node: string): Promise<void> => {
      const reduced = buildConfig({
        ...pool,
        members: members.filter((member) => member.name !== node)
      })
      const configPath = path.join(workDir, 'reduced.yaml')
      writeFileSync(configPath, reduced)
      const result = await running.request('PUT', '/configs?force=true', { path: configPath })
      assert.equal(result.status, 204, `重载应成功：${result.text}`)
    }
    await runScenario(running, alive, reloadWithout)
    say('E2E PASS')
  } catch (error) {
    if (core) {
      console.error(`--- 内核输出（末 25 行）---\n${core.outputTail(25)}`)
    }
    throw error
  } finally {
    await core?.stop()
    await Promise.all(servers.map(closeServer))
    rmSync(workDir, { recursive: true, force: true })
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error('E2E FAIL:', error)
    process.exit(1)
  }
)
