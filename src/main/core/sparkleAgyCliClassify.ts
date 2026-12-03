// [INPUT] sparkleAgyProbeLoginCore::classifySignInFailure/describeAccountIneligible/describeSignInFailure (POS: 探测登录的纯逻辑) ·
//         sparkleAgyProviderCore::AGY_LOCATION_REJECTION (POS: agy provider 与分组配置) ·
//         sparkleAgyStallCore::hasAgyExitTransportFailure (POS: agy 出口卡死的日志证据)
// [OUTPUT] CliRun · NativeAgyResponse · classifyCliRun
// [POS] 把一次官方 agy CLI 运行归类成 HTTP 状态（纯逻辑，无 I/O）：地区被拒 → 400，退出码 0 → 200，
// 生成请求被限流 → 429（请求已到达 Google，链路是通的），登录问题 → 403，其余 → 500。
// 请求没发出去的终态不归类、单独报告：没登录上、账号被 Google 拒绝使用、CLI 拒绝了调用本身。
// 没登录上按日志分成「没有可用登录 / 被 Google 拒绝」（`unauthenticated`，与出口无关）
// 与「刷新令牌时出错」（`refresh-failed`：出口连不上令牌端点或 Google 瞬时故障，登录本身没被否定，只是这个出口这次没跑通）。
// 账号被拒（`account-ineligible`）是另一回事：登录是好的，Google 要求先验证或根本没有使用资格；
// 资格检查先于生成请求，与出口无关，必须单独归类——落进「其余 → 500」会让每个节点都被记成失败。
// 但资格检查没过不一定是账号的问题：出口连不上资格端点时同样收场，那才是出口的问题，所以要有 Google 明确判定账号不合格的证据才归这一类。
// CLI 拒绝了这次调用本身（参数或取值不被接受，请求没发出去）同样不归类：`blind`——探测手段失效，对任何出口都测不出结论，
// 与出口好坏无关；把它当成「出口没跑通」会让每个候选都「测不出」，巡检据此空转。
// 取值被拒有一个例外：出口卡死（握手一直超时）时 CLI 拿不到模型目录，同样以这句收场，那是这个出口没跑通，
// 日志里有出口的传输失败就是这种情形；参数不存在不受出口影响，始终是探测手段失效。
// 地区被拒有两处证据：生成请求的 400 在 CLI 输出里；aicode 的 403 `LOCATION_NOT_ELIGIBLE` 只写进 CLI 日志，
// 此时生成请求常常仍返回 200，所以每次运行都要读它的日志；生成请求的 429 与没登录、账号被拒的终态同样只在日志里。

import {
  classifySignInFailure,
  describeAccountIneligible,
  describeSignInFailure
} from './sparkleAgyProbeLoginCore'
import { AGY_LOCATION_REJECTION } from './sparkleAgyProviderCore'
import { hasAgyExitTransportFailure } from './sparkleAgyStallCore'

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
 * 账号被 Google 拒绝使用（需要先验证，或没有使用资格）：CLI 在发生成请求之前做资格检查，不通过就以终态收场。
 * 两处证据必须同在，缺一不可：
 * - 终态 `Print mode: eligibility check failed` 只说明资格检查没过。出口连不上资格端点
 *   （`Get "…/oauth2/v2/userinfo": EOF`，本机 30 份以该终态收场的日志里有 1 份是它）时同样以它收场，那是出口的问题；
 * - `Account ineligible: …` 是 Google 明确判定账号不合格时 CLI 才打的 WARN（另外 29 份都带着它）。
 * 只认 WARN 也不行：终态才说明这次运行止步于资格检查、生成请求没有发出去，与 `auth timed out` 同理。
 */
const ACCOUNT_INELIGIBLE_TERMINAL = /Print mode: eligibility check failed/
const ACCOUNT_INELIGIBLE_VERDICT = /Account ineligible:/

/**
 * CLI 自己拒绝了这次调用，请求没发出去。两句都是 CLI 的原文，实测于每种非法参数的真实运行：
 * 参数不存在（`flags provided but not defined`）在启动时就拒绝，与出口无关；
 * 取值不被接受（`invalid model selection`）要对照模型目录，目录没拿到时（出口卡死）同样会报，见 `classifyCliRun`。
 */
const FLAG_REJECTED = /flags? provided but not defined/
const MODEL_REJECTED = /invalid model selection/

/**
 * 一次 agy CLI 运行的原始结果：拿到响应（已归类成 HTTP 状态）、CLI 起不来、没登录（`reason` 写进日志）、
 * 账号被 Google 拒绝使用（`reason` 写进日志）、刷新登录令牌时出错（令牌没被否定，见 `classifySignInFailure` 的 `transient`）、
 * 调用本身被 CLI 拒绝（`blind`：探测手段失效，`evidence` 是 CLI 的原文片段），或超时被杀。
 */
export type NativeAgyResponse =
  | { kind: 'response'; status: number; body: string }
  | { kind: 'unreachable' }
  | { kind: 'unauthenticated'; reason: string }
  | { kind: 'account-ineligible'; reason: string }
  | { kind: 'refresh-failed' }
  | { kind: 'blind'; evidence: string }
  | { kind: 'timeout' }

export interface CliRun {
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
 * 5. 账号被 Google 拒绝使用 → `account-ineligible`：资格检查先于生成请求，请求没发出去；排在没登录之后，没登录就谈不上资格；
 *    资格检查因出口网络错误没过的不算（见 `ACCOUNT_INELIGIBLE_VERDICT`），落进最后一条；
 * 6. CLI 拒绝了调用本身 → `blind`：同样没发请求；排在登录与资格之后，那两种运行也可能顺带报别的错；
 *    取值被拒但日志里有出口的传输失败时不算：模型目录是经出口取的，出口卡死时取不到，那是出口的问题，落进最后一条；
 * 7. 输出里的登录 / 权限问题 → 403，其余 → 500。
 * `account` 是探测账号（没指定探测账号就是 undefined），只用来让原因说得清楚。
 */
export function classifyCliRun(run: CliRun, account: string | undefined): NativeAgyResponse {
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
  if (ACCOUNT_INELIGIBLE_VERDICT.test(run.log) && ACCOUNT_INELIGIBLE_TERMINAL.test(run.log)) {
    return { kind: 'account-ineligible', reason: describeAccountIneligible(account) }
  }
  const rejectedInvocation =
    evidenceIn(FLAG_REJECTED, run) ??
    (hasAgyExitTransportFailure(run.log) ? undefined : evidenceIn(MODEL_REJECTED, run))
  if (rejectedInvocation !== undefined) {
    return { kind: 'blind', evidence: rejectedInvocation }
  }
  return { kind: 'response', status: AUTH_PROBLEM.test(run.output) ? 403 : 500, body: run.output }
}
