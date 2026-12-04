// [INPUT] agyHealthCore::PinChange/StallEpisode (POS: agy 出口卡死的事后验收) ·
//         src/main/core/sparkleAgyEvidenceFixtures::glogStamp (POS: agy 生产证据测试的日志夹具)
// [OUTPUT] SECOND_MS: 一秒的毫秒数 · ONSET: 真实卡死时间线的起点（2026-12-03 15:06:21）· change: 换节点记录的构造器 ·
//          episode: 卡死段的构造器 · requestStart: agy 在出口上发请求时写下的起始记录（成功与失败的请求都有这一行）
// [POS] 只被 agyHealth*.test.ts 引用。放在一处是为了让「真实日志里请求起始记录长什么样」只有一份，
//       计数规则（countExitRequests）与端到端用例用的永远是同一行文字。
import { createRequire } from 'node:module'
import type { PinChange, StallEpisode } from './agyHealthCore'

const requireSource = createRequire(import.meta.url)
const { glogStamp } = requireSource(
  '../src/main/core/sparkleAgyEvidenceFixtures'
) as typeof import('../src/main/core/sparkleAgyEvidenceFixtures')

export const SECOND_MS = 1000
/** 2026-12-03 15:06:21（本地时间）：真实卡死时间线的起点。 */
export const ONSET = new Date(2026, 11, 3, 15, 6, 21).getTime()

export const change = (
  atMs: number,
  patch: Partial<Extract<PinChange, { source: 'guard' }>> = {}
): PinChange => ({
  atMs,
  from: 'A',
  to: 'B',
  source: 'guard',
  cause: 'stalling real requests',
  basis: 'proven',
  ...patch
})

export const episode = (detectedMs: number, lastFailureMs: number): StallEpisode => ({
  pin: 'A',
  detectedMs,
  lastFailureMs
})

/** 真实日志里请求一发出就写的起始记录（成功与失败的请求都有这一行）。 */
export const requestStart = (ms: number, host = 'daily-cloudcode-pa.googleapis.com'): string =>
  `I${glogStamp(ms)}     263 http_helpers.go:816] URL: https://${host}/v1internal:loadCodeAssist Trace: 0x427b573b7fdb906a`
