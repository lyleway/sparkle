// [INPUT] sparkleProviderFiles::writeSparkleProviderFiles (POS: 专用 provider 文件生成流水线) · 各探测缓存与落盘状态的读取（模块替身，真实临时目录）
// [OUTPUT] agy provider 文件对「存活守卫采纳的出口」的保留断言
// [POS] 订阅更新、配置重新生成这类不经巡检轮次的 provider 重建，也必须读到落盘状态里仍未验证的 pin：
// 否则一次重建就把守卫刚切到的出口挤出 provider。其余 provider 的文件形状见 sparkleProviderFiles.test.ts。

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import yaml from 'yaml'
import { ALL_GROUPS_OFF } from './dedicatedGroupsRig'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import type { writeSparkleProviderFiles } from './sparkleProviderFiles'

type Proxy = Record<string, unknown>

const profile = {} as MihomoConfig
const taiwan: Proxy = { name: '台湾 01', type: 'vless', server: 'tw.example.com', port: 443 }
const japan: Proxy = { name: '日本 01', type: 'vless', server: 'jp.example.com', port: 443 }
const ONLY_AGY: DedicatedGroupSwitches = { ...ALL_GROUPS_OFF, agy: true }
const AGY_FILE = 'sparkle-agy-proxies.yaml'
const FAST_FILE = 'sparkle-fast-proxies.yaml'
const PREVIOUS = 'previous'

/** 只有日本节点通过过真实 agy 请求；`retained` 是落盘状态里仍未验证的 pin，`unreadable` 模拟读不到它。 */
const state = { retained: [] as string[], unreadable: false }

describe('writeSparkleProviderFiles：agy provider 留住未验证的出口', () => {
  let write: typeof writeSparkleProviderFiles
  let profilesDir: string

  const fileOf = (filename: string): string => path.join(profilesDir, filename)
  const agyNames = (): string[] =>
    (yaml.parse(readFileSync(fileOf(AGY_FILE), 'utf8')) as { proxies: Proxy[] }).proxies.map(
      (proxy) => String(proxy.name)
    )

  before(async () => {
    profilesDir = mkdtempSync(path.join(tmpdir(), 'sparkle-provider-files-agy-'))
    mock.module('../utils/dirs', { exports: { profilesDir: (): string => profilesDir } })
    mock.module('./provider', {
      exports: { extractProxies: (): readonly Proxy[] => [japan, taiwan] }
    })
    mock.module('./sparkleFastLatencyOrder', {
      exports: { loadSparkleFastDelaySnapshot: async () => new Map<string, number>() }
    })
    mock.module('./sparkleGeminiProbe', {
      exports: { loadGeminiBlockedNodeNames: async () => new Set<string>() }
    })
    mock.module('./sparkleNodeQualityCache', {
      exports: { loadSunkNodeNames: async () => new Set<string>() }
    })
    mock.module('./sparkleAgyProbeCache', {
      exports: {
        loadSparkleAgyProbeCache: async () =>
          new Map([
            [computeProxyNodeFingerprint(japan), { usable: true, rttMs: 80, checkedAt: Date.now() }]
          ])
      }
    })
    mock.module('./sparkleAgyState', {
      exports: {
        loadAgyRetainedExits: async () => {
          if (state.unreadable) {
            throw new Error('state unreadable')
          }
          return state.retained
        }
      }
    })
    write = (await import('./sparkleProviderFiles')).writeSparkleProviderFiles
  })

  beforeEach(() => {
    state.retained = []
    state.unreadable = false
    rmSync(fileOf(AGY_FILE), { force: true })
    rmSync(fileOf(FAST_FILE), { force: true })
  })

  after(() => {
    rmSync(profilesDir, { recursive: true, force: true })
  })

  it('keeps the exit the agy guard adopted although no real request verified it yet', async () => {
    state.retained = ['台湾 01']

    await write(profile, ['台湾', '日本'], ONLY_AGY)

    assert.deepEqual(agyNames(), ['日本 01', '台湾 01'])
  })

  it('narrows the provider to the verified nodes once nothing is retained', async () => {
    await write(profile, ['台湾', '日本'], ONLY_AGY)

    assert.deepEqual(agyNames(), ['日本 01'])
  })

  it('keeps the previous agy file, and only that one, when the retained exits cannot be read', async () => {
    writeFileSync(fileOf(AGY_FILE), PREVIOUS, 'utf8')
    state.unreadable = true

    await assert.doesNotReject(write(profile, ['台湾', '日本'], ONLY_AGY))

    assert.equal(readFileSync(fileOf(AGY_FILE), 'utf8'), PREVIOUS)
    assert.ok(existsSync(fileOf(FAST_FILE)), 'the other providers are written regardless')
  })
})
