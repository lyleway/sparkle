// [INPUT] node:fs 临时目录 · utils/yaml::parseYaml (POS: YAML 解析与序列化) ·
//         sparkleAgyProbeLoginCore::AGY_PROBE_ACCOUNT_FILENAME/AGY_TOKEN_SLOT_FILENAME (POS: 探测登录的纯逻辑) ·
//         sparkleAgyProbeMethod::AGY_PROBE_METHOD (POS: 探测手段的唯一定义) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_FILENAME (POS: agy provider 与分组配置) ·
//         sparkleAgyProbeWorld::NOW/Proxy/world/cacheKey/loginPayload/managerBackup (POS: sparkleAgyProbe 行为测试的共享状态与夹具数据)
// [OUTPUT] homeDir/dataDirPath/profilesDirPath/probeDir/probeCliDir/probeTrapDir/probeSlotFile/probeAccountFile · PROBE_ACCOUNT/BACKUP_ACCOUNT/useProbeAccount/useProbeAccounts · resetAgyDirs · writeCache/readCache/cacheFileExists · readState/writeState/persistedPin/blockStateWrites · readProviderMembers · markGeminiBlocked/corruptGeminiRegionCache
// [POS] sparkleAgy 行为测试的临时文件系统：整个测试进程共用一个临时根目录，用例之间各自重建 home / data / profiles；
// 探测缓存、Gemini 地区探测缓存、provider 文件与探测目录都是这里的真实文件。仅供测试使用。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseYaml } from '../utils/yaml'
import { AGY_PROBE_ACCOUNT_FILENAME, AGY_TOKEN_SLOT_FILENAME } from './sparkleAgyProbeLoginCore'
import { AGY_PROBE_METHOD } from './sparkleAgyProbeMethod'
import {
  cacheKey,
  loginPayload,
  managerBackup,
  NOW,
  world,
  type Proxy
} from './sparkleAgyProbeWorld'
import { AGY_NODE_PROVIDER_FILENAME } from './sparkleAgyProviderCore'

const CACHE_FILENAME = 'sparkle-agy-nodes.json'
const STATE_FILENAME = 'sparkle-agy-state.json'
const GEMINI_REGION_CACHE_FILENAME = 'sparkle-gemini-nodes.json'

/** 整个测试进程共用一个临时根目录，进程结束时清理；用例之间各自重建 home/data/profiles。 */
const root = mkdtempSync(path.join(tmpdir(), 'sparkle-agy-probe-'))
process.once('exit', () => rmSync(root, { recursive: true, force: true }))

const dirs = {
  home: path.join(root, 'home'),
  data: path.join(root, 'data'),
  profiles: path.join(root, 'profiles')
}

export const homeDir = (): string => dirs.home
export const dataDirPath = (): string => dirs.data
export const profilesDirPath = (): string => dirs.profiles
export const probeDir = (): string => path.join(dirs.data, 'agy-probe')
export const probeCliDir = (): string => path.join(probeDir(), 'antigravity-cli')
/** 授权页拦截脚本所在目录。 */
export const probeTrapDir = (): string => path.join(probeDir(), 'oauth-trap')
/** 探测目录里官方 CLI 的登录文件（令牌槽位）。 */
export const probeSlotFile = (): string => path.join(probeCliDir(), AGY_TOKEN_SLOT_FILENAME)
/** 指定探测账号的文件。 */
export const probeAccountFile = (): string => path.join(dirs.data, AGY_PROBE_ACCOUNT_FILENAME)
const cacheFile = (): string => path.join(dirs.data, CACHE_FILENAME)
const stateFile = (): string => path.join(dirs.data, STATE_FILENAME)
const providerFile = (): string => path.join(dirs.profiles, AGY_NODE_PROVIDER_FILENAME)
const geminiRegionCacheFile = (): string => path.join(dirs.data, GEMINI_REGION_CACHE_FILENAME)

/** 预置 Gemini 地区探测缓存：这些节点在 `ageMs` 之前被判了锁区（vXmutd=ZZ），按指纹记账，与真实审计一致。 */
export function markGeminiBlocked(ageMs: number, ...nodes: Proxy[]): void {
  const records = Object.fromEntries(
    nodes.map((node) => [
      cacheKey(node),
      { eligible: false, countryCode: 'ZZ', checkedAt: NOW - ageMs }
    ])
  )
  writeFileSync(geminiRegionCacheFile(), JSON.stringify(records), 'utf8')
}

/** Gemini 地区探测缓存写到一半就断了：文件里只剩半截 JSON。 */
export function corruptGeminiRegionCache(): void {
  writeFileSync(geminiRegionCacheFile(), '{"truncated":', 'utf8')
}

export function writeCache(records: Record<string, unknown>): void {
  writeFileSync(cacheFile(), JSON.stringify(records), 'utf8')
}

export function readCache(): Record<string, { usable: boolean; rttMs: number; checkedAt: number }> {
  return JSON.parse(readFileSync(cacheFile(), 'utf8'))
}

export function cacheFileExists(): boolean {
  try {
    readFileSync(cacheFile())
    return true
  } catch {
    return false
  }
}

/** 磁盘上的巡检状态文件内容；还没写过就是 undefined。 */
export function readState(): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(stateFile(), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 默认是当前探测手段写下的状态，且视为刚做过首选地区升级扫描：多数用例观察的是 pin 复测与修复，
 * 不该被手段变更的重置、也不该被升级扫描的额外探测打扰；要观察它们的用例自己预置 `probeMethod` / `lastUpgradeScanMs`。
 */
const DEFAULT_STATE = { probeMethod: AGY_PROBE_METHOD, lastUpgradeScanMs: NOW }

/** 预置磁盘上的巡检状态：模拟之前的进程留下的记忆。 */
export function writeState(state: Record<string, unknown>): void {
  writeFileSync(stateFile(), JSON.stringify({ ...DEFAULT_STATE, ...state }), 'utf8')
}

/** 磁盘上巡检状态里的 pin；`tentative` 表示守卫采纳了它，但还没经真实 agy 请求验证。 */
export function persistedPin(): { name: string; tentative?: true } | null {
  return (readState()?.pin ?? null) as { name: string; tentative?: true } | null
}

/** 让状态文件写不进去（原位置是个目录），模拟磁盘写失败；此时读出的状态是默认值，升级扫描随时到期。 */
export function blockStateWrites(): void {
  rmSync(stateFile(), { force: true })
  mkdirSync(stateFile(), { recursive: true })
}

export function readProviderMembers(): string[] | undefined {
  try {
    const { proxies = [] } = parseYaml<{ proxies?: Proxy[] }>(readFileSync(providerFile(), 'utf8'))
    return proxies.map((proxy) => String(proxy.name))
  } catch {
    return undefined
  }
}

export const PROBE_ACCOUNT = 'probe@gmail.com'
/** 探测账号文件里排在首选后面的备选账号。 */
export const BACKUP_ACCOUNT = 'backup@gmail.com'

/** 指定探测账号：写探测账号文件，并让 Agy 管家的钥匙串备份里有它的登录（刷新令牌为 `refreshToken`）。 */
export function useProbeAccount(
  refreshToken = 'rt-backup',
  extra: Record<string, unknown> = {}
): void {
  writeFileSync(probeAccountFile(), `${PROBE_ACCOUNT}\n`, 'utf8')
  world.managerBackups[PROBE_ACCOUNT] = managerBackup(
    loginPayload(PROBE_ACCOUNT, refreshToken, extra)
  )
}

/** 指定多个探测账号（首选在前）：每个账号在钥匙串备份里都有登录，刷新令牌是 `rt-<邮箱>`，探测目录里的登录文件据此看得出是谁的。 */
export function useProbeAccounts(...accounts: string[]): void {
  writeFileSync(probeAccountFile(), `${accounts.join('\n')}\n`, 'utf8')
  for (const account of accounts) {
    world.managerBackups[account] = managerBackup(loginPayload(account, `rt-${account}`))
  }
}

/** 每个用例从空目录开始（巡检状态只有「不做升级扫描」的默认值），并让真实 HOME 指向其中的 home。 */
export function resetAgyDirs(): void {
  for (const dir of Object.values(dirs)) {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
  }
  process.env.HOME = dirs.home
  writeState({})
}
