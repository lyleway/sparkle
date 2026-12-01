// [INPUT] mihomoIsolatedHarness::RunningCore/startSocksNode/startBlackholeNode (POS: 隔离内核端到端夹具) ·
//         cursorProxyGroup::GEMINI_DEDICATED_GROUP_NAME/AGY_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         sparkleGeminiProviderCore::GEMINI_NODE_PROVIDER_ID · sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID (POS: 专用 provider 命名)
// [OUTPUT] requireSource · 分组与 provider 命名 · 目标域名与超时常量 · SocksNode · Rig · providerFile · buildConfig ·
//          startNode/killNode/reviveNode/selectiveNode · groupDetail · leafTest · assertUnreachable
// [POS] verify:liveness 的公共装配：隔离配置（与生产一致的专用 provider 与 lazy 体检）、可死亡 / 复活 / 选择性失败的
//       SOCKS5 出口、控制器小工具。只接触自己创建的进程、端口与目录。

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import type WebSocket from 'ws'
import { say, startBlackholeNode, startSocksNode, type RunningCore } from './mihomoIsolatedHarness'

// scripts/ 是 ESM 包而 src/ 是 CJS 包：具名 import 在运行时取不到导出，故经 CJS require 加载（类型仍取自源码）。
export const requireSource = createRequire(import.meta.url)
export const { AGY_DEDICATED_GROUP_NAME, GEMINI_DEDICATED_GROUP_NAME } = requireSource(
  '../src/main/core/cursorProxyGroup'
) as typeof import('../src/main/core/cursorProxyGroup')
export const { AGY_NODE_PROVIDER_ID } = requireSource(
  '../src/main/core/sparkleAgyProviderCore'
) as typeof import('../src/main/core/sparkleAgyProviderCore')
export const { GEMINI_NODE_PROVIDER_ID } = requireSource(
  '../src/main/core/sparkleGeminiProviderCore'
) as typeof import('../src/main/core/sparkleGeminiProviderCore')

export const PROBE_HOST = 'probe.test'
export const GEMINI_HOST = 'gemini.test'
export const AGY_HOST = 'agy.test'
export const PROBE_URL = `http://${PROBE_HOST}/`
/** 订阅 provider：agy 候选池之外的节点只存在于这里。 */
export const SUBSCRIPTION_PROVIDER_ID = 'subscription'
/** 叶子拨测的超时与分批并发度，取存活层的生产取值。 */
export const LEAF_TIMEOUT_MS = 5_000
export const LEAF_CONCURRENCY = 4
export const STEP_TIMEOUT_MS = 10_000
export const encode = encodeURIComponent

/** 一个可以「死亡」「复活」与「选择性失败」的 SOCKS5 出口；死亡 = 黑洞（监听但永不应答）。 */
export interface SocksNode {
  name: string
  port: number
  server: net.Server | undefined
}

export interface Rig {
  core: RunningCore
  mixedPort: number
  targets: ReadonlyMap<string, number>
  /** 内核告警流：各阶段按需挂自己的监听。 */
  alerts: WebSocket
  /** 告警流里每条 `[TCP] dial …` 拨号失败告警所属的组名。 */
  dialFailureGroups: string[]
  /** 把 agy provider 文件改写为给定成员（不重载）。 */
  writeAgyProvider: (members: readonly SocksNode[]) => void
}

export const providerFile = (members: readonly SocksNode[]): string =>
  [
    'proxies:',
    ...members.map(
      (node) => `  - { name: ${node.name}, type: socks5, server: 127.0.0.1, port: ${node.port} }`
    )
  ].join('\n')

/** 与生产一致：专用 provider 带 lazy 体检，fallback 组与 provider 用同一个探测地址。 */
const providerEntry = (id: string, file: string): string =>
  `  ${id}: { type: file, path: ./${file}, health-check: { enable: true, url: '${PROBE_URL}', interval: 3600, timeout: ${LEAF_TIMEOUT_MS}, lazy: true } }`

export function buildConfig(controllerPort: number, mixedPort: number): string {
  return [
    `mixed-port: ${mixedPort}`,
    `external-controller: 127.0.0.1:${controllerPort}`,
    'allow-lan: false',
    'mode: rule',
    'log-level: info',
    'ipv6: false',
    'proxy-providers:',
    providerEntry(GEMINI_NODE_PROVIDER_ID, 'gemini.yaml'),
    providerEntry(AGY_NODE_PROVIDER_ID, 'agy.yaml'),
    providerEntry(SUBSCRIPTION_PROVIDER_ID, 'subscription.yaml'),
    'proxy-groups:',
    `  - { name: '${GEMINI_DEDICATED_GROUP_NAME}', type: fallback, use: [${GEMINI_NODE_PROVIDER_ID}], url: '${PROBE_URL}', interval: 3600, timeout: ${LEAF_TIMEOUT_MS}, lazy: true }`,
    `  - { name: '${AGY_DEDICATED_GROUP_NAME}', type: select, use: [${AGY_NODE_PROVIDER_ID}] }`,
    'rules:',
    `  - DOMAIN,${GEMINI_HOST},${GEMINI_DEDICATED_GROUP_NAME}`,
    `  - DOMAIN,${AGY_HOST},${AGY_DEDICATED_GROUP_NAME}`,
    '  - MATCH,DIRECT'
  ].join('\n')
}

/** 只停监听，不等残留连接排空：它们与结论无关，而监听一停新拨号就被拒。 */
async function stopListening(node: SocksNode): Promise<void> {
  node.server?.close()
  node.server = undefined
  await sleep(100)
}

/** 正常出口：放行所有目标。 */
export async function startNode(
  node: SocksNode,
  targets: ReadonlyMap<string, number>
): Promise<void> {
  node.server = await startSocksNode(node.port, targets, () => true, 0)
}

export async function killNode(node: SocksNode): Promise<void> {
  await stopListening(node)
  node.server = await startBlackholeNode(node.port)
}

export async function reviveNode(
  node: SocksNode,
  targets: ReadonlyMap<string, number>
): Promise<void> {
  await stopListening(node)
  await startNode(node, targets)
}

/** 选择性故障：只放行探测地址，真实目标一律拒绝——叶子拨测通过而真实流量失败。 */
export async function selectiveNode(
  node: SocksNode,
  targets: ReadonlyMap<string, number>
): Promise<void> {
  await stopListening(node)
  node.server = await startSocksNode(node.port, targets, (host) => host === PROBE_HOST, 0)
}

export const groupDetail = (core: RunningCore, name: string): Promise<ControllerGroupDetail> =>
  core.getJson<ControllerGroupDetail>(`/proxies/${encode(name)}`)

export interface LeafResult {
  status: number
  delay: number | undefined
}

/** 与 `mihomoProviderLeafDelay` 同一个端点：只拨测这一个节点。 */
export async function leafTest(
  core: RunningCore,
  provider: string,
  node: string
): Promise<LeafResult> {
  const result = await core.request(
    'GET',
    `/providers/proxies/${encode(provider)}/${encode(node)}/healthcheck?url=${encode(PROBE_URL)}&timeout=${LEAF_TIMEOUT_MS}`
  )
  const delay =
    result.status === 200 ? (JSON.parse(result.text) as ControllerProxiesDelay).delay : undefined
  return { status: result.status, delay }
}

/** 拨测判死：内核对不可达的节点返回非 2xx（404 是「没有这个节点」，不算判死）。 */
export function assertUnreachable(status: number | undefined, what: string): void {
  assert.ok(
    status !== undefined && status !== 200 && status !== 404,
    `${what}应判不可达，实际 ${status}`
  )
  say(`${what}：内核返回 ${status}`)
}
