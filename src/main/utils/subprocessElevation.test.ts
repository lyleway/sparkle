import assert from 'node:assert/strict'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeTempDir } from '../../../scripts/testing/tempDirs'
import { createSubprocessElevator, type SubprocessElevator } from './subprocessElevation'

/**
 * 用真实子进程验证生命周期：PATH 最前面放一个假的 osascript / pkexec，
 * 它记录自己的 pid 与收到的参数，再按 FAKE_ELEVATION_MODE 退出、失败或挂起等待放行。
 */
const fakeElevatorScript = `#!/bin/sh
printf '%s\\n' "$$" >> "$FAKE_ELEVATION_DIR/pids"
printf '%s\\n' "$*" >> "$FAKE_ELEVATION_DIR/invocations"
case "$FAKE_ELEVATION_MODE" in
  fail) echo 'execution error: User canceled. (-128)' >&2; exit 1 ;;
  hang) while [ ! -e "$FAKE_ELEVATION_DIR/release" ]; do sleep 0.05; done; exit 0 ;;
  *) exit 0 ;;
esac
`

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`)
    await sleep(20)
  }
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('createSubprocessElevator', () => {
  const originalPath = process.env.PATH
  let binDir: string
  let stateDir: string
  let elevator: SubprocessElevator

  const lines = (file: string): string[] => {
    const target = path.join(stateDir, file)
    return existsSync(target) ? readFileSync(target, 'utf8').split('\n').filter(Boolean) : []
  }
  const pids = (): number[] => lines('pids').map(Number)
  const release = (): void => writeFileSync(path.join(stateDir, 'release'), '')

  before(() => {
    binDir = makeTempDir('elev-bin-')
    for (const name of ['osascript', 'pkexec']) {
      const file = path.join(binDir, name)
      writeFileSync(file, fakeElevatorScript)
      chmodSync(file, 0o755)
    }
    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`
  })

  after(() => {
    process.env.PATH = originalPath
  })

  beforeEach(() => {
    stateDir = makeTempDir('elev-state-')
    process.env.FAKE_ELEVATION_DIR = stateDir
    process.env.FAKE_ELEVATION_MODE = 'ok'
    elevator = createSubprocessElevator(60_000)
  })

  afterEach(async () => {
    release()
    await until(() => pids().every((pid) => !isAlive(pid)), 'fake elevators to exit')
  })

  it('shows the administrator prompt through osascript on macOS', async () => {
    await elevator.run('darwin', '/opt/sparkle service', ['--flag', `it's`])

    assert.deepEqual(lines('invocations'), [
      `-e do shell script "'/opt/sparkle service' '--flag' 'it'\\\\''s'" with administrator privileges`
    ])
  })

  it('runs the command through pkexec on Linux', async () => {
    await elevator.run('linux', '/usr/bin/sparkle-service', ['service', 'install'])

    assert.deepEqual(lines('invocations'), ['/usr/bin/sparkle-service service install'])
  })

  it('keeps the user-cancel marker readable in the failure message', async () => {
    process.env.FAKE_ELEVATION_MODE = 'fail'

    await assert.rejects(elevator.run('darwin', 'sh', []), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /^macOS 提权执行失败：/)
      assert.match(error.message, /User canceled\. \(-128\)/)
      return true
    })
  })

  it('shows one prompt for identical concurrent requests and shares the outcome', async () => {
    process.env.FAKE_ELEVATION_MODE = 'hang'

    const first = elevator.run('darwin', 'sh', ['-c', 'true'])
    const second = elevator.run('darwin', 'sh', ['-c', 'true'])
    await until(() => pids().length >= 1, 'the prompt to appear')
    await sleep(200)
    assert.equal(pids().length, 1)

    release()
    await Promise.all([first, second])
    assert.equal(pids().length, 1)
  })

  it('shows separate prompts for different commands', async () => {
    process.env.FAKE_ELEVATION_MODE = 'hang'

    const grant = elevator.run('darwin', 'sh', ['-c', 'grant'])
    const revoke = elevator.run('darwin', 'sh', ['-c', 'revoke'])
    await until(() => pids().length === 2, 'both prompts to appear')

    release()
    await Promise.all([grant, revoke])
  })

  it('closes the prompt when the only waiter gives up, rejecting with its own reason', async () => {
    process.env.FAKE_ELEVATION_MODE = 'hang'
    const waiter = new AbortController()

    const request = elevator.run('darwin', 'sh', ['-c', 'true'], waiter.signal)
    await until(() => pids().length === 1, 'the prompt to appear')
    waiter.abort(new Error('TUN_PERMISSION_TIMEOUT'))

    await assert.rejects(request, /^Error: TUN_PERMISSION_TIMEOUT$/)
    await until(() => !isAlive(pids()[0]), 'the prompt process to be terminated')
  })

  it('keeps the prompt for the remaining waiter when one of two gives up', async () => {
    process.env.FAKE_ELEVATION_MODE = 'hang'
    const impatient = new AbortController()

    const first = elevator.run('darwin', 'sh', ['-c', 'true'], impatient.signal)
    const second = elevator.run('darwin', 'sh', ['-c', 'true'])
    await until(() => pids().length === 1, 'the prompt to appear')
    impatient.abort(new Error('gave up'))
    await assert.rejects(first, /gave up/)
    await sleep(200)
    assert.equal(isAlive(pids()[0]), true)

    release()
    await second
  })

  it('opens a fresh prompt for a request made after the previous one was closed', async () => {
    process.env.FAKE_ELEVATION_MODE = 'hang'
    const waiter = new AbortController()
    const abandoned = elevator.run('darwin', 'sh', ['-c', 'true'], waiter.signal)
    await until(() => pids().length === 1, 'the first prompt to appear')
    waiter.abort(new Error('gave up'))
    await assert.rejects(abandoned, /gave up/)

    const retry = elevator.run('darwin', 'sh', ['-c', 'true'])
    await until(() => pids().length === 2, 'the second prompt to appear')

    release()
    await retry
    assert.notEqual(pids()[0], pids()[1])
  })

  // 兜底失效时请求永远不会结算：限定测试时长，让它失败而不是把整个套件挂住
  it(
    'gives up on an unanswered prompt after the backstop and closes it',
    { timeout: 15_000 },
    async () => {
      process.env.FAKE_ELEVATION_MODE = 'hang'
      const impatientElevator = createSubprocessElevator(1_000)

      await assert.rejects(
        impatientElevator.run('darwin', 'sh', ['-c', 'true']),
        /^Error: macOS 提权执行失败：等待授权超过 1 秒，已取消$/
      )

      await until(() => !isAlive(pids()[0]), 'the prompt process to be terminated')
    }
  )
})
