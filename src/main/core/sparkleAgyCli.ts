// [INPUT] 官方 agy CLI（~/.local/bin/agy）· 探测专用干净目录 · 调用方给的出口代理地址 ·
//         sparkleAgyOauthTrap::OAUTH_MARKER_ENV/installOauthTrap (POS: 探测进程的授权页拦截) ·
//         sparkleAgyProbeLogin::prepareProbeLogin (POS: 探测登录的准备) ·
//         sparkleAgyProbeLoginCore::classifySignInFailure/describeSignInFailure (POS: 探测登录的纯逻辑) ·
//         sparkleAgyProbeMethod::AGY_PROBE_ARGS (POS: 探测手段的唯一定义) ·
//         sparkleAgyProviderCore::AGY_LOCATION_REJECTION (POS: agy provider 与分组配置) ·
//         utils/dirs::dataDir (POS: 应用目录与路径常量)
// [OUTPUT] AGY_PROBE_DIR · requestNativeAgy · NativeAgyResponse
// [POS] 跑一次官方 agy CLI 的真实请求，把这次运行归类成 HTTP 状态：地区被拒 → 400，退出码 0 → 200，
// 生成请求被限流 → 429（请求已到达 Google，链路是通的），登录问题 → 403，其余 → 500。
// 没登录上不归类、单独报告（请求没发出去）：按日志分成「没有可用登录 / 被 Google 拒绝」（`unauthenticated`，与出口无关）
// 与「刷新令牌时出错」（`refresh-failed`：出口连不上令牌端点或 Google 瞬时故障，登录本身没被否定，只是这个出口这次没跑通）。
// CLI 拒绝了这次调用本身（参数或取值不被接受，请求没发出去）同样不归类：`blind`——探测手段失效，对任何出口都测不出结论，
// 与出口好坏无关；把它当成「出口没跑通」会让每个候选都「测不出」，巡检据此空转。
// 登录来源：探测账号文件指定了账号，就用 Agy 管家里该账号的登录（同步进探测目录自己的登录文件、强制只用它）；没指定就沿用 CLI 自己的登录。
// 没登录上时 CLI 会拉起授权页然后干等，授权页拦截一看到拉起就立刻杀掉进程收场。
// 地区被拒有两处证据：生成请求的 400 在 CLI 输出里；aicode 的 403 `LOCATION_NOT_ELIGIBLE` 只写进 CLI 日志，
// 此时生成请求常常仍返回 200，所以每次运行都指定独立的日志文件并读取它；生成请求的 429 与没登录的终态同样只在日志里。
// 干净目录不加载用户的 skills / MCP / 全局规则（34k → 6.9k input），同时保留官方客户端的全部请求特征。
// 出口由调用方用环境变量代理指定：探测进程的全部连接经这个代理出站，不碰用户正在使用的 TUN 路由。

import { spawn } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { copyFile, mkdir, readdir, readFile, stat, unlink } from 'fs/promises'
import path from 'path'
import { dataDir } from '../utils/dirs'
import { installOauthTrap, OAUTH_MARKER_ENV } from './sparkleAgyOauthTrap'
import { prepareProbeLogin } from './sparkleAgyProbeLogin'
import { classifySignInFailure, describeSignInFailure } from './sparkleAgyProbeLoginCore'
import { AGY_PROBE_ARGS } from './sparkleAgyProbeMethod'
import { AGY_LOCATION_REJECTION } from './sparkleAgyProviderCore'

const AGY_BIN = path.join(homedir(), '.local/bin/agy')
/**
 * 探测专用数据目录：只保留官方 CLI 的最小状态（登录或来自 CLI 自己的存储，或是下面登录文件里同步来的探测账号）。
 * 不能复用 ~/.gemini/antigravity-cli —— 那里会加载用户的 skills / MCP / 全局规则，
 * 单次 print 的 input 从 6.9k 膨胀到 34k（实测）。
 */
export const AGY_PROBE_DIR = path.join(dataDir(), 'agy-probe')
const AGY_PROBE_CLI_DIR = path.join(AGY_PROBE_DIR, 'antigravity-cli')
const AGY_OAUTH_TRAP_DIR = path.join(AGY_PROBE_DIR, 'oauth-trap')
const AGY_PROBE_LOG_SUBDIR = 'log'
/** 让官方 CLI 只用探测目录里的登录文件，不碰系统钥匙串里的登录（那是别的使用方的）。 */
const FILE_TOKEN_STORAGE_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'
/** 授权页拦截的标记文件多久看一次：越短没登录时收场越快，只是一次 `existsSync`。 */
const OAUTH_POLL_MS = 250
/**
 * 探测产物只用于事后排查，保留 24h 后清掉：
 * 一次性会话的 SQLite 每次约 448KB（每天约 22MB），每次运行的 CLI 日志约 25KB；授权页标记正常运行结束就删，这里兜底崩溃遗留的。
 */
const AGY_PROBE_ARTIFACT_TTL_MS = 24 * 60 * 60 * 1000
const AGY_PROBE_ARTIFACTS = [
  { dir: 'conversations', pattern: /\.db(?:-(?:wal|shm))?$/ },
  { dir: AGY_PROBE_LOG_SUBDIR, pattern: /\.(?:log|oauth)$/ }
] as const
/** 判定依据截取命中处前后各多少字符：既要让命中的文案留在里面，又不把整份日志带出去。 */
const EVIDENCE_CONTEXT_CHARS = 120
/** 输出里的登录 / 权限问题：与出口无关，不能怪到节点头上。 */
const AUTH_PROBLEM = /FAILED_PRECONDITION|PERMISSION_DENIED|not logged|sign in|authentication/i

/**
 * 生成请求自己被 Google 限流（账号额度用尽）：请求已经经出口到达 Google 并得到了回应。
 * 只认生成请求这一条：拉实验配置、模型列表等其它请求被限流，说明不了生成接口是通的。
 */
const GENERATION_RATE_LIMITED =
  /generating and executing: transport error \(ResourceExhausted, HTTP 429\)/

/**
 * 没登录、交互式 OAuth 一直等不到授权：CLI 在日志里留下的终态，请求根本没发出去。
 * 已登录的运行在启动瞬间也会打印「未登录」（静默登录成功之前 token 还没就绪），所以只认这条终态。
 */
const AUTH_TIMED_OUT = /Print mode: auth timed out/

/**
 * CLI 自己拒绝了这次调用（取值不被接受：`invalid model selection`；参数不存在：`flags provided but not defined`），
 * 请求没发出去。两句都是 CLI 的原文，实测于每种非法参数的真实运行。
 */
const INVOCATION_REJECTED = /invalid model selection|flags? provided but not defined/

/**
 * 一次 agy CLI 探测的原始结果：拿到响应（已归类成 HTTP 状态）、CLI 起不来、没登录（`reason` 写进日志）、
 * 刷新登录令牌时出错（令牌没被否定，见 `classifySignInFailure` 的 `transient`）、调用本身被 CLI 拒绝
 * （`blind`：探测手段失效，`evidence` 是 CLI 的原文片段），或超时被杀。
 */
export type NativeAgyResponse =
  | { kind: 'response'; status: number; body: string }
  | { kind: 'unreachable' }
  | { kind: 'unauthenticated'; reason: string }
  | { kind: 'refresh-failed' }
  | { kind: 'blind'; evidence: string }
  | { kind: 'timeout' }

/** 清掉目录里超过保留期、且名字符合 `pattern` 的文件；目录不存在或单个文件删不掉都不影响探测。 */
async function pruneStaleFiles(dir: string, pattern: RegExp): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return
  }
  const cutoff = Date.now() - AGY_PROBE_ARTIFACT_TTL_MS
  await Promise.all(
    entries
      .filter((name) => pattern.test(name))
      .map(async (name) => {
        const filePath = path.join(dir, name)
        try {
          const info = await stat(filePath)
          if (info.mtimeMs < cutoff) {
            await unlink(filePath)
          }
        } catch {
          // 清理是 best-effort，失败不影响探测。
        }
      })
  )
}

/** 探测目录只初始化一次；失败也继续 spawn，由 agy 自行创建目录。 */
let agyProbeDirReady: Promise<void> | null = null
/** 授权页拦截脚本所在目录；放不了（非 macOS、磁盘问题）就是 undefined，探测只是没了快速识别。 */
let oauthTrapDir: string | undefined

function ensureAgyProbeDir(): Promise<void> {
  if (agyProbeDirReady) {
    return agyProbeDirReady
  }
  agyProbeDirReady = (async () => {
    await mkdir(AGY_PROBE_CLI_DIR, { recursive: true })
    oauthTrapDir = await installOauthTrap(AGY_OAUTH_TRAP_DIR)
    // 复用主目录的 installation_id：同一台机器不应因为探测目录多出一个“新设备”。
    try {
      await copyFile(
        path.join(homedir(), '.gemini/antigravity-cli/installation_id'),
        path.join(AGY_PROBE_CLI_DIR, 'installation_id'),
        constants.COPYFILE_EXCL
      )
    } catch {
      // 已存在或主目录没有该文件：保持现状即可。
    }
    await Promise.all(
      AGY_PROBE_ARTIFACTS.map(({ dir, pattern }) =>
        pruneStaleFiles(path.join(AGY_PROBE_CLI_DIR, dir), pattern)
      )
    )
  })().catch(() => undefined)
  return agyProbeDirReady
}

let probeLogSequence = 0

/** 每次运行独占一个日志文件：默认的日志按启动时间（秒）命名，并发运行会撞名，读取时也无法确定哪一份属于这次运行。 */
function nextProbeLogFile(): string {
  probeLogSequence += 1
  return path.join(
    AGY_PROBE_CLI_DIR,
    AGY_PROBE_LOG_SUBDIR,
    `probe-${Date.now()}-${probeLogSequence}.log`
  )
}

/** 本次运行的 CLI 日志；读不到（CLI 没写出来、文件不可读）就当没有证据，不因此给节点定性。 */
async function readProbeLog(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return ''
  }
}

interface CliRun {
  code: number | null
  /** stdout + stderr。 */
  output: string
  /** 本次运行的 CLI 日志；读不到时为空串。 */
  log: string
  /** CLI 拉起过授权页（被授权页拦截发现并杀掉）：没登录上，请求没发出去。 */
  prompted: boolean
}

/** `pattern` 先在输出里、再在日志里命中时，返回命中处前后的一小段原文作为判定依据；没命中返回 undefined。 */
function evidenceIn(pattern: RegExp, { output, log }: CliRun): string | undefined {
  for (const text of [output, log]) {
    const hit = pattern.exec(text)
    if (hit) {
      return text.slice(
        Math.max(0, hit.index - EVIDENCE_CONTEXT_CHARS),
        hit.index + hit[0].length + EVIDENCE_CONTEXT_CHARS
      )
    }
  }
  return undefined
}

/**
 * 一次运行归类，先命中的先算：
 * 1. 地区被拒 → 400：先于退出码，因为 aicode 拒绝的出口上生成请求常常仍然成功；
 * 2. 退出码 0 → 200；
 * 3. 生成请求被限流 → 429：请求已经到达 Google，链路是通的，只是账号没有额度；
 * 4. 没登录上（拉起过授权页，或日志终态是等不到授权）→ 不是响应：请求没发出去；
 *    登录问题与出口无关（`unauthenticated`），刷新令牌时出错但登录没被否定的算这个出口这次没跑通（`refresh-failed`）；
 * 5. CLI 拒绝了调用本身 → `blind`：同样没发请求；排在登录之后，没登录的 CLI 也可能顺带报别的错；
 * 6. 输出里的登录 / 权限问题 → 403，其余 → 500。
 * `account` 是探测账号（没指定探测账号就是 undefined），只用来让没登录的原因说得清楚。
 */
function classifyCliRun(run: CliRun, account: string | undefined): NativeAgyResponse {
  const rejection = evidenceIn(AGY_LOCATION_REJECTION, run)
  if (rejection !== undefined) {
    return { kind: 'response', status: 400, body: rejection }
  }
  if (run.code === 0) {
    return { kind: 'response', status: 200, body: run.output }
  }
  const rateLimited = evidenceIn(GENERATION_RATE_LIMITED, run)
  if (rateLimited !== undefined) {
    return { kind: 'response', status: 429, body: rateLimited }
  }
  if (run.prompted || AUTH_TIMED_OUT.test(run.log)) {
    const failure = classifySignInFailure(run.log)
    return failure === 'transient'
      ? { kind: 'refresh-failed' }
      : { kind: 'unauthenticated', reason: describeSignInFailure(failure, account) }
  }
  const rejectedInvocation = evidenceIn(INVOCATION_REJECTED, run)
  if (rejectedInvocation !== undefined) {
    return { kind: 'blind', evidence: rejectedInvocation }
  }
  return { kind: 'response', status: AUTH_PROBLEM.test(run.output) ? 403 : 500, body: run.output }
}

/** 会改变请求目标或绕过出口代理的环境变量：探测必须只经指定出口、只打官方端点。 */
const BYPASS_ENV_NAMES = [
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_API_KEY',
  'CLOUD_CODE_URL',
  'NO_PROXY',
  'no_proxy'
] as const

/** 授权页拦截的一次运行：脚本目录排在 PATH 最前，标记文件是这次运行专用的。 */
interface OauthTrap {
  dir: string
  marker: string
}

/**
 * 只给探测进程用的环境：全部出站走 `proxyUrl`，用户 shell 里的 NO_PROXY 之类不能让某些连接绕开它。
 * `managed`（用探测账号的登录）时强制只用探测目录里的登录文件；有授权页拦截时再加上它。
 */
function buildProbeEnv(
  proxyUrl: string,
  managed: boolean,
  trap: OauthTrap | undefined
): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of BYPASS_ENV_NAMES) {
    delete env[name]
  }
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) {
    env[name] = proxyUrl
  }
  if (managed) {
    env[FILE_TOKEN_STORAGE_ENV] = '1'
  }
  if (trap) {
    env.PATH = [trap.dir, env.PATH].filter(Boolean).join(path.delimiter)
    env[OAUTH_MARKER_ENV] = trap.marker
  }
  return env
}

/** 授权页标记与本次运行的日志同名不同后缀：一次运行一份，互不串。 */
const oauthMarkerOf = (logFile: string): string => logFile.replace(/\.log$/, '.oauth')

export async function requestNativeAgy(
  timeoutMs: number,
  proxyUrl: string
): Promise<NativeAgyResponse> {
  await ensureAgyProbeDir()
  const login = await prepareProbeLogin(AGY_PROBE_CLI_DIR)
  if (login.kind === 'unavailable') {
    return { kind: 'unauthenticated', reason: login.reason }
  }
  const account = login.kind === 'managed' ? login.account : undefined
  return new Promise((resolve) => {
    const printTimeoutSec = Math.max(15, Math.floor(timeoutMs / 1000) - 5)
    const logFile = nextProbeLogFile()
    const trap =
      oauthTrapDir === undefined ? undefined : { dir: oauthTrapDir, marker: oauthMarkerOf(logFile) }
    const env = buildProbeEnv(proxyUrl, account !== undefined, trap)
    let child
    try {
      child = spawn(
        AGY_BIN,
        [
          '--gemini_dir',
          AGY_PROBE_DIR,
          '--log-file',
          logFile,
          '--print',
          'Reply with exactly: OK',
          ...AGY_PROBE_ARGS,
          '--print-timeout',
          `${printTimeoutSec}s`,
          '--output-format',
          'text'
        ],
        { env, stdio: ['ignore', 'pipe', 'pipe'] }
      )
    } catch {
      resolve({ kind: 'unreachable' })
      return
    }

    let stdout = ''
    let stderr = ''
    let prompted = false

    const kill = (): void => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已经退出，忽略即可。
      }
    }
    const stopWaiting = (): void => {
      clearTimeout(timer)
      clearInterval(watcher)
    }
    // promise 只会兑现一次，先到的结局（退出 / 报错 / 超时 / 拉起授权页）为准；兑现时一并清掉定时器与授权页标记。
    const finish = (value: NativeAgyResponse): void => {
      stopWaiting()
      if (trap) {
        void unlink(trap.marker).catch(() => undefined)
      }
      resolve(value)
    }
    const classify = (code: number | null): void => {
      void readProbeLog(logFile).then((log) => {
        finish(classifyCliRun({ code, output: `${stdout}\n${stderr}`, log, prompted }, account))
      })
    }

    const timer = setTimeout(() => {
      kill()
      finish({ kind: 'timeout' })
    }, timeoutMs)
    // 没登录上时 CLI 拉起授权页（授权页拦截留下标记）后只会干等：看到标记就收场，不等它自己超时。
    // 回调必须同步（existsSync）：杀进程与取消超时在同一拍完成，超时不可能抢在读日志之前兑现。
    const watcher = trap
      ? setInterval(() => {
          if (!existsSync(trap.marker)) {
            return
          }
          prompted = true
          stopWaiting()
          kill()
          classify(null)
        }, OAUTH_POLL_MS)
      : undefined

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 16384) {
        stdout += chunk.toString()
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 16384) {
        stderr += chunk.toString()
      }
    })
    child.on('error', () => finish({ kind: 'unreachable' }))
    // 拉起授权页的运行已经由上面收场，这里的退出是被它杀掉的。
    child.on('close', (code) => {
      if (!prompted) {
        // 进程已经退出：超时与授权页轮询到此为止，不能在读日志的间隙里抢先兑现。
        stopWaiting()
        classify(code)
      }
    })
  })
}
