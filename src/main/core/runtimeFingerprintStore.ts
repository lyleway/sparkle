// [INPUT] utils/dirs::mihomoProfileWorkDir/mihomoWorkDir · config::getAppConfig/getProfileConfig
// [OUTPUT] readAppliedRuntimeFingerprint · writeAppliedRuntimeFingerprint: 运行内核已采用配置指纹的跨进程持久化
// [POS] 为服务模式常驻内核提供跨 GUI 重启的指纹基线，避免仅靠规则数对账漏掉 DNS 等配置变更。

import { mkdir, readFile, writeFile } from 'fs/promises'
import path from 'path'
import { getAppConfig, getProfileConfig } from '../config'
import { mihomoProfileWorkDir, mihomoWorkDir } from '../utils/dirs'

const FINGERPRINT_FILE_NAME = '.applied-runtime-fingerprint.json'

interface FingerprintRecord {
  fingerprint: string
  updatedAt: number
}

async function resolveFingerprintPath(): Promise<string> {
  const { diffWorkDir = false } = await getAppConfig()
  const { current } = await getProfileConfig()
  const dir = diffWorkDir && current ? mihomoProfileWorkDir(current) : mihomoWorkDir()
  return path.join(dir, FINGERPRINT_FILE_NAME)
}

/** 读取上次确认内核已采用的运行时配置指纹；文件不存在或损坏时返回 undefined。 */
export async function readAppliedRuntimeFingerprint(): Promise<string | undefined> {
  try {
    const filePath = await resolveFingerprintPath()
    const raw = await readFile(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<FingerprintRecord>
    return typeof parsed.fingerprint === 'string' && parsed.fingerprint.length > 0
      ? parsed.fingerprint
      : undefined
  } catch {
    return undefined
  }
}

/** 持久化已确认由运行内核采用的配置指纹；写入失败不抛出，避免阻塞主流程。 */
export async function writeAppliedRuntimeFingerprint(fingerprint: string): Promise<void> {
  try {
    const filePath = await resolveFingerprintPath()
    await mkdir(path.dirname(filePath), { recursive: true })
    const payload: FingerprintRecord = { fingerprint, updatedAt: Date.now() }
    await writeFile(filePath, JSON.stringify(payload), 'utf-8')
  } catch {
    // 持久化失败只影响下次跨进程首次免重载优化，下次启动会自动对账兜底
  }
}
