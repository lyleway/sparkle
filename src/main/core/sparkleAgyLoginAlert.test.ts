// [INPUT] sparkleAgyGroupControl::probeSingleNode · sparkleAgyLoginAlert（经 sparkleAgyProbeRig 装配：假 agy CLI / 假 security / 假时钟，真实临时文件）
// [OUTPUT] agy 探测登录丢失提醒的行为断言：每段只提醒一次、邮箱不进通知、探测证明登录是通的就收回并重新计、没有通知通道时只写日志、通道出错或挂住都不拖住探测
// [POS] 经 probeSingleNode 驱动：探测账号的登录取不到（备份不存在 / 被拒等）时提醒一次；刷新令牌出错这类没否定登录的情形不提醒。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AgyLoginNotice } from './sparkleAgyLoginAlert'
import {
  assertLog,
  type CliOutcome,
  drive,
  groupControl,
  LOCATION,
  loginAlert,
  OK,
  oauthPrompt,
  PROBE_ACCOUNT,
  REFRESH_NETWORK_FAILED_LOG,
  settle,
  useAgyRig,
  useProbeAccount,
  world
} from './sparkleAgyProbeRig'

useAgyRig()

const NOTICE_ID = 'agy-probe-login'

const probe = () => drive(groupControl().probeSingleNode('台湾-1', 90_000))

/** 装上记录通知动作的通道。 */
function installChannel(): { shown: AgyLoginNotice[]; dismissed: string[] } {
  const channel = { shown: [] as AgyLoginNotice[], dismissed: [] as string[] }
  loginAlert().setAgyLoginNotifier({
    show: async (notice) => {
      channel.shown.push(notice)
    },
    dismiss: (id) => {
      channel.dismissed.push(id)
    }
  })
  return channel
}

/** 探测账号在 Agy 管家里没有登录：探测拿不到登录。 */
function loseLogin(): void {
  useProbeAccount()
  world.managerBackups = {}
}

describe('agy login alert: the probe login is unavailable', () => {
  it('notifies once, with the reason, however many rounds keep finding it unavailable', async () => {
    const channel = installChannel()
    loseLogin()

    await probe()
    await probe()

    assert.equal(channel.shown.length, 1)
    assert.equal(channel.shown[0].id, NOTICE_ID)
    assert.equal(channel.shown[0].title, 'agy 探测已暂停')
    assert.ok(channel.shown[0].body.includes('Agy 管家 has no saved login for'))
    assert.ok(channel.shown[0].body.includes('30 分钟'))
  })

  it('keeps the probe account email out of the notice', async () => {
    const channel = installChannel()
    loseLogin()

    await probe()

    assert.ok(!channel.shown[0].body.includes(PROBE_ACCOUNT))
    assert.ok(channel.shown[0].body.includes('Agy 管家 has no saved login for ***'))
    assertLog(`has no saved login for ${PROBE_ACCOUNT}`)
  })

  it('shortens a very long reason, masking addresses before it cuts', async () => {
    const channel = installChannel()

    loginAlert().reportProbeLoginLost(`${'x'.repeat(150)} cut@gmail.com ${'y'.repeat(300)}`)
    await settle()

    const { body } = channel.shown[0]
    assert.ok(body.includes('…'))
    assert.ok(!body.includes('cut@'))
    assert.ok(body.length < 300)
  })

  it('only writes the warning when no notification channel was installed', async () => {
    loseLogin()

    const outcome = await probe()

    assert.deepEqual(outcome, { verdict: 'unknown', rttMs: 0, fatal: true })
    assertLog('agy CLI is not signed in')
  })

  it('still notifies a loss it saw before the channel was installed, once there is one', async () => {
    loseLogin()
    await probe()
    const channel = installChannel()

    await probe()

    assert.equal(channel.shown.length, 1)
  })
})

describe('agy login alert: when the notice is taken back and announced again', () => {
  const conclusive = [
    { name: 'usable', outcome: OK },
    { name: 'rejected for its location', outcome: LOCATION }
  ]
  for (const { name, outcome } of conclusive) {
    it(`takes the notice back once a probe found a node ${name}, and announces the next loss`, async () => {
      const channel = installChannel()
      loseLogin()
      await probe()

      useProbeAccount()
      world.defaultOutcome = outcome
      await probe()
      await probe()
      assert.deepEqual(channel.dismissed, [NOTICE_ID])

      loseLogin()
      await probe()
      assert.equal(channel.shown.length, 2)
    })
  }

  /** CLI 以非零码退出，输出里既没有地区拒绝、限流，也没有登录问题：归为 HTTP 500，没有结论。 */
  const CLI_FAILED: CliOutcome = {
    kind: 'chunks',
    chunks: [{ stream: 'stderr', text: 'internal error' }],
    code: 1
  }
  const inconclusive = [
    { name: 'could not refresh the login', outcome: oauthPrompt(REFRESH_NETWORK_FAILED_LOG) },
    { name: 'ended in an error of its own', outcome: CLI_FAILED }
  ]
  for (const { name, outcome } of inconclusive) {
    it(`keeps one notice up for the whole stretch when the probe in between ${name}`, async () => {
      const channel = installChannel()
      loseLogin()
      await probe()

      useProbeAccount()
      world.defaultOutcome = outcome
      await probe()
      loseLogin()
      await probe()

      assert.equal(channel.shown.length, 1)
      assert.deepEqual(channel.dismissed, [])
    })
  }

  it('stays quiet while the login works', async () => {
    const channel = installChannel()
    useProbeAccount()

    await probe()

    assert.deepEqual(channel.shown, [])
    assert.deepEqual(channel.dismissed, [])
  })
})

describe('agy login alert: the login is not what failed', () => {
  it('stays quiet when the login merely could not be refreshed through the node', async () => {
    const channel = installChannel()
    world.defaultOutcome = oauthPrompt(REFRESH_NETWORK_FAILED_LOG)

    await probe()

    assert.deepEqual(channel.shown, [])
  })
})

describe('agy login alert: the notification channel misbehaves', () => {
  it('keeps probing and logs it when showing fails, without retrying that stretch', async () => {
    let attempts = 0
    loginAlert().setAgyLoginNotifier({
      show: async () => {
        attempts += 1
        throw new Error('notifications are off')
      },
      dismiss: () => undefined
    })
    loseLogin()

    const first = await probe()
    const second = await probe()
    await settle()

    assert.equal(first.fatal, true)
    assert.equal(second.fatal, true)
    assert.equal(attempts, 1)
    assertLog('login notice show failed, notifications are off')
  })

  it('does not wait for a notification that never lands', { timeout: 10_000 }, async () => {
    loginAlert().setAgyLoginNotifier({
      show: () =>
        new Promise<void>(() => {
          // 永不落地：探测不能被它拖住
        }),
      dismiss: () => undefined
    })
    loseLogin()

    const outcome = await probe()

    assert.equal(outcome.fatal, true)
  })

  it('still delivers the verdict and logs it when taking the notice back fails', async () => {
    loginAlert().setAgyLoginNotifier({
      show: async () => undefined,
      dismiss: () => {
        throw new Error('no such notification')
      }
    })
    loseLogin()
    await probe()

    useProbeAccount()
    const outcome = await probe()
    await settle()

    assert.equal(outcome.verdict, 'usable')
    assertLog('login notice dismiss failed, no such notification')
  })
})
