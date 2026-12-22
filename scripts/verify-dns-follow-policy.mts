#!/usr/bin/env tsx
// [INPUT] mihomoIsolatedHarness::closeServer/proxiedGet/requireCoreBinary/reserveFreePorts/say/startHttpTarget/startMihomo (POS: 隔离 mihomo 端到端校验的公共夹具)
// [OUTPUT] pnpm run verify:dns-follow-policy [内核路径]: 退出码 0 = 内核识别并按语义执行 direct-nameserver-follow-policy
// [POS] DIRECT 出站 DNS 策略跟随（公司内网域名走 nameserver-policy）对真实 mihomo 内核的契约门禁：`-t` 校验该键按 bool 解析，并用本地 DNS 桩 + 本地 HTTP 目标做端到端 A/B（开启命中 nameserver-policy、关闭只查 direct-nameserver 失败）；不依赖外网，升级或切换内核（含 alpha）后必跑。

/**
 * 内核对未知键静默忽略，选项改名或语义变化都不会被 `-t` 发现，所以需要两段校验：
 * 1) 同一个键给非 bool 值必须被内核拒绝，证明它被当作 bool 字段解析；
 * 2) 隔离实例里 direct-nameserver 桩返回空答案、nameserver-policy 桩返回 127.0.0.1，
 *    开启开关必须命中本地 HTTP 目标返回 200，关闭开关必须走 direct-nameserver 并报 couldn't find ip。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  closeServer,
  proxiedGet,
  requireCoreBinary,
  reserveFreePorts,
  say,
  startHttpTarget,
  startMihomo,
  type RunningCore
} from './mihomoIsolatedHarness'

const ROOT = path.resolve(import.meta.dirname, '..')
const CORP_HOST = 'intranet.corp.test'
const DIRECT_NAMESERVER = 'udp://127.0.0.1'
const TIMEOUT_MS = 30_000

interface DnsStub {
  port: number
  stop: () => Promise<void>
}

/** 解析 DNS 问题区末尾偏移，返回 question 结束位置（含 QTYPE/QCLASS）。 */
function findQuestionEnd(message: Buffer): number {
  let offset = 12
  while (offset < message.length) {
    const length = message[offset]
    if (length === 0) {
      return offset + 5
    }
    if ((length & 0xc0) !== 0) {
      return offset + 6
    }
    offset += 1 + length
  }
  return -1
}

/**
 * 极简 UDP DNS 桩：respondAnswer=true 对 A 查询返回 127.0.0.1；否则返回 NOERROR 空答案（模拟公共 DoT 对内网域名无记录）。
 */
function startDnsStub(respondAnswer: boolean): Promise<DnsStub> {
  return new Promise((resolve, reject) => {
    const socket: Socket = createSocket('udp4')
    socket.on('error', reject)
    socket.on('message', (message: Buffer, remote: RemoteInfo) => {
      if (message.length < 12) {
        return
      }
      const questionEnd = findQuestionEnd(message)
      if (questionEnd > message.length) {
        return
      }
      const qtype = message.readUInt16BE(questionEnd - 4)
      const hasAnswer = respondAnswer && qtype === 1
      const header = Buffer.alloc(12)
      message.copy(header, 0, 0, 2)
      header.writeUInt16BE(0x8180, 2)
      header.writeUInt16BE(1, 4)
      header.writeUInt16BE(hasAnswer ? 1 : 0, 6)
      header.writeUInt16BE(0, 8)
      header.writeUInt16BE(0, 10)
      const question = message.subarray(12, questionEnd)
      const answer = Buffer.from([
        0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04, 127, 0, 0, 1
      ])
      socket.send(
        Buffer.concat([header, question, hasAnswer ? answer : Buffer.alloc(0)]),
        remote.port,
        remote.address
      )
    })
    socket.bind(0, '127.0.0.1', () => {
      const address = socket.address()
      resolve({
        port: address.port,
        stop: () =>
          new Promise<void>((done) => {
            socket.close(() => done())
          })
      })
    })
  })
}

interface ConfigInput {
  mixedPort: number
  controllerPort: number
  directDnsPort: number
  policyDnsPort: number
  followPolicy?: boolean
}

function buildConfig(input: ConfigInput): string {
  const lines = [
    `mixed-port: ${input.mixedPort}`,
    'allow-lan: false',
    'mode: rule',
    'log-level: warning',
    `external-controller: 127.0.0.1:${input.controllerPort}`,
    'dns:',
    '  enable: true',
    '  ipv6: false',
    '  enhanced-mode: fake-ip',
    '  fake-ip-range: 198.18.0.1/16',
    '  default-nameserver:',
    '    - 127.0.0.1',
    '  nameserver:',
    `    - ${DIRECT_NAMESERVER}:${input.policyDnsPort}`,
    '  direct-nameserver:',
    `    - ${DIRECT_NAMESERVER}:${input.directDnsPort}`
  ]
  if (input.followPolicy !== undefined) {
    lines.push(`  direct-nameserver-follow-policy: ${input.followPolicy ? 'true' : 'false'}`)
  }
  lines.push(
    '  nameserver-policy:',
    "    '+.corp.test':",
    `      - ${DIRECT_NAMESERVER}:${input.policyDnsPort}`,
    '  fake-ip-filter:',
    "    - '+.corp.test'",
    'rules:',
    '  - DOMAIN-SUFFIX,corp.test,DIRECT',
    '  - MATCH,DIRECT'
  )
  return `${lines.join('\n')}\n`
}

/** 用 `mihomo -t` 验证键被内核按 bool 字段解析（非法值必须报错并点名该键）。 */
function checkConfigParsing(
  binary: string,
  followPolicyValue: string
): { accepted: boolean; output: string; keyLine: number } {
  const workDir = mkdtempSync(path.join(tmpdir(), 'sparkle-dns-follow-policy-parse-'))
  try {
    const file = path.join(workDir, 'config.yaml')
    const config = buildConfig({
      mixedPort: 0,
      controllerPort: 1,
      directDnsPort: 5353,
      policyDnsPort: 5354
    }).replace('rules:', `  direct-nameserver-follow-policy: ${followPolicyValue}\nrules:`)
    writeFileSync(file, config, 'utf8')
    const result = spawnSync(binary, ['-t', '-d', workDir, '-f', file], {
      encoding: 'utf8',
      timeout: TIMEOUT_MS
    })
    const keyLine =
      config.split('\n').findIndex((line) => line.includes('direct-nameserver-follow-policy')) + 1
    return { accepted: result.status === 0, output: `${result.stdout}${result.stderr}`, keyLine }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

async function runResolutionCase(
  binary: string,
  followPolicy: boolean,
  label: string
): Promise<{ status: number; output: string }> {
  const [mixedPort, controllerPort, targetPort] = await reserveFreePorts(3)
  const directDns = await startDnsStub(false)
  const policyDns = await startDnsStub(true)
  const target = await startHttpTarget(targetPort, 200, 'intranet-ok')
  const workDir = mkdtempSync(path.join(tmpdir(), `sparkle-dns-follow-policy-${label}-`))
  let core: RunningCore | undefined
  try {
    core = await startMihomo({
      binary,
      workDir,
      config: buildConfig({
        mixedPort,
        controllerPort,
        directDnsPort: directDns.port,
        policyDnsPort: policyDns.port,
        followPolicy
      }),
      controllerPort
    })
    const status = await proxiedGet(mixedPort, `${CORP_HOST}:${targetPort}`)
    return { status, output: core.outputTail(80) }
  } finally {
    await core?.stop()
    await Promise.all([directDns.stop(), policyDns.stop(), closeServer(target)])
    rmSync(workDir, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const binary = requireCoreBinary(ROOT, process.argv[2])
  if (!existsSync(binary)) {
    throw new Error(`内核不存在：${binary}`)
  }

  const accepted = checkConfigParsing(binary, 'true')
  assert.ok(
    accepted.accepted,
    `内核拒绝了开启 direct-nameserver-follow-policy 的配置：\n${accepted.output}`
  )
  const rejected = checkConfigParsing(binary, 'not-a-bool')
  assert.ok(
    !rejected.accepted &&
      rejected.output.includes(`line ${rejected.keyLine}:`) &&
      rejected.output.includes('into bool'),
    `内核没有把 direct-nameserver-follow-policy 当 bool 解析（被忽略或已改名）：\n${rejected.output}`
  )
  say('内核解析契约 PASS')

  const enabled = await runResolutionCase(binary, true, 'enabled')
  assert.equal(
    enabled.status,
    200,
    `开启 direct-nameserver-follow-policy 后 DIRECT 未走 nameserver-policy：\n${enabled.output}`
  )
  say('开启开关：DIRECT 走 nameserver-policy 命中本地目标 PASS')

  const disabled = await runResolutionCase(binary, false, 'disabled')
  assert.notEqual(disabled.status, 200, '关闭开关却仍解析成功，对照场景无效')
  assert.ok(
    disabled.output.includes("couldn't find ip"),
    `关闭开关未复现 DIRECT 只查 direct-nameserver 的失败路径：\n${disabled.output}`
  )
  say('关闭开关：仅查 direct-nameserver 失败（对照）PASS')

  console.log(`[verify-dns-follow-policy] OK kernel=${binary}`)
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error('[verify-dns-follow-policy] FAIL:', error)
    process.exit(1)
  }
)
