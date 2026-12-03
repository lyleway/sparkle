// [INPUT] node:assert · proxyNodeFingerprintCore::computeProxyNodeFingerprint (POS: 节点指纹) · sparkleAgyEvidence::AgyProductionEvidence (POS: agy 出口生产证据采集)
// [OUTPUT] NOW · 时间常量 · AGY_GROUP · Proxy · 节点夹具（TW1…US1/HK1/ANYTLS/JP1/JP2/NODES/POOL，默认订阅没有日本节点，日本节点经 addJapanNodes 加入）· cacheKey/cacheRecord · LeafTest/leafTested/killNodes（provider 单点拨测的记录与让节点拨测超时）· CliOutcome 及常用结局（含只有 CLI 日志里才看得出的结局：aicode 拒绝 / 超时、生成请求被限流 429、CLI 没登录，及其真实形状的日志；没登录上的几种原因：没有登录 / 被 Google 拒绝 / 刷新令牌出错，它们在拉起授权页后干等的结局 oauthPrompt）· managerBackup（Agy 管家钥匙串备份的文本）· dialFailureLine · productionEvidence（含请求在出口上传输失败的 stalls；world.evidenceAt 按读取时刻回放时间线）· world · Spawned（假 CLI 的一次启动记录）· resetWorld · addJapanNodes · callsStarting · outcomesByNode · assertLog/assertNoLog
// [POS] sparkleAgyProbe 行为测试的共享状态与夹具数据：world 是替身（配置、mihomo 控制器、假 agy CLI）读写的唯一状态，
// 用例通过它编排场景、读取观察结果。仅供测试使用。

import assert from 'node:assert/strict'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import type { AgyProductionEvidence } from './sparkleAgyEvidence'

export const NOW = 1_700_000_000_000
export const MINUTE_MS = 60 * 1000
export const HOUR_MS = 60 * MINUTE_MS
export const AGY_GROUP = '🎯 agy 专用'
export type Proxy = Record<string, unknown>

const ss = (name: string, host: string): Proxy => ({
  name,
  type: 'ss',
  server: `${host}.example.com`,
  port: 443
})

export const TW1 = ss('台湾-1', 'tw1')
export const TW2 = ss('台湾-2', 'tw2')
export const JP1 = ss('日本-1', 'jp1')
export const JP2 = ss('日本-2', 'jp2')
export const KR1 = ss('韩国-1', 'kr1')
export const SG1 = ss('新加坡-1', 'sg1')
export const US1 = ss('美国-1', 'us1')
export const HK1 = ss('香港-1', 'hk1')
export const ANYTLS: Proxy = {
  name: '台湾-AnyTLS',
  type: 'anytls',
  server: 'anytls.example.com',
  port: 443
}
/**
 * 默认订阅里没有日本节点：agy 的首选地区是日本，没有日本节点时行为必须与没有这条偏好时完全一致，
 * 多数用例借此验证修复 / 复测的机制本身；日本相关的用例用 `addJapanNodes` 把它加进来。
 */
export const NODES: Proxy[] = [TW1, TW2, KR1, SG1, US1, HK1, ANYTLS]
/** 进得了 agy 池的节点，顺序同默认地区优先级。 */
export const POOL = ['台湾-1', '台湾-2', '台湾-AnyTLS', '韩国-1', '新加坡-1', '美国-1']

export const cacheKey = (proxy: Proxy): string => computeProxyNodeFingerprint(proxy)

export function cacheRecord(
  usable: boolean,
  rttMs = 100,
  ageMs = 0
): { usable: boolean; rttMs: number; checkedAt: number } {
  return { usable, rttMs, checkedAt: NOW - ageMs }
}

/**
 * 假 agy CLI 的结局；rttMs 是这次请求「花掉」的耗时，默认 1ms；
 * log 是进程退出前按 `--log-file` 写到磁盘的日志，不给就不写（真实 CLI 没写出日志的情形）；
 * `oauth` 是没登录上：日志写完后 CLI 调用 `open` 拉起授权页（授权页拦截留下标记），之后和 `hang` 一样一直不退出；
 * `afterExit` 在进程退出（`close` 已发出）之后同步执行，只对会退出的结局有意义：测试借它在「进程已退出、结果还没读完」的间隙里推进时钟。
 */
export type CliOutcome = (
  | { kind: 'ok' }
  | { kind: 'location' }
  | { kind: 'hang' }
  | { kind: 'oauth' }
  | { kind: 'error' }
  | { kind: 'throw' }
  | { kind: 'chunks'; chunks: Array<{ stream: 'stdout' | 'stderr'; text: string }>; code: number }
) & { rttMs?: number; log?: string; afterExit?: () => void }

export const OK: CliOutcome = { kind: 'ok' }
export const LOCATION: CliOutcome = { kind: 'location' }
export const HANG: CliOutcome = { kind: 'hang' }
export const okAfter = (rttMs: number): CliOutcome => ({ kind: 'ok', rttMs })

/** 官方 CLI 日志里 aicode 拒绝出口地区的片段（真实日志的形状：先超时，再带着 403 重试）。 */
export const AICODE_REJECTION_LOG = [
  'W1119 15:05:46.363174     296 code_assist_client.go:509] CCPA routed this account to AICode, but AICode FetchConfig failed, serving CCPA\'s flags: failed to make AI Code FetchConfig request: Get "https://aicode.googleapis.com/v1alpha:fetchConfig": context deadline exceeded',
  'W1119 15:05:47.028126     472 code_assist_client.go:475] AICode FetchConfig failed, falling back to CCPA ListExperiments: failed to make AI Code FetchConfig request: "403 Forbidden"',
  '    "message": "Your location is not eligible for this service at this time. Detected location: CN.",',
  '        "reason": "LOCATION_NOT_ELIGIBLE",'
].join('\n')

/** aicode 只是超时、没有拒绝地区的日志（健康出口上同样会出现）。 */
export const AICODE_TIMEOUT_LOG =
  'W1119 15:35:51.473676     320 code_assist_client.go:509] CCPA routed this account to AICode, but AICode FetchConfig failed, serving CCPA\'s flags: failed to make AI Code FetchConfig request: Get "https://aicode.googleapis.com/v1alpha:fetchConfig": context deadline exceeded'

/** 生成请求成功（退出码 0），但 aicode 在日志里拒绝了这个出口的地区。 */
export const OK_BUT_AICODE_REJECTED: CliOutcome = { kind: 'ok', log: AICODE_REJECTION_LOG }

/** 已登录的运行启动瞬间也会打印「未登录」：静默登录成功之前 token 还没就绪，不能据此判断没登录。 */
export const SIGNED_IN_STARTUP_LOG = [
  'E1128 16:39:31.374982      77 errorreport.go:282] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.',
  'I1128 16:39:31.528456       1 printmode.go:410] Print mode: not authenticated, trying silent auth',
  'I1128 16:39:34.107746       1 printmode.go:412] Print mode: silent auth succeeded'
].join('\n')

/** 生成请求被 Google 限流（账号额度用尽）的 CLI 日志（真实日志的形状）：请求已经到达 Google 并得到了回应。 */
export const GENERATION_RATE_LIMITED_LOG = [
  SIGNED_IN_STARTUP_LOG,
  'E1128 16:39:37.657192     698 errorreport.go:282] generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 120h41m14s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 120h41m14s.',
  'E1128 16:39:37.674201       1 session.go:286] Print mode: run ended with error and no response: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 120h41m14s.'
].join('\n')

/** 没登录、交互式 OAuth 一直等不到授权的 CLI 日志（真实日志的形状）：请求根本没发出去。 */
export const AUTH_TIMED_OUT_LOG = [
  'I1128 17:09:42.702272       1 printmode.go:410] Print mode: not authenticated, trying silent auth',
  'I1128 17:09:42.740832       1 printmode.go:416] Print mode: silent auth failed',
  'I1128 17:09:42.740893       1 printmode.go:433] Print mode: triggering interactive OAuth',
  'E1128 17:10:42.747998       1 printmode.go:483] Print mode: auth timed out'
].join('\n')

/** 生成请求被限流：进程以非零码退出，429 只写在 CLI 日志里。 */
export const RATE_LIMITED: CliOutcome = {
  kind: 'chunks',
  chunks: [
    { stream: 'stderr', text: 'Individual quota reached. Please upgrade your subscription.' }
  ],
  code: 1,
  log: GENERATION_RATE_LIMITED_LOG
}

/** CLI 没登录：输出里的登录文案本身会被当成登录问题，终态以日志里的 `auth timed out` 为准。 */
export const NOT_SIGNED_IN: CliOutcome = {
  kind: 'chunks',
  chunks: [{ stream: 'stderr', text: 'error: not logged in' }],
  code: 1,
  log: AUTH_TIMED_OUT_LOG
}

/** CLI 在发请求之前就拒绝了调用本身（真实文案，实测于非法的 `--effort`）：对任何出口都得不出结论。 */
export const INVOCATION_REJECTED: CliOutcome = {
  kind: 'chunks',
  chunks: [
    {
      stream: 'stderr',
      text: 'error: invalid model selection (--model "" --effort "bogus"): invalid --effort "bogus" (valid: low, medium, high, xhigh, max)'
    }
  ],
  code: 1
}

const PRINT_MODE_START =
  'I1128 19:37:32.282118       1 printmode.go:209] Print mode: starting (promptLength=22, model="", conversationID="")'

/** 没登录上、拉起授权页时的 CLI 日志（真实形状）：没有任何已保存的登录，静默登录一步就失败。 */
export const NO_LOGIN_PROMPT_LOG = [
  PRINT_MODE_START,
  'I1128 19:37:32.309264       1 printmode.go:410] Print mode: not authenticated, trying silent auth',
  'I1128 19:37:32.309545       1 printmode.go:416] Print mode: silent auth failed',
  'I1128 19:37:32.309555       1 printmode.go:433] Print mode: triggering interactive OAuth'
].join('\n')

/** 保存的登录被 Google 拒绝（令牌失效 / 被吊销）：刷新令牌换不到新的访问令牌（真实形状）。 */
export const LOGIN_REJECTED_LOG = [
  PRINT_MODE_START,
  'I1128 19:37:33.241935       1 printmode.go:410] Print mode: not authenticated, trying silent auth',
  'I1128 19:37:33.242653     414 keyring.go:64] keyringAuth: loaded token, expiry=2020-01-01 00:00:00 +0000 UTC expired=true',
  'W1128 19:37:34.798736     414 browser.go:258] token refresh failed: oauth2: "invalid_grant" "Bad Request"',
  'I1128 19:37:34.798786     414 keyring.go:76] keyringAuth: saved token invalid: oauth2: "invalid_grant" "Bad Request"',
  'I1128 19:37:34.798809       1 printmode.go:416] Print mode: silent auth failed',
  'I1128 19:37:34.798821       1 printmode.go:433] Print mode: triggering interactive OAuth'
].join('\n')

/** 出口连不上令牌端点：刷新令牌时的网络错误，登录本身没被否定（真实形状，出口不可达时的实测日志）。 */
export const REFRESH_NETWORK_FAILED_LOG = [
  PRINT_MODE_START,
  'I1128 19:37:35.262252       1 printmode.go:410] Print mode: not authenticated, trying silent auth',
  'I1128 19:37:35.262467     363 keyring.go:64] keyringAuth: loaded token, expiry=2020-01-01 00:00:00 +0000 UTC expired=true',
  'W1128 19:37:35.263258     363 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused',
  'W1128 19:37:35.263288     363 keyring.go:74] keyringAuth: token validation failed due to network error (token may still be valid): Post "https://oauth2.googleapis.com/token": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused',
  'I1128 19:37:35.263305       1 printmode.go:416] Print mode: silent auth failed',
  'I1128 19:37:35.263317       1 printmode.go:433] Print mode: triggering interactive OAuth'
].join('\n')

/** Google 令牌端点的瞬时故障：回了一个不是「拒绝」的 oauth2 错误码，登录本身没被否定。 */
export const REFRESH_INTERNAL_FAILURE_LOG = [
  PRINT_MODE_START,
  'I1128 19:37:36.241935       1 printmode.go:410] Print mode: not authenticated, trying silent auth',
  'W1128 19:37:37.798736     414 browser.go:258] token refresh failed: oauth2: "internal_failure"',
  'I1128 19:37:37.798809       1 printmode.go:416] Print mode: silent auth failed',
  'I1128 19:37:37.798821       1 printmode.go:433] Print mode: triggering interactive OAuth'
].join('\n')

/** 没登录上：日志（`log` 说明是哪一种原因）写完后 CLI 拉起授权页，然后一直干等。 */
export const oauthPrompt = (log: string): CliOutcome => ({ kind: 'oauth', log })

/** 一份可保存的登录（官方 CLI 登录文件的形状）；`extra` 覆盖或补充顶层字段。 */
export function loginPayload(
  email: string,
  refreshToken: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: {
      access_token: `access-of-${refreshToken}`,
      expires_in: 3599,
      expiry: '2026-11-28T10:00:00Z',
      refresh_token: refreshToken,
      token_type: 'Bearer'
    },
    ...extra
  }
}

/** Agy 管家写进钥匙串的备份文本（真实形状：带 go-keyring 前缀的 base64 JSON）。 */
export const managerBackup = (payload: Record<string, unknown>): string =>
  `go-keyring-base64:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`

/** 内核对一条拨号失败的 TCP 连接打的 warning（真实日志的形状，见 verify:failover 对真实内核的校验）。 */
export const dialFailureLine = (group: string, source = '198.18.0.1:62341(agy)'): string =>
  `[TCP] dial ${group} (match DomainKeyword/cloudcode-pa) ${source} --> daily-cloudcode-pa.googleapis.com:443 error: 36.232.22.213:18115 connect error: dial tcp 36.232.22.213:18115: i/o timeout`

/**
 * 用户真实 agy 会话的生产证据：`rejections` 是生成请求被拒的记录时间，`stalls` 是请求在出口上传输失败
 * （TLS 握手超时、连接被断、拨号超时）的记录时间，`lastActivityMs` 是最近一次会话写日志的时间。
 */
export function productionEvidence(
  input: { rejections?: number[]; stalls?: number[]; lastActivityMs?: number | null } = {}
): AgyProductionEvidence {
  return {
    rejections: { generation: input.rejections ?? [], aicode: [] },
    stalls: input.stalls ?? [],
    lastActivityMs: input.lastActivityMs ?? null
  }
}

export interface Spawned {
  bin: string
  args: string[]
  env: NodeJS.ProcessEnv
}

/** 一次 provider 叶子单点拨测：经哪个 provider、拨哪个节点、拨哪个地址、超时多久。 */
export interface LeafTest {
  provider: string
  node: string
  url: string
  timeoutMs: number
}

export const world = {
  profile: { current: 'p1' } as { current?: string },
  profileFailure: undefined as undefined | { reason: unknown },
  profileReads: 0,
  profileProxies: NODES as Proxy[],
  appConfig: {} as { proxySwitchPriority?: string[] },
  selection: '台湾-1' as string | undefined,
  members: [...POOL],
  /** 隐藏探测通道当前固定的节点；探测进程每次启动时的出口就是它。 */
  channelNode: undefined as string | undefined,
  /** 通道切不到的节点（订阅里没有它之类）：切换接口报错。 */
  channelRefused: new Set<string>(),
  /** 控制器整体不可用：通道切换一律报错。 */
  channelFailure: false,
  groupMissing: false,
  changeRefused: new Set<string>(),
  /** 切换接口本身报错（而不是返回「没切成」）。 */
  changeFailure: false,
  closeFailure: false,
  updateFailure: undefined as undefined | { reason: unknown },
  /** 重载 provider 后 mihomo 把组选择落到这个节点，而不是「选中节点还在就保持、没了落到第一个」。 */
  afterUpdateSelection: undefined as string | undefined,
  /** 按出场顺序消耗；用完后按节点查 outcomeByNode，再回落 defaultOutcome。 */
  outcomes: [] as CliOutcome[],
  outcomeByNode: {} as Record<string, CliOutcome>,
  defaultOutcome: OK as CliOutcome,
  /** 每次启动 agy 时隐藏探测通道固定的节点（探测结论归属的出口）。 */
  probedVia: [] as string[],
  spawns: [] as Spawned[],
  killed: [] as string[],
  killFailure: false,
  /** performance.now() 的假读数：假进程「完成」时按 rttMs 推进，探测耗时因此可精确编排。 */
  perfNowMs: 0,
  /** 悬挂中的假进程等多久才会被探测超时杀掉；runBootstrap 据此推进时钟。 */
  hangingTimeoutMs: undefined as number | undefined,
  /** 每次启动 agy 之前调用，参数是这是第几次启动（从 1 开始）。 */
  onSpawn: undefined as undefined | ((count: number) => void),
  /** subscribeMihomoAlerts 登记的监听器；用例经 emitAlert 向它们投递内核告警。 */
  alertListeners: [] as Array<(log: ControllerLog) => void>,
  /** 经任一 provider 单点拨测都超时的节点；默认全部连得通。 */
  unreachable: new Set<string>(),
  /** 单点拨测的记录，按发生顺序。 */
  leafTests: [] as LeafTest[],
  /** 每次单点拨测给出结果之前调用（可以挂起拨测），参数是这是第几次拨测（从 1 开始）。 */
  onLeafTest: undefined as undefined | ((test: LeafTest, count: number) => void | Promise<void>),
  /** provider 列表读不到（控制器不可用）。 */
  providersFailure: false,
  /** 用户真实 agy 会话日志里的生产证据；collectAgyProductionEvidence 的替身读它。 */
  evidence: productionEvidence(),
  /** 按「读证据的那一刻」给出证据（回放真实时间线用）；设了就优先于静态的 `evidence`。 */
  evidenceAt: undefined as undefined | ((nowMs: number) => AgyProductionEvidence),
  /** Agy 管家的钥匙串备份：账号（邮箱）→ `security -w` 打印的文本；没有的账号就是条目不存在。 */
  managerBackups: {} as Record<string, string>,
  /** `security` 整体失败（比如钥匙串被锁）时的退出码；不给就正常读。 */
  securityFailureCode: undefined as number | undefined,
  /** 每次调用 `security` 的命令行（含可执行文件）。 */
  securityCalls: [] as string[][],
  calls: [] as string[],
  logs: [] as string[],
  /** 每条日志写下的时刻，与 `logs` 一一对应。 */
  logTimes: [] as number[],
  logFailure: false
}

export function resetWorld(): void {
  world.profile = { current: 'p1' }
  world.profileFailure = undefined
  world.profileReads = 0
  world.profileProxies = NODES
  world.appConfig = {}
  world.selection = '台湾-1'
  world.members = [...POOL]
  world.channelNode = undefined
  world.channelRefused = new Set()
  world.channelFailure = false
  world.groupMissing = false
  world.changeRefused = new Set()
  world.changeFailure = false
  world.closeFailure = false
  world.updateFailure = undefined
  world.afterUpdateSelection = undefined
  world.outcomes = []
  world.outcomeByNode = {}
  world.defaultOutcome = OK
  world.probedVia = []
  world.spawns = []
  world.killed = []
  world.killFailure = false
  world.perfNowMs = 0
  world.hangingTimeoutMs = undefined
  world.onSpawn = undefined
  world.alertListeners = []
  world.unreachable = new Set()
  world.leafTests = []
  world.onLeafTest = undefined
  world.providersFailure = false
  world.evidence = productionEvidence()
  world.evidenceAt = undefined
  world.managerBackups = {}
  world.securityFailureCode = undefined
  world.securityCalls = []
  world.calls = []
  world.logs = []
  world.logTimes = []
  world.logFailure = false
}

/** 订阅里多几个日本节点（默认只有 JP1），它们同时是组里的成员，仿佛 provider 已经收录了它们。 */
export function addJapanNodes(nodes: Proxy[] = [JP1]): void {
  world.profileProxies = [...world.profileProxies, ...nodes]
  world.members = [...world.members, ...nodes.map((node) => String(node.name))]
}

export const callsStarting = (prefix: string): string[] =>
  world.calls.filter((call) => call.startsWith(prefix))

/** 单点拨测的记录，写成 `provider:节点`。 */
export const leafTested = (): string[] =>
  world.leafTests.map(({ provider, node }) => `${provider}:${node}`)

/** 这些节点经任何 provider 单点拨测都超时。 */
export function killNodes(...nodes: string[]): void {
  for (const node of nodes) {
    world.unreachable.add(node)
  }
}

/** 让每个节点各自有一个固定结局。 */
export function outcomesByNode(outcomes: Record<string, CliOutcome>): void {
  world.outcomeByNode = outcomes
}

export function assertLog(fragment: string): void {
  assert.ok(
    world.logs.some((line) => line.includes(fragment)),
    `missing log "${fragment}" in:\n${world.logs.join('')}`
  )
}

export function assertNoLog(fragment: string): void {
  assert.ok(
    !world.logs.some((line) => line.includes(fragment)),
    `unexpected log "${fragment}" in:\n${world.logs.join('')}`
  )
}
