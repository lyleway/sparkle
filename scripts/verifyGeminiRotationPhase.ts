// [INPUT] dedicatedLivenessRig::Rig/SocksNode/节点与控制器小工具 (POS: verify:liveness 的公共装配) ·
//         mihomoIsolatedHarness::proxiedGet/say/waitFor (POS: 隔离内核端到端夹具) ·
//         sparkleGeminiExitRotation::createGeminiExitRotation (POS: gemini专用 降级轮换) ·
//         dedicatedLivenessCore::DEGRADED_*/LIVENESS_COOLDOWN_MS (POS: 专用组存活层共用规则) ·
//         tcpDialFailureCore::createTcpDialFailureWatch (POS: 逐连接拨号失败告警的解析与按组观察)
// [OUTPUT] verifyGeminiRotation: 阶段 3 的断言
// [POS] `gemini专用` 降级轮换 × 真实内核：用生产的轮换决策代码驱动隔离内核，复现「叶子拨测通过而真实流量失败」的选择性故障，
//       校验固定 / 交还 / 内核自动放开固定 / 用户固定不被覆盖这几条内核语义，以及上岗时间锚点对真实告警流的效果。

import assert from 'node:assert/strict'
import type WebSocket from 'ws'
import {
  GEMINI_DEDICATED_GROUP_NAME,
  GEMINI_HOST,
  GEMINI_NODE_PROVIDER_ID,
  STEP_TIMEOUT_MS,
  assertUnreachable,
  encode,
  groupDetail,
  killNode,
  leafTest,
  requireSource,
  reviveNode,
  selectiveNode,
  type Rig,
  type SocksNode
} from './dedicatedLivenessRig'
import { proxiedGet, say, waitFor } from './mihomoIsolatedHarness'

const { createGeminiExitRotation } = requireSource(
  '../src/main/core/sparkleGeminiExitRotation'
) as typeof import('../src/main/core/sparkleGeminiExitRotation')
const { DEGRADED_FAILURE_THRESHOLD, DEGRADED_SETTLE_MS, DEGRADED_WINDOW_MS, LIVENESS_COOLDOWN_MS } =
  requireSource(
    '../src/main/core/dedicatedLivenessCore'
  ) as typeof import('../src/main/core/dedicatedLivenessCore')
const { createTcpDialFailureWatch } = requireSource(
  '../src/main/core/tcpDialFailureCore'
) as typeof import('../src/main/core/tcpDialFailureCore')

export async function verifyGeminiRotation(
  rig: Rig,
  head: SocksNode,
  spare: SocksNode
): Promise<void> {
  const { core, mixedPort, targets } = rig
  const group = GEMINI_DEDICATED_GROUP_NAME
  const route = `/proxies/${encode(group)}`
  say(`阶段 3：${group}（fallback）的降级轮换（叶子拨测通过而真实流量失败）`)

  // 虚拟时钟：「出口站稳」要 15 秒，用快进代替真睡；告警入账与轮换决策用同一个钟。
  let skewMs = 0
  const now = (): number => Date.now() + skewMs
  const failures = createTcpDialFailureWatch(group, LIVENESS_COOLDOWN_MS)
  const listener = (data: WebSocket.RawData): void => {
    failures.observe(JSON.parse(data.toString()) as ControllerLog, now())
  }
  rig.alerts.on('message', listener)
  const releases: Array<() => void> = []
  const logs: string[] = []
  const rotation = createGeminiExitRotation({
    loadGroup: () => groupDetail(core, group),
    pinNode: async (node) => {
      assert.equal((await core.request('PUT', route, { name: node })).status, 204)
    },
    unpinNode: async () => {
      assert.equal((await core.request('DELETE', route)).status, 204)
    },
    failures,
    now,
    schedule: (task) => {
      releases.push(task)
      return () => undefined
    },
    log: async (line) => {
      logs.push(line)
    }
  })
  const isAlive = async (node: string): Promise<boolean> =>
    (await leafTest(core, GEMINI_NODE_PROVIDER_ID, node)).status === 200
  const detail = (): Promise<ControllerGroupDetail> => groupDetail(core, group)

  /** 当前出口站稳之后的真实流量失败：直到记下足够多的新失败条数。 */
  async function failRealTraffic(): Promise<void> {
    skewMs += DEGRADED_SETTLE_MS
    const since = now()
    await Promise.all([1, 2, 3].map(() => proxiedGet(mixedPort, GEMINI_HOST)))
    await waitFor(
      () => failures.recentFailures(now(), now() - since) >= DEGRADED_FAILURE_THRESHOLD,
      STEP_TIMEOUT_MS,
      `告警流里记下 ${DEGRADED_FAILURE_THRESHOLD} 条站稳之后的拨号失败`
    )
  }

  try {
    await selectiveNode(head, targets)
    assert.equal((await leafTest(core, GEMINI_NODE_PROVIDER_ID, head.name)).status, 200)
    assert.equal(
      (await detail()).now,
      head.name,
      '前置条件：内核只看叶子拨测，选择性故障的队首照样被选中'
    )
    assert.notEqual(await proxiedGet(mixedPort, GEMINI_HOST), 200, '前置条件：真实流量在队首上失败')
    await waitFor(
      () => failures.recentFailures(now(), DEGRADED_WINDOW_MS) >= DEGRADED_FAILURE_THRESHOLD,
      STEP_TIMEOUT_MS,
      '告警流里记下足够多的拨号失败'
    )

    assert.equal(
      await rotation.rotate(isAlive),
      'not-degraded',
      '轮换看到这个出口之前的失败不算它的：认识出口之后才开始数'
    )
    await failRealTraffic()
    assert.equal(await rotation.rotate(isAlive), 'switched')
    assert.deepEqual(
      [(await detail()).now, (await detail()).fixed],
      [spare.name, spare.name],
      '内核按固定改选，现行节点就是固定节点'
    )
    assert.equal(await proxiedGet(mixedPort, GEMINI_HOST), 200, '轮换后真实流量应恢复')
    assert.equal(
      await rotation.rotate(isAlive),
      'not-degraded',
      '换出口之前的失败（含旧出口上在途连接的迟到告警）属于被换下的出口，不算到新出口头上'
    )
    assert.equal((await leafTest(core, GEMINI_NODE_PROVIDER_ID, head.name)).status, 200)
    assert.equal((await detail()).now, spare.name, '固定期间对被换下节点的叶子拨测不动固定')

    say('保留期到期：交还给内核')
    releases.at(-1)?.()
    await waitFor(async () => !(await detail()).fixed, STEP_TIMEOUT_MS, '到期后固定被解除')
    assert.equal((await detail()).now, head.name, '解除固定后 fallback 回到顺位第一个存活节点')

    say('固定在自己的出口上时它失联：内核看到叶子拨测的结果就放开固定')
    assert.equal(await rotation.rotate(isAlive), 'not-degraded')
    await failRealTraffic()
    assert.equal(await rotation.rotate(isAlive), 'switched')
    await killNode(spare)
    assertUnreachable(
      (await leafTest(core, GEMINI_NODE_PROVIDER_ID, spare.name)).status,
      '被固定节点的叶子拨测'
    )
    const released = await detail()
    assert.deepEqual(
      [released.fixed ?? '', released.now],
      ['', head.name],
      '内核放开了对死节点的固定'
    )

    say('用户自己固定的节点：轮换不碰')
    await reviveNode(spare, targets)
    assert.equal((await core.request('PUT', route, { name: head.name })).status, 204)
    assert.equal(await rotation.rotate(isAlive), 'not-degraded', '认识这个出口')
    await failRealTraffic()
    assert.equal(await rotation.rotate(isAlive), 'user-pinned')
    assert.deepEqual([(await detail()).now, (await detail()).fixed], [head.name, head.name])
    assert.equal((await core.request('DELETE', route)).status, 204)
    assert.match(logs.join(''), /exit .* failing real traffic, rotated to /)
  } finally {
    rig.alerts.off('message', listener)
  }
}
