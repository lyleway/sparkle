// [INPUT] sparkleAgyStallReplayWorld（真实卡死时间线与判定回放）· dedicatedLivenessCore 的拨测并发与超时 · sparkleAgyLivenessCore 的候选上限与验证预算 · sparkleAgyProbeCore::AGY_DUTY_TICK_MS
// [OUTPUT] 出口卡死后「判定 → 处置 → 换出口」的最坏时间小于 agy 重试预算的断言
// [POS] agy 对一个生成请求重试 9 次、共 234 秒后才报「网络问题」（实测：16:03:08 → 16:07:02，agy 1.5.23），守卫必须在这之前换好出口，用户才看不到那条报错。
// 最坏处置时刻 = 判定时刻 + 错过一拍的等待 + 候选分批拨测 + 现测验证（候选没被放行过时才花）+ 切换；两条路径各有各的预算断言，
// 预算里的每一项都取自代码里真正生效的常量，改任何一个而没有重新核对预算，这里就会红。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LIVENESS_CONCURRENCY, LIVENESS_PROBE_TIMEOUT_MS } from './dedicatedLivenessCore'
import { AGY_GUARD_VERIFY_BUDGET_MS, AGY_LIVENESS_CANDIDATE_LIMIT } from './sparkleAgyLivenessCore'
import { AGY_DUTY_TICK_MS } from './sparkleAgyProbeCore'
import {
  TLS_STALL_15_06,
  TLS_STALL_16_03,
  firstStalledSecond,
  type StallReplay
} from './sparkleAgyStallReplayWorld'

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS

const AGY_RETRY_BUDGET_MS = 234 * SECOND_MS
/** 候选分批拨测，最坏前面每一批都整批超时才轮到最后一批。 */
const WORST_PROBING_MS =
  Math.ceil(AGY_LIVENESS_CANDIDATE_LIMIT / LIVENESS_CONCURRENCY) * LIVENESS_PROBE_TIMEOUT_MS
/** 写 provider、切组选择、断旧连接都是对本机控制器的调用。 */
const SWITCHING_MARGIN_MS = 5 * SECOND_MS

/**
 * 从卡死开始算起，最坏的处置时刻：常驻进程每分钟一拍，最坏的相位是刚判定出来的那一刻恰好错过上一拍，要再等一整拍；
 * `verifyMs` 是采纳前用真实请求验证候选花的时间。
 */
const worstHandledAtMs = (replay: StallReplay, verifyMs: number): number =>
  (firstStalledSecond(replay) ?? Infinity) * SECOND_MS +
  AGY_DUTY_TICK_MS +
  WORST_PROBING_MS +
  verifyMs +
  SWITCHING_MARGIN_MS

describe('the budget a stall has before the user sees an error', () => {
  it('is detected, handled and switched within two minutes when a proven exit takes over, whatever the tick phase', () => {
    for (const replay of [TLS_STALL_16_03, TLS_STALL_15_06]) {
      const handledAtMs = worstHandledAtMs(replay, 0)

      assert.ok(handledAtMs < 2 * MINUTE_MS, `${replay.name}: ${handledAtMs} ms`)
    }
  })

  it('still beats the retry budget when the takeover first spends its whole verification budget on a real request', () => {
    for (const replay of [TLS_STALL_16_03, TLS_STALL_15_06]) {
      const handledAtMs = worstHandledAtMs(replay, AGY_GUARD_VERIFY_BUDGET_MS)

      assert.ok(handledAtMs < AGY_RETRY_BUDGET_MS, `${replay.name}: ${handledAtMs} ms`)
    }
  })
})
