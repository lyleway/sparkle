// [INPUT] config/controledMihomo::getControledMihomoConfig (POS: 内核控制配置读写) ·
//         config/mergeProfile::rebuildDependentMergeProfiles (POS: 合并订阅构建) ·
//         downloadErrorCore::toDownloadError (POS: 下载失败的错误文本，地址脱敏) ·
//         manager::restartCore (POS: 内核进程生命周期) ·
//         mergeProfileCore::findDependentMergeItems (POS: 合并订阅) ·
//         profileCacheRefreshCore::formatMissingSubscriptionUrlError/readProfileDiskUpdatedMs/reloadCurrentProfileFromDiskCache (POS: 订阅缓存重新生成) ·
//         profileConfigRecoveryCore::isBlankProfileConfigRaw/isEmptyPersistableProfileConfig/recoverProfileConfigFromDisk (POS: 订阅配置恢复) ·
//         profileContentCore::assertValidProfileContent (POS: 订阅内容写盘前校验) ·
//         profileSubscriptionDisplayCore::normalizeSubscriptionExpireTimestamp (POS: 订阅到期展示) ·
//         provider::deleteProvider (POS: 订阅节点 → provider 文件) ·
//         resolve/server::subStorePort (POS: 本地服务端口) ·
//         runtimeConfigSync::regenerateAndSyncProfile (POS: 运行时配置对齐接线) ·
//         utils/dirs::mihomoProfileWorkDir/profileConfigPath/profilePath (POS: 应用目录与路径常量) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志) ·
//         utils/merge::deepMerge (POS: 对象深合并) ·
//         utils/template::defaultProfile (POS: 默认模板) ·
//         utils/userAgent::getUserAgent (POS: 请求 User-Agent) ·
//         utils/yaml::parseYaml/stringifyYaml (POS: YAML 解析与序列化)
// [OUTPUT] getProfileConfig · setProfileConfig · createProfile · changeCurrentProfile · addProfileItem · updateProfileItem · removeProfileItem · getProfileStr · setProfileStr · applyProfileStr 等
// [POS] 订阅配置（profile.yaml）与订阅条目管理：配置读写与空 / 损坏恢复、订阅创建（远程下载含证书指纹校验；内容通不过校验就不写盘，旧文件原样保留）、增删改、当前订阅切换与订阅文件读写。

import { getControledMihomoConfig } from './controledMihomo'
import { mihomoProfileWorkDir, profileConfigPath, profilePath } from '../utils/dirs'
import { existsSync } from 'fs'
import { readFile, writeFile, rm } from 'fs/promises'
import { restartCore } from '../core/manager'
import axios, { AxiosResponse } from 'axios'
import https from 'https'
import http from 'http'
import tls from 'tls'
import crypto from 'crypto'
import { URL } from 'url'
import { parseYaml, stringifyYaml } from '../utils/yaml'
import { defaultProfile } from '../utils/template'
import { subStorePort } from '../resolve/server'
import { deepMerge } from '../utils/merge'
import { getUserAgent } from '../utils/userAgent'
import { deleteProvider } from '../core/provider'
import { findDependentMergeItems } from '../core/mergeProfileCore'
import { normalizeSubscriptionExpireTimestamp } from '../core/profileSubscriptionDisplayCore'
import {
  isBlankProfileConfigRaw,
  isEmptyPersistableProfileConfig,
  recoverProfileConfigFromDisk
} from '../core/profileConfigRecoveryCore'
import { assertValidProfileContent } from '../core/profileContentCore'
import { toDownloadError } from '../core/downloadErrorCore'
import {
  formatMissingSubscriptionUrlError,
  readProfileDiskUpdatedMs,
  reloadCurrentProfileFromDiskCache
} from '../core/profileCacheRefreshCore'
import { appendAppLog } from '../utils/log'

let profileConfig: ProfileConfig // profile.yaml

export function getCertFingerprint(cert: tls.PeerCertificate) {
  return crypto.createHash('sha256').update(cert.raw).digest('hex').toUpperCase()
}

export async function getProfileConfig(force = false): Promise<ProfileConfig> {
  if (force || !profileConfig) {
    const data = await readFile(profileConfigPath(), 'utf-8').catch(() => '')
    if (isBlankProfileConfigRaw(data)) {
      const recovered = await recoverProfileConfigFromDisk()
      if (recovered?.items?.length) {
        profileConfig = recovered
        await writeFile(profileConfigPath(), stringifyYaml(recovered), 'utf-8')
        await appendAppLog(
          `[ProfileConfig]: recovered profile.yaml from disk/backup items=${recovered.items.length} current=${recovered.current ?? 'unset'}\n`
        )
      } else {
        profileConfig = parseYaml(data) || { items: [] }
      }
    } else {
      profileConfig = parseYaml(data) || { items: [] }
    }
  }
  if (typeof profileConfig !== 'object') profileConfig = { items: [] }
  return profileConfig
}

export async function setProfileConfig(config: ProfileConfig): Promise<void> {
  const serialized = stringifyYaml(config)
  if (!serialized.trim()) {
    throw new Error('Refusing to write blank profile.yaml')
  }
  if (isEmptyPersistableProfileConfig(config)) {
    const recoverable = await recoverProfileConfigFromDisk()
    if (recoverable?.items?.length) {
      throw new Error(
        'Refusing to persist empty profile.yaml while subscription cache exists on disk'
      )
    }
  }
  profileConfig = config
  await writeFile(profileConfigPath(), serialized, 'utf-8')
}

export async function getProfileItem(id: string | undefined): Promise<ProfileItem | undefined> {
  const { items } = await getProfileConfig()
  if (!id || id === 'default') return { id: 'default', type: 'local', name: '空白订阅' }
  return items.find((item) => item.id === id)
}

export async function changeCurrentProfile(id: string): Promise<void> {
  const config = await getProfileConfig()
  const current = config.current
  config.current = id
  await setProfileConfig(config)
  try {
    await restartCore()
  } catch (e) {
    config.current = current
    throw e
  } finally {
    await setProfileConfig(config)
  }
}

export async function updateProfileItem(item: ProfileItem): Promise<void> {
  const config = await getProfileConfig()
  const index = config.items.findIndex((i) => i.id === item.id)
  if (index === -1) {
    throw new Error('Profile not found')
  }
  config.items[index] = item
  await setProfileConfig(config)
}

export async function addProfileItem(item: Partial<ProfileItem>): Promise<void> {
  const newItem = await createProfile(item)
  const config = await getProfileConfig()
  if (await getProfileItem(newItem.id)) {
    await updateProfileItem(newItem)
  } else {
    config.items.push(newItem)
  }
  await setProfileConfig(config)

  if (!config.current) {
    await changeCurrentProfile(newItem.id)
  }
}

export async function removeProfileItem(id: string): Promise<void> {
  const config = await getProfileConfig()
  // 来源被删后合并订阅无法再重建，只会悄悄停在旧节点上，因此直接拒绝删除。
  const referencedBy = findDependentMergeItems(config.items, id)
  if (referencedBy.length > 0) {
    throw new Error(
      `订阅正被合并订阅引用：${referencedBy.map((item) => item.name).join('、')}，请先删除合并订阅`
    )
  }
  config.items = config.items?.filter((item) => item.id !== id)
  let shouldRestart = false
  if (config.current === id) {
    shouldRestart = true
    if (config.items.length > 0) {
      config.current = config.items[0].id
    } else {
      config.current = undefined
    }
  }
  await setProfileConfig(config)
  if (existsSync(profilePath(id))) {
    await rm(profilePath(id))
  }
  await deleteProvider(id)
  if (shouldRestart) {
    await restartCore()
  }
  if (existsSync(mihomoProfileWorkDir(id))) {
    await rm(mihomoProfileWorkDir(id), { recursive: true })
  }
}

export async function getCurrentProfileItem(): Promise<ProfileItem> {
  const { current } = await getProfileConfig()
  return (await getProfileItem(current)) || { id: 'default', type: 'local', name: '空白订阅' }
}

export async function createProfile(item: Partial<ProfileItem>): Promise<ProfileItem> {
  const id = item.id || new Date().getTime().toString(16)
  const newItem = {
    id,
    name: item.name || (item.type === 'remote' ? 'Remote File' : 'Local File'),
    type: item.type,
    url: item.url,
    fingerprint: item.fingerprint,
    ua: item.ua,
    merge: item.merge,
    autoUpdate: item.autoUpdate ?? true,
    disableRemoteInterval: item.disableRemoteInterval ?? false,
    substore: item.substore || false,
    interval: item.interval || 0,
    updateTime: item.updateTime,
    override: item.override || [],
    useProxy: item.useProxy || false,
    updated: new Date().getTime()
  } as ProfileItem
  switch (newItem.type) {
    case 'remote': {
      const { 'mixed-port': mixedPort = 7890 } = await getControledMihomoConfig()
      if (!item.url) {
        if (existsSync(profilePath(id))) {
          const { current } = await getProfileConfig()
          if (current === id) {
            await reloadCurrentProfileFromDiskCache(id)
          }
          const diskUpdatedMs = await readProfileDiskUpdatedMs(id)
          if (diskUpdatedMs) {
            newItem.updated = diskUpdatedMs
          }
          break
        }
        throw new Error(formatMissingSubscriptionUrlError())
      }
      let res: AxiosResponse
      if (newItem.substore) {
        const urlObj = new URL(`http://127.0.0.1:${subStorePort}${item.url}`)
        urlObj.searchParams.set('target', 'ClashMeta')
        urlObj.searchParams.set('noCache', 'true')
        if (newItem.useProxy && mixedPort != 0) {
          urlObj.searchParams.set('proxy', `http://127.0.0.1:${mixedPort}`)
        } else {
          urlObj.searchParams.delete('proxy')
        }
        const subStoreUrl = urlObj.toString()
        try {
          res = await axios.get(subStoreUrl, {
            headers: {
              'User-Agent': await getUserAgent()
            },
            responseType: 'text'
          })
        } catch (error) {
          throw toDownloadError(error, subStoreUrl)
        }
      } else {
        try {
          const httpsAgent = new https.Agent({ rejectUnauthorized: !item.fingerprint })

          if (item.fingerprint) {
            const expected = item.fingerprint.replace(/:/g, '').toUpperCase()
            const verify = (s: tls.TLSSocket) => {
              if (getCertFingerprint(s.getPeerCertificate()) !== expected)
                s.destroy(new Error('证书指纹不匹配'))
            }

            if (newItem.useProxy && mixedPort != 0) {
              const urlObj = new URL(item.url)
              const hostname = urlObj.hostname
              const port = urlObj.port || '443'
              httpsAgent.createConnection = (_, cb) => {
                const req = http.request({
                  host: '127.0.0.1',
                  port: mixedPort,
                  method: 'CONNECT',
                  path: `${hostname}:${port}`
                })

                req.on('connect', (res, sock, head) => {
                  if (res.statusCode !== 200) {
                    cb?.(new Error(`代理连接失败，状态码：${res.statusCode}`), null!)
                    return
                  }
                  if (head.length > 0) sock.unshift(head)
                  const tls$ = tls.connect(
                    { socket: sock, servername: hostname, rejectUnauthorized: false },
                    () => verify(tls$)
                  )
                  cb?.(null, tls$)
                })

                req.on('error', (e) => cb?.(e, null!))
                req.end()
                return null!
              }
            } else {
              const conn = httpsAgent.createConnection.bind(httpsAgent)
              httpsAgent.createConnection = (o, c) => {
                const sock = conn(o, c)
                sock?.once('secureConnect', function (this: tls.TLSSocket) {
                  verify(this)
                })
                return sock
              }
            }
          }

          res = await axios.get(item.url, {
            httpsAgent,
            ...(newItem.useProxy &&
              mixedPort &&
              !item.fingerprint && {
                proxy: { protocol: 'http', host: '127.0.0.1', port: mixedPort }
              }),
            headers: { 'User-Agent': newItem.ua || (await getUserAgent()) },
            responseType: 'text'
          })
        } catch (error) {
          throw toDownloadError(error, item.url)
        }
      }

      const data = res.data
      const headers = res.headers
      const contentDispositionKey = Object.keys(headers).find((k) =>
        k.toLowerCase().endsWith('content-disposition')
      )
      if (contentDispositionKey && newItem.name === 'Remote File') {
        newItem.name = parseFilename(headers[contentDispositionKey])
      }
      const homeKey = Object.keys(headers).find((k) =>
        k.toLowerCase().endsWith('profile-web-page-url')
      )
      if (homeKey) {
        newItem.home = headers[homeKey]
      }
      const intervalKey = Object.keys(headers).find((k) =>
        k.toLowerCase().endsWith('profile-update-interval')
      )
      if (intervalKey && !newItem.disableRemoteInterval) {
        newItem.interval = parseInt(headers[intervalKey]) * 60
        if (newItem.interval) {
          newItem.locked = true
        }
      } else if (newItem.disableRemoteInterval) {
        newItem.locked = false
      }
      const userinfoKey = Object.keys(headers).find((k) =>
        k.toLowerCase().endsWith('subscription-userinfo')
      )
      if (userinfoKey) {
        newItem.extra = parseSubinfo(headers[userinfoKey])
      }
      // 校验必须在写盘之前：写进去的错误页会替换掉好的旧订阅，而且「更新成功」会让它整天不再重试。
      assertValidProfileContent(data, newItem.name)
      await setProfileStr(id, data)
      break
    }
    case 'local': {
      const data = item.merge
        ? await (await import('./mergeProfile')).buildMergeProfileYaml(item.merge)
        : item.file || ''
      await setProfileStr(id, data)
      break
    }
  }
  return newItem
}

export async function getProfileStr(id: string | undefined): Promise<string> {
  if (existsSync(profilePath(id || 'default'))) {
    return await readFile(profilePath(id || 'default'), 'utf-8')
  } else {
    return stringifyYaml(defaultProfile)
  }
}

export async function getProfileParseStr(id: string | undefined): Promise<string> {
  let data: string
  if (existsSync(profilePath(id || 'default'))) {
    data = await readFile(profilePath(id || 'default'), 'utf-8')
  } else {
    data = stringifyYaml(defaultProfile)
  }
  const profile = deepMerge(parseYaml<object>(data), {})
  return stringifyYaml(profile)
}

export async function setProfileStr(id: string, content: string): Promise<void> {
  await applyProfileStr(id, content)
  const { rebuildDependentMergeProfiles } = await import('./mergeProfile')
  await rebuildDependentMergeProfiles(id)
}

/** 写入订阅文件并在其为当前订阅时热重载；不触发合并订阅重建（合并订阅自身的写入走这里）。 */
export async function applyProfileStr(id: string, content: string): Promise<void> {
  const { current } = await getProfileConfig()
  await writeFile(profilePath(id), content, 'utf-8')

  if (current === id) {
    // 重新生成合并配置（订阅 + 全局覆写的 VPS 节点）并让内核采用：规则 / 分组变化整配置重载，否则只热刷新 provider。
    try {
      const { regenerateAndSyncProfile } = await import('../core/runtimeConfigSync')
      await regenerateAndSyncProfile(id)
    } catch {
      await restartCore()
    }
  }
}

export async function getProfile(id: string | undefined): Promise<MihomoConfig> {
  const profile = await getProfileStr(id)
  let result = parseYaml<MihomoConfig>(profile)
  if (typeof result !== 'object') result = {} as MihomoConfig
  return result
}

// attachment;filename=xxx.yaml; filename*=UTF-8''%xx%xx%xx
function parseFilename(str: string): string {
  if (str.match(/filename\*=.*''/)) {
    const filename = decodeURIComponent(str.split(/filename\*=.*''/)[1])
    return filename
  } else {
    const filename = str.split('filename=')[1]
    return filename
  }
}

// subscription-userinfo: upload=1234; download=2234; total=1024000; expire=2218532293
function parseSubinfo(str: string): SubscriptionUserInfo {
  const parts = str.split(';')
  const obj = {} as SubscriptionUserInfo
  parts.forEach((part) => {
    const [key, value] = part.trim().split('=')
    obj[key] = parseInt(value)
  })
  if (obj.expire) {
    const normalized = normalizeSubscriptionExpireTimestamp(obj.expire)
    if (normalized) {
      obj.expire = normalized
    }
  }
  return obj
}
