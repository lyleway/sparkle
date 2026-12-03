// [INPUT] sparkleAgyCli::requestNativeAgy · sparkleAgyGroupControl::probeSingleNode · sparkleAgyProbeAccountCooldown::PROBE_ACCOUNT_COOLDOWN_MS（经 sparkleAgyProbeRig 装配：假 agy CLI / 假 security / 假时钟，真实临时文件）
// [OUTPUT] 探测账号文件里多个账号的使用行为断言：首选用不了时在同一个节点上换备选账号、被拒账号的冷却与恢复、全部不可用时整轮中止且不怪到节点头上、换号时只给最后一次运行计时、与账号无关的结局不换号
// [POS] 钉死「首选账号要验证 / 登录被拒时自动用备选账号」：换号不改变探测结论属于哪个节点，也不怪到节点头上；
// 被拒账号冷却期间不再白跑，全都不可用时不锁死探测——用户处理好账号后下一次探测就恢复。提醒的行为见 sparkleAgyProbeAlert.test。

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, it, mock } from 'node:test'
import { PROBE_ACCOUNT_COOLDOWN_MS } from './sparkleAgyProbeAccountCooldown'
import {
  ACCOUNT_INELIGIBLE,
  agyCli,
  assertLog,
  BACKUP_ACCOUNT,
  drive,
  ELIGIBILITY_NETWORK_FAILED,
  groupControl,
  HANG,
  INVOCATION_REJECTED,
  LOGIN_REJECTED_LOG,
  loginPayload,
  managerBackup,
  oauthPrompt,
  OK,
  okAfter,
  PROBE_ACCOUNT,
  probeAccountFile,
  probeSlotFile,
  REFRESH_NETWORK_FAILED_LOG,
  snapshot,
  syncSnapshot,
  useAgyRig,
  useProbeAccount,
  useProbeAccounts,
  world,
  type CliOutcome
} from './sparkleAgyProbeRig'

useAgyRig()
const PROXY = 'http://127.0.0.1:18888'

const request = () => drive(agyCli().requestNativeAgy(90_000, PROXY))
const probe = () => drive(groupControl().probeSingleNode('台湾-1', 90_000))

/** 每次起 CLI 时探测目录登录文件里是谁的登录：看得出每次运行用的是哪个账号（刷新令牌是 `rt-<邮箱>`）。 */
function recordAccountsTried(): string[] {
  const tried: string[] = []
  world.onSpawn = () => {
    const slot = JSON.parse(readFileSync(probeSlotFile(), 'utf8')) as {
      token: { refresh_token: string }
    }
    tried.push(slot.token.refresh_token.replace(/^rt-/, ''))
  }
  return tried
}

/** 读过哪些账号的钥匙串备份，按先后。 */
const backupsRead = (): string[] => world.securityCalls.map((call) => call[call.indexOf('-a') + 1])

/** 只保留这些账号在 Agy 管家里的登录：其它账号的备份没了。 */
function keepBackupsOf(...accounts: string[]): void {
  world.managerBackups = Object.fromEntries(
    accounts.map((account) => [account, world.managerBackups[account]])
  )
}

describe('probe accounts: moving on to the next account', () => {
  it('runs the same probe again with the next account when the first one is refused', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.outcomes = [ACCOUNT_INELIGIBLE, OK]
    const tried = recordAccountsTried()

    const response = await request()

    assert.deepEqual(response, { kind: 'response', status: 200, body: 'OK\n\n' })
    assert.deepEqual(tried, [PROBE_ACCOUNT, BACKUP_ACCOUNT])
    assertLog(
      `probe account ${PROBE_ACCOUNT}: needs Google verification or is refused, check it in Agy 管家; trying the next probe account`
    )
  })

  it('moves on as well when Google rejected the saved login of an account', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.outcomes = [oauthPrompt(LOGIN_REJECTED_LOG), OK]
    const tried = recordAccountsTried()

    const response = await request()

    assert.equal(response.kind, 'response')
    assert.deepEqual(tried, [PROBE_ACCOUNT, BACKUP_ACCOUNT])
  })

  it('reads the backup of a later account only when the earlier ones could not be used', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)

    await request()

    assert.deepEqual(backupsRead(), [PROBE_ACCOUNT])
  })

  it('never touches an account the file does not list', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.managerBackups['spare@gmail.com'] = managerBackup(
      loginPayload('spare@gmail.com', 'rt-spare@gmail.com')
    )
    world.defaultOutcome = ACCOUNT_INELIGIBLE

    await request()

    assert.deepEqual(backupsRead(), [PROBE_ACCOUNT, BACKUP_ACCOUNT])
  })

  it('tries an account written twice only once', async () => {
    useProbeAccount()
    writeFileSync(probeAccountFile(), `${PROBE_ACCOUNT}\n${PROBE_ACCOUNT}\n`)
    world.defaultOutcome = ACCOUNT_INELIGIBLE

    await request()

    assert.equal(world.spawns.length, 1)
  })

  const notTheAccountsDoing: Array<{ name: string; outcome: CliOutcome; kind: string }> = [
    { name: 'the probe timed out', outcome: HANG, kind: 'timeout' },
    {
      name: 'the login could not be refreshed through the node',
      outcome: oauthPrompt(REFRESH_NETWORK_FAILED_LOG),
      kind: 'refresh-failed'
    },
    { name: 'the CLI rejected the way it was called', outcome: INVOCATION_REJECTED, kind: 'blind' },
    { name: 'the CLI could not start', outcome: { kind: 'error' }, kind: 'unreachable' },
    {
      name: 'the eligibility check could not reach Google through the node',
      outcome: ELIGIBILITY_NETWORK_FAILED,
      kind: 'response'
    },
    {
      name: 'the request failed on its own',
      outcome: { kind: 'chunks', chunks: [{ stream: 'stderr', text: 'boom' }], code: 1 },
      kind: 'response'
    }
  ]
  for (const { name, outcome, kind } of notTheAccountsDoing) {
    it(`neither moves on from the account nor sets it aside when ${name}`, async () => {
      useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
      world.defaultOutcome = outcome
      const tried = recordAccountsTried()

      const response = await request()
      await request()

      assert.equal(response.kind, kind)
      assert.deepEqual(tried, [PROBE_ACCOUNT, PROBE_ACCOUNT])
    })
  }
})

describe('probe accounts: setting a refused account aside', () => {
  it('goes straight to the account that works on the probes that follow', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.outcomes = [ACCOUNT_INELIGIBLE]
    const tried = recordAccountsTried()

    await request()
    await request()
    await request()

    assert.deepEqual(tried, [PROBE_ACCOUNT, BACKUP_ACCOUNT, BACKUP_ACCOUNT, BACKUP_ACCOUNT])
  })

  it('gives the refused account another chance exactly when its cooldown is over, and goes back to it once it works', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.outcomes = [ACCOUNT_INELIGIBLE]
    const tried = recordAccountsTried()

    await request()
    mock.timers.tick(PROBE_ACCOUNT_COOLDOWN_MS - 1)
    await request()
    mock.timers.tick(1)
    await request()
    await request()

    assert.deepEqual(tried, [
      PROBE_ACCOUNT,
      BACKUP_ACCOUNT,
      BACKUP_ACCOUNT,
      PROBE_ACCOUNT,
      PROBE_ACCOUNT
    ])
  })

  it('ignores the cooldown when every account is set aside, so fixing one takes effect on the next probe', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.outcomes = [ACCOUNT_INELIGIBLE, ACCOUNT_INELIGIBLE]
    const tried = recordAccountsTried()

    const first = await request()
    const second = await request()

    assert.equal(first.kind, 'account-ineligible')
    assert.equal(second.kind, 'response')
    assert.deepEqual(tried, [PROBE_ACCOUNT, BACKUP_ACCOUNT, PROBE_ACCOUNT])
  })

  it('forgets the refusal of an account once it works, so a later refusal is treated like a first one', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    // 第一次两个都被拒；第二次回到首选并成功；第三次首选又被拒，而备选还在冷却里。
    world.outcomes = [ACCOUNT_INELIGIBLE, ACCOUNT_INELIGIBLE, OK, ACCOUNT_INELIGIBLE]
    const tried = recordAccountsTried()

    await request()
    await request()
    const third = await request()

    assert.deepEqual(tried, [PROBE_ACCOUNT, BACKUP_ACCOUNT, PROBE_ACCOUNT, PROBE_ACCOUNT])
    assert.equal(third.kind, 'account-ineligible')
  })

  it('does not set aside an account whose login cannot be had, so fixing it takes effect at once', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    keepBackupsOf(BACKUP_ACCOUNT)
    const tried = recordAccountsTried()

    await request()
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    await request()

    assert.deepEqual(tried, [BACKUP_ACCOUNT, PROBE_ACCOUNT])
  })
})

describe('probe accounts: when none of them can be used', () => {
  // 一个账号被拒、另一个丢了登录：先要处理的是被拒的（要验证），不论它排在前面还是后面。
  const lostLoginPositions = [
    { position: 'first', surviving: BACKUP_ACCOUNT },
    { position: 'last', surviving: PROBE_ACCOUNT }
  ]
  for (const { position, surviving } of lostLoginPositions) {
    it(`reports the refused account, not the lost login of the other, when the lost one comes ${position}`, async () => {
      useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
      keepBackupsOf(surviving)
      world.defaultOutcome = ACCOUNT_INELIGIBLE

      const response = await request()

      assert.equal(response.kind, 'account-ineligible')
    })
  }

  it('reports a single refused account as such', async () => {
    useProbeAccount()
    world.defaultOutcome = ACCOUNT_INELIGIBLE

    const response = await request()

    assert.deepEqual(response, {
      kind: 'account-ineligible',
      reason: `probe account ${PROBE_ACCOUNT}: needs Google verification or is refused, check it in Agy 管家`
    })
  })

  it('knows a refused login of the CLI itself when there is no probe account', async () => {
    world.defaultOutcome = ACCOUNT_INELIGIBLE

    const response = await request()

    assert.deepEqual(response, {
      kind: 'account-ineligible',
      reason: 'the signed-in account needs Google verification or is refused'
    })
    assert.deepEqual(world.securityCalls, [])
  })
})

describe('probe accounts: what a node probe makes of them', () => {
  it('stops the round with a warning, blaming no node, when every account is refused', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.defaultOutcome = ACCOUNT_INELIGIBLE

    const outcome = await probe()
    syncSnapshot()

    assert.deepEqual(outcome, {
      verdict: 'unknown',
      rttMs: 0,
      fatal: true,
      cause: 'account-ineligible'
    })
    assert.equal(snapshot()['台湾-1'], undefined)
    assertLog(
      `agy probe account cannot be used (probe account ${PROBE_ACCOUNT}: needs Google verification or is refused, check it in Agy 管家); probing is paused until it can`
    )
  })

  it('holds an eligibility check that failed on the network against the node, not the account', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.defaultOutcome = ELIGIBILITY_NETWORK_FAILED

    const outcome = await probe()

    assert.deepEqual(outcome, { verdict: 'unknown', rttMs: 1, fatal: false, cause: 'http-500' })
  })

  it('settles the node with the account that works, timing only the run that settled it', async () => {
    useProbeAccounts(PROBE_ACCOUNT, BACKUP_ACCOUNT)
    world.outcomes = [{ ...ACCOUNT_INELIGIBLE, rttMs: 4_000 }, okAfter(250)]

    const outcome = await probe()

    assert.deepEqual(outcome, { verdict: 'usable', rttMs: 250, fatal: false })
  })
})
