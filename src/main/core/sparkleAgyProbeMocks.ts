// [INPUT] node:test 模块替身 · 假的 agy CLI 进程 · 假的 `security`（Agy 管家的钥匙串备份） ·
//         sparkleAgyOauthTrap::OAUTH_MARKER_ENV (POS: 探测进程的授权页拦截) ·
//         sparkleAgyProbeWorld::world/CliOutcome/Proxy (POS: sparkleAgyProbe 行为测试的共享状态与夹具数据) ·
//         sparkleAgyProbeDirs::dataDirPath/profilesDirPath/readProviderMembers (POS: sparkleAgy 行为测试的临时文件系统) ·
//         cursorProxyGroup::MAIL_PROBE_HIDDEN_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID (POS: agy provider 与分组配置) ·
//         syncFsPromisesRig::mockFsPromisesSync (POS: fs/promises 同步化夹具)
// [OUTPUT] installMocks
// [POS] sparkleAgy 行为测试的模块替身：配置、mihomo 控制器（含 provider 列表与叶子单点拨测）、生产证据与日志用 world 驱动的替身，agy CLI 用可编排结局的假子进程，
// 读 Agy 管家钥匙串备份的 `security` 用 world 里的备份表与失败码驱动。
// 隐藏探测通道与线上 `🎯 agy 专用` 组是两个不同的组：通道固定的节点记在 world.channelNode，线上选择记在 world.selection。
// 仅供测试使用。

import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { MAIL_PROBE_HIDDEN_GROUP_NAME } from './cursorProxyGroup'
import type * as OauthTrap from './sparkleAgyOauthTrap'
import { dataDirPath, profilesDirPath, readProviderMembers } from './sparkleAgyProbeDirs'
import { world, type CliOutcome, type Proxy } from './sparkleAgyProbeWorld'
import { AGY_NODE_PROVIDER_ID } from './sparkleAgyProviderCore'
import { mockFsPromisesSync } from './syncFsPromisesRig'

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()

  kill(signal: string): boolean {
    world.killed.push(signal)
    if (world.killFailure) {
      throw new Error('process already exited')
    }
    return true
  }
}

/** 假 CLI 像真的一样按 `--log-file` 把日志写到磁盘，在进程退出之前写完；没有这个参数就不写。 */
function writeCliLog(args: string[], log: string | undefined): void {
  const flagAt = args.indexOf('--log-file')
  if (log === undefined || flagAt < 0) {
    return
  }
  const file = args[flagAt + 1]
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, log, 'utf8')
}

/** 悬挂的假进程会一直活到探测超时把它杀掉：探测超时 = CLI 自己的 print 超时 + 5s。 */
function hangUntilKilled(args: string[]): void {
  const printTimeoutSec = Number.parseInt(args[args.indexOf('--print-timeout') + 1], 10)
  world.hangingTimeoutMs = (printTimeoutSec + 5) * 1000
}

function emitOutcome(
  child: FakeChild,
  outcome: CliOutcome,
  args: string[],
  env: NodeJS.ProcessEnv
): void {
  queueMicrotask(() => {
    writeCliLog(args, outcome.log)
    if (outcome.kind !== 'hang' && outcome.kind !== 'oauth') {
      world.perfNowMs += outcome.rttMs ?? 1
    }
    switch (outcome.kind) {
      case 'ok':
        child.stdout.emit('data', Buffer.from('OK\n'))
        child.emit('close', 0)
        break
      case 'location':
        child.stderr.emit(
          'data',
          Buffer.from('Error 400: User location is not supported for the API use.')
        )
        child.emit('close', 1)
        break
      case 'error':
        child.emit('error', new Error('spawn agy ENOENT'))
        break
      case 'chunks':
        for (const chunk of outcome.chunks) {
          ;(chunk.stream === 'stdout' ? child.stdout : child.stderr).emit(
            'data',
            Buffer.from(chunk.text)
          )
        }
        child.emit('close', outcome.code)
        break
      case 'hang':
        hangUntilKilled(args)
        break
      case 'oauth': {
        // 真实 CLI 在日志写完之后才 `open` 授权页；没有授权页拦截（没给标记路径）时 `open` 什么也不会留下。
        const markerEnv = (require('./sparkleAgyOauthTrap') as typeof OauthTrap).OAUTH_MARKER_ENV
        const marker = env[markerEnv]
        if (marker) {
          writeFileSync(marker, '')
        }
        hangUntilKilled(args)
        break
      }
      case 'throw':
        break
    }
    outcome.afterExit?.()
  })
}

function nextOutcome(selected: string): CliOutcome {
  return world.outcomes.shift() ?? world.outcomeByNode[selected] ?? world.defaultOutcome
}

/** 各 provider 此刻收录的节点：agy provider 收录组的成员（池），订阅 provider 收录整份订阅。 */
function providerMembers(provider: string): string[] {
  if (provider === AGY_NODE_PROVIDER_ID) {
    return world.members
  }
  return provider === world.profile.current
    ? world.profileProxies.map((proxy) => String(proxy.name))
    : []
}

/** 隐藏探测通道的成员是整份订阅：订阅里没有的节点、控制器不可用时 mihomo 都会让切换报错。 */
function switchProbeChannel(node: string): boolean {
  world.calls.push(`channel:${node}`)
  const inSubscription = world.profileProxies.some((proxy) => String(proxy.name) === node)
  if (world.channelFailure || world.channelRefused.has(node) || !inSubscription) {
    throw new Error('probe channel switch failed')
  }
  world.channelNode = node
  return true
}

let mocksInstalled = false

/** node:test 对同一个模块只允许替换一次，所以多处调用 useAgyRig 时只装一次。 */
export function installMocks(): void {
  if (mocksInstalled) {
    return
  }
  mocksInstalled = true
  mockFsPromisesSync()
  mock.module('node:child_process', {
    exports: {
      spawn: (bin: string, args: string[], options: { env: NodeJS.ProcessEnv }): FakeChild => {
        world.spawns.push({ bin, args, env: options.env })
        world.probedVia.push(world.channelNode ?? '')
        world.onSpawn?.(world.spawns.length)
        const outcome = nextOutcome(world.channelNode ?? '')
        if (outcome.kind === 'throw') {
          throw new Error('spawn failed')
        }
        const child = new FakeChild()
        emitOutcome(child, outcome, args, options.env)
        return child
      },
      // 假的 `security find-generic-password -a <邮箱> -w`：备份表里没有就是 44（条目不存在），整体失败按 world 给的退出码。
      execFile: (
        file: string,
        args: string[],
        _options: unknown,
        callback: (error: (Error & { code?: number }) | null, stdout: string) => void
      ): void => {
        world.securityCalls.push([file, ...args])
        const account = args[args.indexOf('-a') + 1]
        queueMicrotask(() => {
          const text = world.managerBackups[account]
          if (world.securityFailureCode !== undefined || text === undefined) {
            const code = world.securityFailureCode ?? 44
            callback(Object.assign(new Error(`security exited ${code}`), { code }), '')
            return
          }
          callback(null, `${text}\n`)
        })
      }
    }
  })
  mock.module('node:perf_hooks', { exports: { performance: { now: () => world.perfNowMs } } })
  mock.module('../utils/dirs', {
    exports: { dataDir: dataDirPath, profilesDir: profilesDirPath }
  })
  mock.module('../utils/log', {
    exports: {
      appendAppLog: async (line: string): Promise<void> => {
        if (world.logFailure) {
          throw new Error('log file is not writable')
        }
        world.logs.push(line)
        world.logTimes.push(Date.now())
      }
    }
  })
  mock.module('../config', {
    exports: {
      getAppConfig: async () => world.appConfig,
      getProfileConfig: async () => {
        world.profileReads += 1
        if (world.profileFailure) {
          throw world.profileFailure.reason
        }
        return world.profile
      },
      getProfile: async () => ({ proxies: world.profileProxies })
    }
  })
  mock.module('./sparkleAgyEvidence', {
    exports: {
      collectAgyProductionEvidence: async (nowMs: number) =>
        world.evidenceAt?.(nowMs) ?? structuredClone(world.evidence)
    }
  })
  mock.module('./provider', {
    exports: { extractProxies: (profile: { proxies: Proxy[] }): Proxy[] => profile.proxies }
  })
  mock.module('./mihomoApi', {
    exports: {
      mihomoGroupDetail: async (group: string): Promise<{ now?: string; all: string[] }> => {
        world.calls.push(`detail:${group}`)
        if (world.groupMissing) {
          throw new Error('Resource not found')
        }
        return { now: world.selection, all: [...world.members] }
      },
      mihomoChangeProxy: async (group: string, node: string): Promise<boolean> => {
        if (group === MAIL_PROBE_HIDDEN_GROUP_NAME) {
          return switchProbeChannel(node)
        }
        world.calls.push(`change:${node}`)
        if (world.changeFailure) {
          throw new Error('mihomo is down')
        }
        if (world.changeRefused.has(node) || !world.members.includes(node)) {
          return false
        }
        world.selection = node
        return true
      },
      mihomoCloseConnections: async (group: string): Promise<void> => {
        world.calls.push(`close:${group}`)
        if (world.closeFailure) {
          throw new Error('close failed')
        }
      },
      subscribeMihomoAlerts: (listener: (log: ControllerLog) => void): (() => void) => {
        world.alertListeners.push(listener)
        return () => {
          world.alertListeners = world.alertListeners.filter((item) => item !== listener)
        }
      },
      mihomoProxyProviders: async (): Promise<unknown> => {
        world.calls.push('providers')
        if (world.providersFailure) {
          throw new Error('mihomo is down')
        }
        const ids = [
          AGY_NODE_PROVIDER_ID,
          ...(world.profile.current ? [world.profile.current] : [])
        ]
        return {
          providers: Object.fromEntries(
            ids.map((id) => [id, { proxies: providerMembers(id).map((name) => ({ name })) }])
          )
        }
      },
      // 内核只在节点所属的 provider 里认这个节点；没有响应（超时）时接口返回错误。
      mihomoProviderLeafDelay: async (
        provider: string,
        node: string,
        url: string,
        timeoutMs: number
      ): Promise<{ delay: number }> => {
        const test = { provider, node, url, timeoutMs }
        world.leafTests.push(test)
        await world.onLeafTest?.(test, world.leafTests.length)
        if (!providerMembers(provider).includes(node)) {
          throw new Error('Resource not found')
        }
        if (world.unreachable.has(node)) {
          throw new Error('An error occurred in the delay test')
        }
        return { delay: 100 }
      },
      mihomoUpdateProxyProviders: async (id: string): Promise<void> => {
        world.calls.push(`update:${id}`)
        if (world.updateFailure) {
          throw world.updateFailure.reason
        }
        // mihomo 重读 provider 文件后，组成员随之改变；选中的节点没了就落到第一个成员。
        world.members = readProviderMembers() ?? []
        if (world.selection && !world.members.includes(world.selection)) {
          world.selection = world.members[0]
        }
        if (world.afterUpdateSelection !== undefined) {
          world.selection = world.afterUpdateSelection
        }
      }
    }
  })
}
