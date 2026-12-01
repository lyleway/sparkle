#!/usr/bin/env tsx
// [INPUT] dedicatedLivenessRig (POS: 隔离配置与可死亡/选择性失败的出口夹具) ·
//         verifyGeminiRotationPhase::verifyGeminiRotation (POS: gemini专用 降级轮换的内核校验) ·
//         livenessWalkCore::findFirstAlive (POS: 首个存活者的分批并发拨测遍历) ·
//         tcpDialFailureCore::parseTcpDialFailureGroup (POS: 逐连接拨号失败告警的解析与按组观察) ·
//         mihomoIsolatedHarness::closeServer/openAlertStream/proxiedGet/reserveFreePorts… (POS: 隔离内核端到端夹具)
// [OUTPUT] pnpm run verify:liveness [内核路径]: 退出码 0 = 专用组存活层与内核的契约成立
// [POS] gemini专用 / agy 专用 存活层对真实 mihomo 内核的端到端校验（隔离实例，约 40 秒）。内核的 provider 拨测端点、存活标记、固定语义或拨号失败告警语义变化时在对应阶段失败；只接触自己创建的进程、端口与目录。

/**
 * 专用组存活层 × 真实 mihomo 内核的端到端校验。
 * 隔离实例（项目缓存目录 + 随机回环端口），不接触正在运行的内核。
 *
 * 复现生产故障形态：
 *   死亡：出口节点超时型死亡（接受连接但永不应答，对应日志里的 `context deadline exceeded`），内核却不知道。
 *     gemini专用（fallback）：队首 gem-a 死亡后，失败稀疏、内核不会自己体检，存活标记仍是「活」，fallback 照旧选它。
 *     🎯 agy 专用（select）：当前节点 agy-a 死亡后，select 组没有任何失败信号，不会自己离开它。
 *   降级：出口只放行探测地址、真实目标一律拒绝——叶子拨测通过而真实流量失败（gemini专用 的队首）。
 *
 * 断言存活层依赖的内核契约：
 *   1. 逐连接 `[TCP] dial <组> (match …)` 告警能按组名解析（含 emoji 与空格的组名），它是两个存活层的触发信号；
 *   2. provider 叶子拨测端点：存活 → 200 + delay；死亡 → 非 2xx；节点或 provider 不存在 → 404；
 *   3. 叶子拨测会纠正 fallback 依据的存活标记：死亡方向 fallback 顺延，恢复方向 fallback 回到队首；
 *   4. agy 守卫换出口的内核侧序列：池外候选只能经订阅 provider 拨测 → 候选并入 agy provider 并热重载 → 改选 →
 *      旧节点出池，流量全程可恢复；
 *   5. 对 fallback 组 PUT 节点 = 固定，真实流量跟随；DELETE 交还内核；被固定的节点叶子拨测判死时内核自己放开固定；
 *      用生产的轮换决策代码驱动，用户自己的固定不被覆盖。
 * 升级或切换内核（含 alpha）后运行：pnpm run verify:liveness [内核路径]，约 40 秒。
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type WebSocket from 'ws'
import {
  AGY_DEDICATED_GROUP_NAME,
  AGY_HOST,
  AGY_NODE_PROVIDER_ID,
  GEMINI_DEDICATED_GROUP_NAME,
  GEMINI_HOST,
  GEMINI_NODE_PROVIDER_ID,
  LEAF_CONCURRENCY,
  LEAF_TIMEOUT_MS,
  PROBE_HOST,
  PROBE_URL,
  STEP_TIMEOUT_MS,
  SUBSCRIPTION_PROVIDER_ID,
  assertUnreachable,
  buildConfig,
  encode,
  groupDetail,
  killNode,
  leafTest,
  providerFile,
  requireSource,
  reviveNode,
  startNode,
  type Rig,
  type SocksNode
} from './dedicatedLivenessRig'
import {
  closeServer,
  openAlertStream,
  proxiedGet,
  requireCoreBinary,
  reserveFreePorts,
  say,
  startHttpTarget,
  startMihomo,
  waitFor,
  type RunningCore
} from './mihomoIsolatedHarness'
import { verifyGeminiRotation } from './verifyGeminiRotationPhase'

const { findFirstAlive } = requireSource(
  '../src/main/core/livenessWalkCore'
) as typeof import('../src/main/core/livenessWalkCore')
const { parseTcpDialFailureGroup } = requireSource(
  '../src/main/core/tcpDialFailureCore'
) as typeof import('../src/main/core/tcpDialFailureCore')

const ROOT = path.resolve(import.meta.dirname, '..')

async function verifyGeminiFallback(rig: Rig, head: SocksNode, spare: SocksNode): Promise<void> {
  const { core, mixedPort, dialFailureGroups } = rig
  const group = GEMINI_DEDICATED_GROUP_NAME
  say(`阶段 1：${group}（fallback）的存活标记由叶子拨测纠正`)

  const warm = await core.request(
    'GET',
    `/group/${encode(group)}/delay?url=${encode(PROBE_URL)}&timeout=${LEAF_TIMEOUT_MS}`
  )
  assert.equal(warm.status, 200, '内核自己的组体检应成功')
  assert.equal((await groupDetail(core, group)).now, head.name, '成员全活时 fallback 选队首')
  assert.equal(await proxiedGet(mixedPort, GEMINI_HOST), 200, '队首存活时真实流量应通')

  const alive = await leafTest(core, GEMINI_NODE_PROVIDER_ID, head.name)
  assert.equal(alive.status, 200, '存活节点的叶子拨测应返回 200')
  assert.equal(typeof alive.delay, 'number', '存活节点的叶子拨测应带 delay')
  assert.equal((await leafTest(core, GEMINI_NODE_PROVIDER_ID, 'no-such-node')).status, 404)
  assert.equal((await leafTest(core, 'no-such-provider', head.name)).status, 404)

  await killNode(head)
  const failed = await Promise.all([
    proxiedGet(mixedPort, GEMINI_HOST),
    proxiedGet(mixedPort, GEMINI_HOST)
  ])
  assert.ok(
    failed.every((status) => status !== 200),
    '队首死亡后真实流量应失败'
  )
  await waitFor(
    () => dialFailureGroups.includes(group),
    STEP_TIMEOUT_MS,
    `告警流里的拨号失败告警可解析为组名 ${group}`
  )
  assert.equal(
    (await groupDetail(core, group)).now,
    head.name,
    '前置条件：超时型死亡的失败稀疏，内核不会自己体检，fallback 仍选死亡的队首'
  )

  const statuses = new Map<string, number>()
  const walk = await findFirstAlive(
    (await groupDetail(core, group)).all,
    async (node) => {
      const { status } = await leafTest(core, GEMINI_NODE_PROVIDER_ID, node)
      statuses.set(node, status)
      return status === 200
    },
    LEAF_CONCURRENCY
  )
  assert.deepEqual(walk, { alive: spare.name, dead: [head.name], tested: 2 })
  assertUnreachable(statuses.get(head.name), '死亡队首的叶子拨测')
  assert.equal((await groupDetail(core, group)).now, spare.name, '拨测纠正存活标记后 fallback 顺延')
  assert.equal(await proxiedGet(mixedPort, GEMINI_HOST), 200, '顺延后真实流量应恢复')

  await reviveNode(head, rig.targets)
  assert.equal((await leafTest(core, GEMINI_NODE_PROVIDER_ID, head.name)).status, 200)
  assert.equal(
    (await groupDetail(core, group)).now,
    head.name,
    '队首复活并被拨测后 fallback 回到队首'
  )
  assert.equal(await proxiedGet(mixedPort, GEMINI_HOST), 200, '回到队首后真实流量应通')
}

async function verifyAgyGuard(rig: Rig, pin: SocksNode, spare: SocksNode): Promise<void> {
  const { core, mixedPort, dialFailureGroups } = rig
  const group = AGY_DEDICATED_GROUP_NAME
  say(`阶段 2：${group}（select）的换出口序列`)

  assert.equal((await groupDetail(core, group)).now, pin.name)
  assert.equal(await proxiedGet(mixedPort, AGY_HOST), 200, '当前节点存活时真实流量应通')

  await killNode(pin)
  assert.notEqual(await proxiedGet(mixedPort, AGY_HOST), 200, '当前节点死亡后真实流量应失败')
  await waitFor(
    () => dialFailureGroups.includes(group),
    STEP_TIMEOUT_MS,
    `告警流里的拨号失败告警可解析为组名 ${group}`
  )
  assert.equal(
    (await groupDetail(core, group)).now,
    pin.name,
    '前置条件：select 组没有任何失败信号，不会自己离开死节点'
  )

  assertUnreachable(
    (await leafTest(core, AGY_NODE_PROVIDER_ID, pin.name)).status,
    '当前节点的首次拨测'
  )
  assertUnreachable(
    (await leafTest(core, AGY_NODE_PROVIDER_ID, pin.name)).status,
    '当前节点的复核拨测'
  )
  assert.equal(
    (await leafTest(core, AGY_NODE_PROVIDER_ID, spare.name)).status,
    404,
    '池外候选不在 agy provider 里，只能经订阅 provider 拨测'
  )
  assert.equal((await leafTest(core, SUBSCRIPTION_PROVIDER_ID, spare.name)).status, 200)

  const providerRoute = `/providers/proxies/${encode(AGY_NODE_PROVIDER_ID)}`
  const groupRoute = `/proxies/${encode(group)}`
  rig.writeAgyProvider([pin, spare])
  assert.equal((await core.request('PUT', providerRoute)).status, 204, '候选并入后热重载 provider')
  assert.deepEqual((await groupDetail(core, group)).all, [pin.name, spare.name])
  assert.equal((await core.request('PUT', groupRoute, { name: spare.name })).status, 204)
  assert.equal((await groupDetail(core, group)).now, spare.name)
  assert.equal(await proxiedGet(mixedPort, AGY_HOST), 200, '改选后真实流量应恢复')

  rig.writeAgyProvider([spare])
  assert.equal(
    (await core.request('PUT', providerRoute)).status,
    204,
    '旧节点出池后热重载 provider'
  )
  const settled = await groupDetail(core, group)
  assert.deepEqual([settled.all, settled.now], [[spare.name], spare.name])
  assert.equal(await proxiedGet(mixedPort, AGY_HOST), 200, '旧节点出池后流量不受影响')
}

async function main(): Promise<void> {
  const binary = requireCoreBinary(ROOT, process.argv[2])
  process.once('SIGINT', () => process.exit(130))

  const ports = await reserveFreePorts(8)
  const [controllerPort, mixedPort, probeTarget, realTarget] = ports
  const node = (name: string, port: number): SocksNode => ({ name, port, server: undefined })
  const geminiHead = node('gem-a', ports[4])
  const geminiSpare = node('gem-b', ports[5])
  const agyPin = node('agy-a', ports[6])
  const agySpare = node('agy-b', ports[7])
  const nodes = [geminiHead, geminiSpare, agyPin, agySpare]
  const targets = new Map([
    [PROBE_HOST, probeTarget],
    [GEMINI_HOST, realTarget],
    [AGY_HOST, realTarget]
  ])
  const httpServers = await Promise.all([
    startHttpTarget(probeTarget, 204, ''),
    startHttpTarget(realTarget, 200, 'real-ok')
  ])

  const workDir = path.join(ROOT, 'node_modules/.cache/verify-liveness', String(process.pid))
  mkdirSync(workDir, { recursive: true })
  const writeProvider = (file: string, members: readonly SocksNode[]): void =>
    writeFileSync(path.join(workDir, file), providerFile(members))
  writeProvider('gemini.yaml', [geminiHead, geminiSpare])
  writeProvider('agy.yaml', [agyPin])
  writeProvider('subscription.yaml', [agySpare])

  let core: RunningCore | undefined
  let alertStream: WebSocket | undefined
  try {
    await Promise.all(nodes.map((each) => startNode(each, targets)))
    core = await startMihomo({
      binary,
      workDir,
      config: buildConfig(controllerPort, mixedPort),
      controllerPort
    })
    const alerts = await openAlertStream(controllerPort)
    alertStream = alerts
    const dialFailureGroups: string[] = []
    alerts.on('message', (data: WebSocket.RawData) => {
      const group = parseTcpDialFailureGroup(JSON.parse(data.toString()) as ControllerLog)
      if (group !== undefined) {
        dialFailureGroups.push(group)
      }
    })

    const { version } = JSON.parse(
      (await core.request('GET', '/version')).text
    ) as ControllerVersion
    say(`内核 ${version} 就绪`)
    const rig: Rig = {
      core,
      mixedPort,
      targets,
      alerts,
      dialFailureGroups,
      writeAgyProvider: (members) => writeProvider('agy.yaml', members)
    }
    await verifyGeminiFallback(rig, geminiHead, geminiSpare)
    await verifyAgyGuard(rig, agyPin, agySpare)
    await verifyGeminiRotation(rig, geminiHead, geminiSpare)
    say('E2E PASS')
  } catch (error) {
    if (core) {
      console.error(`--- 内核输出（末 25 行）---\n${core.outputTail(25)}`)
    }
    throw error
  } finally {
    alertStream?.close()
    await core?.stop()
    await Promise.all(
      [...httpServers, ...nodes.flatMap((each) => (each.server ? [each.server] : []))].map(
        closeServer
      )
    )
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
