// [INPUT] sparkleAgyCli::requestNativeAgy · sparkleAgyGroupControl::probeSingleNode（经 sparkleAgyProbeRig 装配：假 agy CLI / 假 security / 假时钟，真实临时文件）
// [OUTPUT] 探测登录（Agy 管家备份同步 · 授权页拦截 · 没登录原因归类 · 巡检怎样对待它们）四块行为断言
// [POS] 直接驱动 requestNativeAgy：指定探测账号时槽位怎样同步、取不到登录时怎样不启动 CLI、
// CLI 拉起授权页时怎样立刻收场并按日志区分原因；没指定探测账号时把登录交给 CLI 自己、并清掉托管时留下的槽位。
// 再经 probeSingleNode 钉死巡检的态度：没登录整轮中止并写明原因、不怪节点；刷新令牌出错不中止、只记这个节点这次没跑通。

import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  agyCli,
  assertLog,
  assertNoLog,
  drive,
  groupControl,
  HANG,
  HOUR_MS,
  LOGIN_REJECTED_LOG,
  loginPayload,
  managerBackup,
  NO_LOGIN_PROMPT_LOG,
  NOW,
  oauthPrompt,
  PROBE_ACCOUNT,
  probeAccountFile,
  probeCliDir,
  probeSlotFile,
  probeTrapDir,
  REFRESH_INTERNAL_FAILURE_LOG,
  REFRESH_NETWORK_FAILED_LOG,
  snapshot,
  syncSnapshot,
  useAgyRig,
  useProbeAccount,
  world
} from './sparkleAgyProbeRig'

useAgyRig()
const PROXY = 'http://127.0.0.1:18888'
const FORCE_FILE_STORAGE_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'
const MARKER_ENV = 'SPARKLE_AGY_OAUTH_MARKER'

const request = () => drive(agyCli().requestNativeAgy(90_000, PROXY))

const readSlot = (): {
  auth_method: string
  writer_id?: string
  token: { refresh_token: string }
} => JSON.parse(readFileSync(probeSlotFile(), 'utf8'))

/** 槽位里已经有一份登录（CLI 在上一次运行里写下的）。 */
function seedSlot(text: string): void {
  mkdirSync(probeCliDir(), { recursive: true })
  writeFileSync(probeSlotFile(), text)
}

const logFileOf = (index: number): string => {
  const { args } = world.spawns[index]
  return args[args.indexOf('--log-file') + 1]
}

describe('probe login: no probe account', () => {
  it('leaves the login to the CLI: no keychain read, no forced file storage, and drops the slot a former probe account left', async () => {
    seedSlot(JSON.stringify(loginPayload(PROBE_ACCOUNT, 'rt-former')))

    const response = await request()

    assert.equal(response.kind, 'response')
    assert.deepEqual(world.securityCalls, [])
    assert.equal(FORCE_FILE_STORAGE_ENV in world.spawns[0].env, false)
    assert.throws(() => statSync(probeSlotFile()), { code: 'ENOENT' })
  })

  it('ignores a probe account file outside macOS, where there is no Agy 管家 keychain', async () => {
    useProbeAccount()
    Object.defineProperty(process, 'platform', { value: 'linux' })

    try {
      await request()
    } finally {
      Object.defineProperty(process, 'platform', { value: 'darwin' })
    }

    const { env } = world.spawns[0]
    assert.deepEqual(world.securityCalls, [])
    assert.equal(FORCE_FILE_STORAGE_ENV in env, false)
    assert.equal(MARKER_ENV in env, false)
    assert.equal(env.PATH, process.env.PATH)
  })
})

describe('probe login: probe account from the Agy 管家 backup', () => {
  it('reads exactly that backup from the keychain and seeds the probe slot from it', async () => {
    useProbeAccount('rt-backup', { writer_id: 'manager', auth_method: 'oauth' })

    const response = await request()

    assert.equal(response.kind, 'response')
    assert.deepEqual(world.securityCalls, [
      [
        '/usr/bin/security',
        'find-generic-password',
        '-s',
        'gemini-agy-backup',
        '-a',
        PROBE_ACCOUNT,
        '-w'
      ]
    ])
    const slot = readSlot()
    assert.equal(slot.token.refresh_token, 'rt-backup')
    assert.equal(slot.auth_method, 'consumer')
    assert.equal(slot.writer_id, 'manager')
  })

  it('makes the slot readable by its owner only', async () => {
    useProbeAccount()

    await request()

    // 权限位只在类 Unix 文件系统上有意义（rig 把 process.platform 固定成了 darwin，所以看路径分隔符）。
    if (path.sep === '/') {
      assert.equal(statSync(probeSlotFile()).mode & 0o777, 0o600)
    }
  })

  it('forces the CLI onto the file storage so the system keychain stays out of it', async () => {
    useProbeAccount()

    await request()

    assert.equal(world.spawns[0].env[FORCE_FILE_STORAGE_ENV], '1')
  })

  it('logs which account it synced, never a token', async () => {
    useProbeAccount('rt-very-secret')

    await request()

    assertLog(`probe login synced from Agy 管家, account=${PROBE_ACCOUNT}`)
    const everything = world.logs.join('')
    assert.equal(everything.includes('rt-very-secret'), false)
    assert.equal(everything.includes('access-of-rt-very-secret'), false)
  })

  it('keeps a slot of the same login, whatever access token the CLI refreshed it to', async () => {
    useProbeAccount('rt-backup')
    const refreshed = JSON.stringify(
      loginPayload(PROBE_ACCOUNT, 'rt-backup', {
        token: { access_token: 'refreshed-by-the-cli', refresh_token: 'rt-backup' }
      })
    )
    seedSlot(refreshed)

    await request()

    assert.equal(readFileSync(probeSlotFile(), 'utf8'), refreshed)
    assertNoLog('probe login synced')
  })

  it('replaces a slot whose login was changed in Agy 管家', async () => {
    useProbeAccount('rt-new')
    seedSlot(JSON.stringify(loginPayload(PROBE_ACCOUNT, 'rt-old')))

    await request()

    assert.equal(readSlot().token.refresh_token, 'rt-new')
  })

  it('rewrites a slot the CLI could not read', async () => {
    useProbeAccount('rt-backup')
    seedSlot('{"truncated":')

    await request()

    assert.equal(readSlot().token.refresh_token, 'rt-backup')
  })

  it('picks up a re-login done in Agy 管家 on the very next probe', async () => {
    useProbeAccount('rt-first')
    await request()

    useProbeAccount('rt-second')
    await request()

    assert.equal(readSlot().token.refresh_token, 'rt-second')
    assert.equal(world.spawns.length, 2)
  })

  const cannotLogIn: Array<{ name: string; arrange: () => void; reason: string }> = [
    {
      name: 'the backup is missing',
      arrange: () => {
        useProbeAccount()
        world.managerBackups = {}
      },
      reason: `Agy 管家 has no saved login for ${PROBE_ACCOUNT}`
    },
    {
      name: 'the keychain cannot be read',
      arrange: () => {
        useProbeAccount()
        world.securityFailureCode = 36
      },
      reason: `cannot read the Agy 管家 login of ${PROBE_ACCOUNT} from the keychain`
    },
    {
      name: 'the backup is not a login',
      arrange: () => {
        useProbeAccount()
        world.managerBackups[PROBE_ACCOUNT] = 'not a login'
      },
      reason: `the Agy 管家 login of ${PROBE_ACCOUNT} is unreadable`
    },
    {
      name: 'the backup has no refresh token',
      arrange: () => {
        useProbeAccount()
        world.managerBackups[PROBE_ACCOUNT] = managerBackup({
          auth_method: 'consumer',
          token: { access_token: 'only-an-access-token' }
        })
      },
      reason: `the Agy 管家 login of ${PROBE_ACCOUNT} is unreadable`
    },
    {
      name: 'the slot cannot be written',
      arrange: () => {
        useProbeAccount()
        mkdirSync(probeSlotFile(), { recursive: true })
      },
      reason: 'cannot write the probe login file'
    },
    {
      name: 'the slot of a former probe account cannot be removed',
      arrange: () => {
        mkdirSync(probeSlotFile(), { recursive: true })
      },
      reason: 'cannot remove the stale probe login file'
    },
    {
      name: 'the account file does not hold an email address',
      arrange: () => {
        writeFileSync(probeAccountFile(), 'somebody\n')
      },
      reason: 'agy-probe-account.txt does not hold an email address'
    }
  ]
  for (const { name, arrange, reason } of cannotLogIn) {
    it(`reports it as not signed in, without starting the CLI, when ${name}`, async () => {
      arrange()

      const response = await request()

      assert.deepEqual(response, { kind: 'unauthenticated', reason })
      assert.equal(world.spawns.length, 0)
    })
  }
})

describe('probe login: authorization page trap', () => {
  it('puts the trap in front of the user PATH and gives every run its own marker', async () => {
    await request()
    await request()

    const [first, second] = world.spawns.map(({ env }) => env)
    assert.equal(first.PATH, [probeTrapDir(), process.env.PATH].join(path.delimiter))
    assert.equal(first[MARKER_ENV], logFileOf(0).replace(/\.log$/, '.oauth'))
    assert.equal(second[MARKER_ENV], logFileOf(1).replace(/\.log$/, '.oauth'))
    assert.notEqual(first[MARKER_ENV], second[MARKER_ENV])
  })

  const reasons = [
    {
      name: 'there is no saved login',
      log: NO_LOGIN_PROMPT_LOG,
      expected: { kind: 'unauthenticated', reason: 'no saved login' }
    },
    {
      name: 'Google rejected the saved login',
      log: LOGIN_REJECTED_LOG,
      expected: { kind: 'unauthenticated', reason: 'Google rejected the saved login' }
    },
    {
      name: 'the node under test could not reach the token endpoint',
      log: REFRESH_NETWORK_FAILED_LOG,
      expected: { kind: 'refresh-failed' }
    },
    {
      name: 'the token endpoint hiccuped',
      log: REFRESH_INTERNAL_FAILURE_LOG,
      expected: { kind: 'refresh-failed' }
    }
  ]
  for (const { name, log, expected } of reasons) {
    it(`gives up the moment the CLI opens the page, and tells why: ${name}`, async () => {
      world.defaultOutcome = oauthPrompt(log)

      const response = await request()

      assert.deepEqual(response, expected)
      assert.deepEqual(world.killed, ['SIGKILL'])
    })
  }

  it('points to Agy 管家 when the probe account itself was rejected', async () => {
    useProbeAccount()
    world.defaultOutcome = oauthPrompt(LOGIN_REJECTED_LOG)

    const response = await request()

    assert.deepEqual(response, {
      kind: 'unauthenticated',
      reason: `probe account ${PROBE_ACCOUNT}: Google rejected the saved login, sign in to it again in Agy 管家`
    })
  })

  it('removes the marker once the run is over', async () => {
    world.defaultOutcome = oauthPrompt(NO_LOGIN_PROMPT_LOG)

    await request()

    const left = readdirSync(path.join(probeCliDir(), 'log')).filter((name) =>
      name.endsWith('.oauth')
    )
    assert.deepEqual(left, [])
  })

  it('still times out a run that never opens the page', async () => {
    world.defaultOutcome = HANG

    const response = await request()

    assert.deepEqual(response, { kind: 'timeout' })
    assert.deepEqual(world.killed, ['SIGKILL'])
  })

  it('sweeps the markers a crashed run left behind after a day, like the logs', async () => {
    const logDir = path.join(probeCliDir(), 'log')
    mkdirSync(logDir, { recursive: true })
    const add = (name: string, ageMs: number): void => {
      writeFileSync(path.join(logDir, name), '')
      const seconds = (NOW - ageMs) / 1000
      utimesSync(path.join(logDir, name), seconds, seconds)
    }
    add('probe-1-1.oauth', 25 * HOUR_MS)
    add('probe-2-2.oauth', HOUR_MS)

    await request()

    assert.deepEqual(
      readdirSync(logDir).filter((name) => name.endsWith('.oauth')),
      ['probe-2-2.oauth']
    )
  })
})

describe('probe login: how a node probe treats it', () => {
  const probe = () => drive(groupControl().probeSingleNode('台湾-1', 90_000))

  it('stops the whole round with the reason in the log, when the probe account was rejected', async () => {
    useProbeAccount()
    world.defaultOutcome = oauthPrompt(LOGIN_REJECTED_LOG)

    const outcome = await probe()

    assert.deepEqual(outcome, { verdict: 'unknown', rttMs: 0, fatal: true })
    assertLog(
      `agy CLI is not signed in (probe account ${PROBE_ACCOUNT}: Google rejected the saved login, sign in to it again in Agy 管家)`
    )
  })

  it('stops the whole round without blaming the node, when the probe login cannot be had', async () => {
    useProbeAccount()
    world.managerBackups = {}

    const outcome = await probe()
    syncSnapshot()

    assert.deepEqual(outcome, { verdict: 'unknown', rttMs: 0, fatal: true })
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
    assert.equal(snapshot()['台湾-1'].state, 'failed')
    assert.equal(snapshot()['台湾-1'].reason, '登录刷新失败')
    assertNoLog('not signed in')
  })
})
