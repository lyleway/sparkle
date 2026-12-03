// [INPUT] macOS 自带的 /usr/bin/security（读 Agy 管家的钥匙串备份）· Sparkle 数据目录里的探测账号文件 ·
//         sparkleAgyProbeLoginCore::AGY_PROBE_ACCOUNT_FILENAME/AGY_TOKEN_SLOT_FILENAME/MANAGER_BACKUP_SERVICE/parseProbeAccounts/decodeStoredLogin/toSlotText/slotNeedsSync (POS: 探测登录的纯逻辑) ·
//         utils/atomicFile::writeFileAtomic (POS: 持久化状态的落盘原语) ·
//         utils/dirs::dataDir (POS: 应用目录与路径常量) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] resolveProbeAccounts · prepareAccountLogin · ProbeAccounts · AccountLogin
// [POS] 探测登录的准备，分两步：先解读探测账号文件（`resolveProbeAccounts`），再按账号把 Agy 管家钥匙串里该账号的备份同步进
// 探测目录自己的登录文件（令牌槽位，`prepareAccountLogin`），探测进程再被强制只读写这份文件，与用户在别处的登录互不干扰；
// 没指定账号就沿用 CLI 自己的登录，并清掉槽位里托管时留下的登录——没有强制文件存储的 CLI 会把它迁进系统钥匙串，冒充用户在别处的登录。
// 取不到登录（账号文件不能用 / 备份不存在 / 钥匙串读不了 / 备份读不懂 / 槽位写不了或清不掉）时给出原因，
// 由调用方换下一个账号或当成「没登录」整轮中止，不怪到节点头上。
// 备份与钥匙串只存在于 macOS，其它平台一律按没指定处理；任何情况下都不记录、不返回令牌内容。

import { execFile } from 'node:child_process'
import { readFile, unlink } from 'fs/promises'
import path from 'path'
import { writeFileAtomic } from '../utils/atomicFile'
import { dataDir } from '../utils/dirs'
import { appendAppLog } from '../utils/log'
import {
  AGY_PROBE_ACCOUNT_FILENAME,
  AGY_TOKEN_SLOT_FILENAME,
  MANAGER_BACKUP_SERVICE,
  decodeStoredLogin,
  parseProbeAccounts,
  slotNeedsSync,
  toSlotText
} from './sparkleAgyProbeLoginCore'

const SECURITY_BIN = '/usr/bin/security'
/** 钥匙串被锁时 `security` 会等人输入密码：探测不能卡死在这里。 */
const SECURITY_TIMEOUT_MS = 10_000
/** `security` 找不到条目的退出码（errSecItemNotFound）。 */
const SECURITY_ITEM_NOT_FOUND = 44
/** 登录里有刷新令牌：只有当前用户能读写。 */
const SLOT_FILE_MODE = 0o600

/**
 * 探测账号文件的解读：
 * - `default`：没指定探测账号，CLI 用它自己的登录；
 * - `managed`：文件列出了探测账号（首选在前），它们的登录都来自 Agy 管家的备份；
 * - `unavailable`：文件不能用（不是邮箱列表），或托管时遗留的登录文件清不掉。
 */
export type ProbeAccounts =
  | { kind: 'default' }
  | { kind: 'managed'; accounts: readonly string[] }
  | { kind: 'unavailable'; reason: string }

/**
 * 一个探测账号的登录：
 * - `ready`：探测目录里的登录文件已经是该账号的登录，CLI 必须强制只用这份文件；
 * - `unavailable`：取不到该账号的登录。
 */
export type AccountLogin = { kind: 'ready' } | { kind: 'unavailable'; reason: string }

type BackupRead = { kind: 'found'; text: string } | { kind: 'missing' } | { kind: 'failed' }

const unavailable = (reason: string): { kind: 'unavailable'; reason: string } => ({
  kind: 'unavailable',
  reason
})

/** 备份文本只经 stdout 回到这里，错误信息从不外传。 */
function readManagerBackup(account: string): Promise<BackupRead> {
  return new Promise((resolve) => {
    execFile(
      SECURITY_BIN,
      ['find-generic-password', '-s', MANAGER_BACKUP_SERVICE, '-a', account, '-w'],
      { encoding: 'utf8', timeout: SECURITY_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (!error) {
          resolve({ kind: 'found', text: stdout })
          return
        }
        resolve(error.code === SECURITY_ITEM_NOT_FOUND ? { kind: 'missing' } : { kind: 'failed' })
      }
    )
  })
}

/** 文件不存在是正常情形；其它读失败说明配置有问题，交给调用方处理，不悄悄当成没配置。 */
async function readTextIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

/** 文件本来就不在是正常情形（路径中间有一段不是目录时，文件当然也不在）；其它删除失败交给调用方处理。 */
async function removeIfExists(file: string): Promise<void> {
  try {
    await unlink(file)
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error
    }
  }
}

async function resolveAccounts(cliDir: string): Promise<ProbeAccounts> {
  const accountText = await readTextIfExists(path.join(dataDir(), AGY_PROBE_ACCOUNT_FILENAME))
  if (accountText === undefined) {
    // 退出托管：槽位里是托管时同步进来的登录，留着会被没有强制文件存储的 CLI 迁进系统钥匙串。
    try {
      await removeIfExists(path.join(cliDir, AGY_TOKEN_SLOT_FILENAME))
    } catch {
      return unavailable('cannot remove the stale probe login file')
    }
    return { kind: 'default' }
  }
  const accounts = parseProbeAccounts(accountText)
  return accounts === undefined
    ? unavailable(`${AGY_PROBE_ACCOUNT_FILENAME} must list one email address per line`)
    : { kind: 'managed', accounts }
}

async function syncAccountLogin(cliDir: string, account: string): Promise<AccountLogin> {
  const backup = await readManagerBackup(account)
  if (backup.kind === 'missing') {
    return unavailable(`Agy 管家 has no saved login for ${account}`)
  }
  if (backup.kind === 'failed') {
    return unavailable(`cannot read the Agy 管家 login of ${account} from the keychain`)
  }
  const login = decodeStoredLogin(backup.text)
  if (login === undefined) {
    return unavailable(`the Agy 管家 login of ${account} is unreadable`)
  }

  // 槽位读不出来（缺失、损坏、被占成目录）与内容不同一样处理：重写一份。
  const slot = path.join(cliDir, AGY_TOKEN_SLOT_FILENAME)
  const current = await readTextIfExists(slot).catch(() => undefined)
  if (slotNeedsSync(current, login)) {
    try {
      await writeFileAtomic(slot, toSlotText(login), SLOT_FILE_MODE)
    } catch {
      return unavailable('cannot write the probe login file')
    }
    await appendAppLog(
      `[SparkleAgyProbe]: probe login synced from Agy 管家, account=${account}\n`
    ).catch(() => undefined)
  }
  return { kind: 'ready' }
}

/** 每次探测前调用：同一个进程里探测本来就是串行的（通道互斥锁），所以不缓存，改了账号文件、在管家里重新登录后下一次探测立刻生效。 */
export async function resolveProbeAccounts(cliDir: string): Promise<ProbeAccounts> {
  if (process.platform !== 'darwin') {
    return { kind: 'default' }
  }
  try {
    return await resolveAccounts(cliDir)
  } catch {
    return unavailable('unexpected error while preparing the probe login')
  }
}

/** 让探测目录里的登录文件成为 `account` 的登录；只在 `resolveProbeAccounts` 给出 `managed` 之后调用，每个账号用到时才读它的备份。 */
export async function prepareAccountLogin(cliDir: string, account: string): Promise<AccountLogin> {
  try {
    return await syncAccountLogin(cliDir, account)
  } catch {
    return unavailable('unexpected error while preparing the probe login')
  }
}
