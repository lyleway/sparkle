// [INPUT] sparkleAgyGroupControl::probeSingleNode（经 sparkleAgyProbeRig 装配：假 agy CLI / 假 security / 假时钟，真实临时文件）
// [OUTPUT] 巡检怎样对待探测登录：没登录整轮中止并写明原因、刷新令牌出错不中止的行为断言
// [POS] 经 probeSingleNode 钉死巡检对登录问题的态度：没登录整轮中止并写明原因、不怪节点；
// 刷新令牌出错不中止、只记这个节点这次没跑通，也不写成「没登录」。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assertLog,
  assertNoLog,
  drive,
  groupControl,
  LOGIN_REJECTED_LOG,
  oauthPrompt,
  PROBE_ACCOUNT,
  REFRESH_NETWORK_FAILED_LOG,
  snapshot,
  syncSnapshot,
  useAgyRig,
  useProbeAccount,
  world
} from './sparkleAgyProbeRig'

useAgyRig()

describe('probe login: how a node probe treats it', () => {
  const probe = () => drive(groupControl().probeSingleNode('台湾-1', 90_000))

  it('stops the whole round with the reason in the log, when the probe account was rejected', async () => {
    useProbeAccount()
    world.defaultOutcome = oauthPrompt(LOGIN_REJECTED_LOG)

    const outcome = await probe()

    assert.deepEqual(outcome, {
      verdict: 'unknown',
      rttMs: 0,
      fatal: true,
      cause: 'not-signed-in'
    })
    assertLog(
      `agy CLI is not signed in (probe account ${PROBE_ACCOUNT}: Google rejected the saved login, sign in to it again in Agy 管家)`
    )
  })

  it('stops the whole round without blaming the node, when the probe login cannot be had', async () => {
    useProbeAccount()
    world.managerBackups = {}

    const outcome = await probe()
    syncSnapshot()

    assert.deepEqual(outcome, {
      verdict: 'unknown',
      rttMs: 0,
      fatal: true,
      cause: 'not-signed-in'
    })
    assert.equal(world.spawns.length, 0)
    assert.equal(snapshot()['台湾-1'], undefined)
    assertLog(`agy CLI is not signed in (Agy 管家 has no saved login for ${PROBE_ACCOUNT})`)
  })

  it('does not stop the round when the login merely could not be refreshed through the node', async () => {
    world.defaultOutcome = oauthPrompt(REFRESH_NETWORK_FAILED_LOG)

    const outcome = await probe()
    syncSnapshot()

    assert.equal(outcome.verdict, 'unknown')
    assert.equal(outcome.fatal, false)
    assert.equal(outcome.cause, 'token-refresh')
    assert.equal(snapshot()['台湾-1'].state, 'failed')
    assert.equal(snapshot()['台湾-1'].reason, '登录刷新失败')
    assertNoLog('not signed in')
  })
})
