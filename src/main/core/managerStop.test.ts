import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it, mock } from 'node:test'
import { world } from './managerBoundaryWorld'
import { beginScenario, endScenario, macOs26Release, runUntilSettled } from './serviceOutageWorld'

interface KillRecord {
  pid: number
  signal: string | number
  /** 虚拟时间：用来判断 SIGKILL 是否等满了宽限期。 */
  at: number
}

let killMock: { mock: { restore(): void } } | undefined

/** 替换 process.kill 并记录每次调用；onKill 里抛错表示「这个进程已经不在了」。 */
function mockProcessKill(onKill: (record: KillRecord) => void = () => undefined): KillRecord[] {
  const records: KillRecord[] = []
  killMock = mock.method(
    process,
    'kill',
    (pid: number, signal: string | number = 'SIGTERM'): true => {
      const record = { pid, signal, at: Date.now() }
      records.push(record)
      onKill(record)
      return true
    }
  )
  return records
}

const signalsOf = (records: KillRecord[]): Array<[number, string | number]> =>
  records.map(({ pid, signal }) => [pid, signal])

const pidFile = (): string => path.join(world.dataDir, 'core.pid')
const processGone = (): never => {
  throw new Error('ESRCH')
}

const beginElevated = (): ReturnType<typeof beginScenario> =>
  beginScenario({ osRelease: macOs26Release, appConfig: { corePermissionMode: 'elevated' } })

afterEach(async () => {
  killMock?.mock.restore()
  killMock = undefined
  await endScenario()
})

describe('stopCore', () => {
  it('依次恢复 DNS、停数据流、停直启内核、刷新控制器客户端', async () => {
    const { manager } = await beginElevated()

    await runUntilSettled(manager.stopCore())

    assert.deepEqual(world.calls, [
      'dns.recover',
      'mihomoStreams.stop',
      'direct.stop',
      'axios.refresh:true'
    ])
  })

  it('force：不恢复 DNS，其余照常', async () => {
    const { manager } = await beginElevated()

    await runUntilSettled(manager.stopCore(true))

    assert.deepEqual(world.calls, ['mihomoStreams.stop', 'direct.stop', 'axios.refresh:true'])
  })

  it('恢复 DNS 失败只记日志，停止照常完成', async () => {
    const { manager } = await beginElevated()
    world.recoverDnsError = new Error('networksetup failed')

    await runUntilSettled(manager.stopCore())

    assert.ok(
      world.logs.some((line) => line.includes('recover dns failed, Error: networksetup failed'))
    )
    assert.deepEqual(world.calls, [
      'dns.recover',
      'mihomoStreams.stop',
      'direct.stop',
      'axios.refresh:true'
    ])
  })

  it('刷新控制器客户端失败不影响停止', async () => {
    const { manager } = await beginElevated()
    world.axiosRefreshError = new Error('config unreadable')

    await runUntilSettled(manager.stopCore())

    assert.ok(world.calls.includes('axios.refresh:true'))
  })

  it('service 模式：经签名请求让服务停掉内核，并释放恢复通道', async () => {
    const { manager, fake } = await beginScenario({ osRelease: macOs26Release })

    await runUntilSettled(manager.stopCore())

    const stop = fake.requests.find(
      (request) => request.method === 'POST' && request.path === '/core/stop'
    )
    assert.ok(stop?.signatureValid, '服务收到签名有效的停止请求')
    assert.deepEqual(world.calls, [
      'dns.recover',
      'mihomoStreams.stop',
      'coreEventStream.stop',
      'direct.stop',
      'axios.refresh:true'
    ])
  })
})

describe('stopCore 与守护模式留下的 pid 文件', () => {
  it('进程还在：先 SIGINT，等满 1 秒仍在才 SIGKILL，最后删掉 pid 文件', async () => {
    const { manager } = await beginElevated()
    writeFileSync(pidFile(), '4242\n')
    const kills = mockProcessKill()

    await runUntilSettled(manager.stopCore(true))

    assert.deepEqual(signalsOf(kills), [
      [4242, 0],
      [4242, 'SIGINT'],
      [4242, 0],
      [4242, 'SIGKILL']
    ])
    assert.ok(kills[3].at - kills[1].at >= 1000, 'SIGKILL 在 SIGINT 之后至少过了 1 秒')
    assert.equal(existsSync(pidFile()), false)
  })

  it('SIGINT 后进程已退出：不再 SIGKILL', async () => {
    const { manager } = await beginElevated()
    writeFileSync(pidFile(), '4242')
    let exited = false
    const kills = mockProcessKill(({ signal }) => {
      if (signal === 'SIGINT') exited = true
      if (signal === 0 && exited) processGone()
    })

    await runUntilSettled(manager.stopCore(true))

    assert.deepEqual(signalsOf(kills), [
      [4242, 0],
      [4242, 'SIGINT'],
      [4242, 0]
    ])
    assert.equal(existsSync(pidFile()), false)
  })

  it('进程已经不在：不发信号，pid 文件照常删除', async () => {
    const { manager } = await beginElevated()
    writeFileSync(pidFile(), '4242')
    const kills = mockProcessKill(({ signal }) => {
      if (signal === 0) processGone()
    })

    await runUntilSettled(manager.stopCore(true))

    assert.deepEqual(signalsOf(kills), [[4242, 0]])
    assert.equal(existsSync(pidFile()), false)
  })

  it('pid 文件内容不是数字：不发任何信号，文件照常删除', async () => {
    const { manager } = await beginElevated()
    writeFileSync(pidFile(), 'not-a-pid')
    const kills = mockProcessKill()

    await runUntilSettled(manager.stopCore(true))

    assert.deepEqual(kills, [])
    assert.equal(existsSync(pidFile()), false)
  })

  it('内核自己先把 pid 文件删了：停止不受影响', async () => {
    const { manager } = await beginElevated()
    writeFileSync(pidFile(), '4242')
    mockProcessKill(({ signal }) => {
      if (signal === 'SIGINT') rmSync(pidFile())
    })

    await runUntilSettled(manager.stopCore(true))

    assert.equal(existsSync(pidFile()), false)
  })

  it('没有 pid 文件：不发任何信号', async () => {
    const { manager } = await beginElevated()
    const kills = mockProcessKill()

    await runUntilSettled(manager.stopCore(true))

    assert.deepEqual(kills, [])
  })
})
