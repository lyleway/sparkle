// [INPUT] sparkleAgyProbeWorld::CliOutcome (POS: sparkleAgyProbe 行为测试的共享状态与夹具数据)
// [OUTPUT] ELIGIBILITY_FAILED_LOG · ACCOUNT_INELIGIBLE · ELIGIBILITY_NETWORK_FAILED_LOG · ELIGIBILITY_NETWORK_FAILED
// [POS] 探测账号被 Google 拒绝使用（要先验证）、以及资格检查因出口网络错误没过时的 CLI 日志与结局夹具：
// 日志是真实日志的形状，邮箱不出现、验证链接里的令牌换成了占位。仅供测试使用。

import type { CliOutcome } from './sparkleAgyProbeWorld'

/** 静默登录成功后资格检查不通过，CLI 以 `eligibility check failed` 收场：请求没发出去（真实日志的形状）。 */
export const ELIGIBILITY_FAILED_LOG = [
  'I1203 10:22:18.284568       1 printmode.go:412] Print mode: silent auth succeeded',
  'W1203 10:22:19.581711     175 server_oauth.go:133] Account ineligible: Your current account is not eligible for Antigravity. Verify your account to continue.',
  '',
  'Alternatively, try signing in with another personal Google account.',
  'I1203 10:22:19.582384     175 model_config_manager.go:375] Propagating selected model override to backend: label="Gemini 4 Neon (Low)"',
  'E1203 10:22:19.584953       1 printmode.go:298] Print mode: eligibility check failed: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.',
  '',
  'Alternatively, try signing in with another personal Google account.',
  '',
  'Please verify your account in your browser to continue:',
  'https://accounts.google.com/v3/signin/continue?plt=PLACEHOLDER&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser',
  'I1203 10:22:19.585035       1 manager.go:1013] CLI store manager shutting down'
].join('\n')

/** 账号要先验证：进程非零退出，判定依据只在日志的终态里（输出不给）。 */
export const ACCOUNT_INELIGIBLE: CliOutcome = {
  kind: 'chunks',
  chunks: [],
  code: 1,
  log: ELIGIBILITY_FAILED_LOG
}

/**
 * 资格检查连不上 userinfo 端点（真实日志的形状，实测于一个被地区拒绝的出口）：终态与账号被拒时的相同，
 * 但没有 `Account ineligible:` 的 WARN——那是出口的问题，不是账号的。
 */
export const ELIGIBILITY_NETWORK_FAILED_LOG = [
  'I1201 17:28:47.271439       1 printmode.go:412] Print mode: silent auth succeeded',
  'E1201 17:28:48.972440       1 printmode.go:298] Print mode: eligibility check failed: Eligibility check failed: Get "https://www.googleapis.com/oauth2/v2/userinfo": EOF'
].join('\n')

/** 资格检查在出口上网络出错：进程非零退出，判定依据同样只在日志里。 */
export const ELIGIBILITY_NETWORK_FAILED: CliOutcome = {
  kind: 'chunks',
  chunks: [],
  code: 1,
  log: ELIGIBILITY_NETWORK_FAILED_LOG
}
