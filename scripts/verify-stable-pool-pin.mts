#!/usr/bin/env tsx
// [INPUT] cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池出口的粘性固定控制器) ·
//         cursorStablePoolCore::poolNodeNameOf (POS: Cursor 稳定池的纯逻辑) ·
//         cursorProxyGroup::CURSOR_STABLE_POOL_GROUP_NAME (POS: Sparkle 分组命名的唯一出处) ·
//         proxyProbeHistoryCore::resolveProbeRecord (POS: 节点探测样本唯一取数口径) ·
//         mihomoIsolatedHarness::reserveFreePorts/startMihomo/startSocksNode… (POS: 隔离内核端到端夹具)
// [OUTPUT] pnpm run verify:pool-pin [内核路径]: 退出码 0 = 钉住控制器与内核的契约成立
// [POS] Cursor 稳定池钉住控制器对真实 mihomo 内核的端到端校验（隔离实例，约 1 分钟）。内核的 fallback / 固定 / 缓存还原语义变化时在对应阶段失败；只接触自己创建的进程、端口与目录。

/**
 * 稳定池钉住控制器 × 真实 mihomo 内核的端到端校验。
 * 隔离实例（项目缓存目录 + 随机回环端口），不接触正在运行的内核。
 *
 * 三个回环 SOCKS 节点组成 fallback 池（探测间隔 2 秒），节点「死亡」= 握手中途断开：
 *   阶段 0（对照，无控制器）：首个成员恢复后被内核立刻回切 —— 钉住要解决的问题
 *   阶段 1：选出的存活成员连续稳定后被钉住
 *   阶段 2：被钉住的成员死了，内核自己清掉固定改走下一个，控制器复测确认后把固定交给新出口
 *   阶段 3：原节点恢复且排在首位，出口纹丝不动
 *   阶段 4：被钉住的成员被移出配置并重载后，内核从缓存还原出指向组外的固定，控制器解除它
 * 控制器读写内核用的是与 `cursorStablePoolPinRuntime` 相同的一批控制器接口
 * （`/proxies`、`/proxies/{名}`、`/proxies/{名}/delay`）。
 * 升级或切换内核（含 alpha）后运行：pnpm run verify:pool-pin [内核路径]。
 */
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { StablePoolPin, StablePoolPinDeps } from '../src/main/core/cursorStablePoolPin'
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

// scripts/ 是 ESM 包而 src/ 是 CJS 包：具名 import 在运行时取不到导出，故经 CJS require 加载（类型仍取自源码）。
const requireSource = createRequire(import.meta.url)
const { createStablePoolPin } = requireSource(
  '../src/main/core/cursorStablePoolPin'
) as typeof import('../src/main/core/cursorStablePoolPin')
const { poolNodeNameOf } = requireSource(
  '../src/main/core/cursorStablePoolCore'
) as typeof import('../src/main/core/cursorStablePoolCore')
const { resolveProbeRecord } = requireSource(
  '../src/main/core/proxyProbeHistoryCore'
) as typeof import('../src/main/core/proxyProbeHistoryCore')
const { CURSOR_STABLE_POOL_GROUP_NAME: GROUP } = requireSource(
  '../src/main/core/cursorProxyGroup'
) as typeof import('../src/main/core/cursorProxyGroup')

const ROOT = path.resolve(import.meta.dirname, '..')
const PROBE_HOST = 'probe.test'
const PROBE_URL = `http://${PROBE_HOST}/`
const [FIRST, SECOND, THIRD] = ['甲', '乙', '丙'].map(poolNodeNameOf)
const POLL_MS = 400
const STEP_TIMEOUT_MS = 15_000
/** 比内核两个体检周期（2 秒）长得多：若会回切，早该回切了。 */
const HOLD_MS = 8_000

interface Member {
  name: string
  port: number
}

interface Pool {
  controllerPort: number
  mixedPort: number
  members: readonly Member[]
}

interface PollHandle {
  /** 暂停并等进行中的一轮结束。 */
  pause: () => Promise<void>
  resume: () => void
  stop: () => Promise<void>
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
    `  - { name: ${GROUP}, type: fallback, proxies: [${names.join(', ')}], url: '${PROBE_URL}', interval: 2, timeout: 2000, lazy: false }`,
    'rules:',
    `  - MATCH,${GROUP}`
  ].join('\n')
}

const groupRoute = `/proxies/${encodeURIComponent(GROUP)}`

const groupState = (core: RunningCore): Promise<ControllerGroupDetail> =>
  core.getJson<ControllerGroupDetail>(groupRoute)

const memberAlive = async (core: RunningCore, node: string): Promise<boolean> => {
  const proxy = (await core.getJson<ControllerProxies>('/proxies')).proxies[node]
  if (!proxy) {
    return false
  }
  const record = resolveProbeRecord(proxy, PROBE_URL)
  return record.alive === true && record.history.length > 0
}

/** 控制器读写内核的动作，与运行时接线用的是同一批控制器接口。 */
function createDeps(core: RunningCore, log: string[]): StablePoolPinDeps {
  return {
    loadGroup: () => groupState(core),
    isAlive: (node) => memberAlive(core, node),
    probe: async (node) => {
      const result = await core.request(
        'GET',
        `/proxies/${encodeURIComponent(node)}/delay?url=${encodeURIComponent(PROBE_URL)}&timeout=2000`
      )
      return (
        result.status === 200 && ((JSON.parse(result.text) as { delay?: number }).delay ?? 0) > 0
      )
    },
    pin: async (node) => {
      const result = await core.request('PUT', groupRoute, { name: node })
      assert.equal(result.status, 204, '固定成员应返回 204')
    },
    unpin: async () => {
      await core.request('DELETE', groupRoute)
    },
    now: Date.now,
    log: async (message) => {
      log.push(message)
      say(`控制器 ${message}`)
    }
  }
}

function startPolling(pin: StablePoolPin): PollHandle {
  let paused = false
  const stop = new AbortController()
  let inFlight: Promise<void> = Promise.resolve()
  const loop = (async (): Promise<void> => {
    while (!stop.signal.aborted) {
      if (!paused) {
        inFlight = pin.pollOnce().catch((error: unknown) => {
          say(`轮询失败，丢记忆重来：${String(error)}`)
          pin.reset()
        })
        await inFlight
      }
      await sleep(POLL_MS)
    }
  })()
  return {
    pause: async () => {
      paused = true
      await inFlight
    },
    resume: () => {
      paused = false
    },
    stop: async () => {
      stop.abort()
      await loop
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
  const nowIs = (node: string) => async (): Promise<boolean> =>
    (await groupState(core)).now === node
  const fixedIs = (node: string) => async (): Promise<boolean> =>
    ((await groupState(core)).fixed ?? '') === node
  const markedDead = (node: string) => async (): Promise<boolean> =>
    !(await memberAlive(core, node))
  const log: string[] = []
  /** 固定落到内核之后控制器才写日志，所以日志要等，不能立刻断言。 */
  const logged = (text: string): Promise<void> =>
    waitFor(() => log.includes(text), STEP_TIMEOUT_MS, `控制器日志「${text}」`)

  await waitFor(nowIs(FIRST), STEP_TIMEOUT_MS, '池选中首个成员')

  say('阶段 0：对照 —— 无控制器时，恢复的首个成员被内核回切')
  alive.set(FIRST, false)
  await waitFor(nowIs(SECOND), STEP_TIMEOUT_MS, '首个成员死后改走第二个成员')
  alive.set(FIRST, true)
  await waitFor(nowIs(FIRST), STEP_TIMEOUT_MS, '首个成员恢复后被回切')

  const pin = createStablePoolPin(createDeps(core, log))
  const polling = startPolling(pin)
  try {
    say('阶段 1：存活成员连续稳定后被钉住')
    await waitFor(fixedIs(FIRST), STEP_TIMEOUT_MS, '首个成员被钉住')
    await logged('pinned 甲')

    say('阶段 2：钉住的成员死了 → 复测确认 → 固定交给新出口')
    alive.set(FIRST, false)
    await waitFor(fixedIs(SECOND), STEP_TIMEOUT_MS, '固定交给第二个成员')
    assert.equal((await groupState(core)).now, SECOND)
    await logged("pin lost on 甲, confirmed dead; following the pool's fallback")
    await logged('pinned 乙 (left 甲)')

    say('阶段 3：原节点恢复且排在首位，出口纹丝不动')
    alive.set(FIRST, true)
    await waitFor(
      async () => !(await markedDead(FIRST)()),
      STEP_TIMEOUT_MS,
      '内核判定首个成员已恢复'
    )
    const deadline = Date.now() + HOLD_MS
    let samples = 0
    while (Date.now() < deadline) {
      const state = await groupState(core)
      assert.equal(state.now, SECOND, '恢复的首个成员不得把出口抢回去')
      assert.equal(state.fixed, SECOND, '固定必须保持')
      samples += 1
      await sleep(250)
    }
    say(`${HOLD_MS / 1000} 秒内采样 ${samples} 次，出口始终是第二个成员`)

    say('阶段 4：钉住的成员被移出配置并重载 → 内核还原出指向组外的固定 → 控制器解除')
    alive.set(FIRST, false)
    await waitFor(markedDead(FIRST), STEP_TIMEOUT_MS, '内核判定首个成员已死')
    await polling.pause()
    await reloadWithout(SECOND)
    const orphaned = await groupState(core)
    assert.equal(orphaned.fixed, SECOND, '重载后内核应从缓存还原出已不在组内的固定')
    assert.ok(!orphaned.all.includes(SECOND), '被移出的成员不应还在组里')
    assert.equal(orphaned.now, FIRST, '孤儿固定会让池停在首项上，不再看它死活')
    polling.resume()
    await waitFor(nowIs(THIRD), STEP_TIMEOUT_MS, '解除孤儿固定后改走存活成员')
    await logged('released orphan pin 乙')
    assert.equal((await groupState(core)).fixed ?? '', '', '孤儿固定应已被解除')
  } finally {
    await polling.stop()
  }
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
