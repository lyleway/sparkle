// [INPUT] anytlsReuseGuardCore::applyAnytlsReuseGuard/summarizeAnytlsReuseGuard (POS: AnyTLS 会话复用防护) ·
//         autoSwitchPinRelease::releaseAutoSwitchPins (POS: 自动组固定释放接线) ·
//         mihomoApi::mihomoUpdateProxyProviders (POS: mihomo 控制器访问层) ·
//         providerConfigCore::buildBaseConfigWithProviders (POS: provider 文档与健康检查配置) ·
//         sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID (POS: agy provider 与分组配置) ·
//         sparkleFastProviderCore::FAST_NODE_PROVIDER_ID (POS: sparkle-fast provider 文件生成) ·
//         sparkleGeminiProviderCore::GEMINI_NODE_PROVIDER_ID (POS: gemini provider 与分组配置) ·
//         sparkleGrokProviderCore::GROK_NODE_PROVIDER_ID (POS: grok provider 与快照) ·
//         sparkleMailProviderCore::MAIL_NODE_PROVIDER_ID (POS: 邮件 provider 与分组配置) ·
//         utils/dirs::mihomoWorkDir/profilesDir (POS: 应用目录与路径常量) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志) ·
//         utils/yaml::stringifyYaml (POS: YAML 解析与序列化) ·
//         vlessVisionMuxGuardCore::applyVlessVisionMuxGuard/summarizeVlessVisionMuxGuard (POS: VLESS Vision 与 mux 互斥防护)
// [OUTPUT] extractProxies · generateProxyProvider · setupProfileProviders · reloadMihomoProfileProviders · generateBaseConfigWithProvider · deleteProvider
// [POS] 订阅节点到 provider 文件的转换层：节点经 VLESS Vision 与 AnyTLS 会话复用防护后写入订阅 provider 文件落盘，生成使用 provider 的基础配置，订阅刷新时让内核热重载 provider。
//       五个派生 provider（fast / mail / agy / grok / gemini）的节点都取自 `extractProxies`，防护在这里一次到位；
//       基础配置里 mail / agy / grok / gemini 四个 provider 按专用组开关注册（关闭即不声明，fast 始终声明）。

import { writeFile, rm } from 'fs/promises'
import { existsSync } from 'fs'
import path from 'path'
import { stringifyYaml } from '../utils/yaml'
import { mihomoWorkDir, profilesDir } from '../utils/dirs'
import { mihomoUpdateProxyProviders } from './mihomoApi'
import { applyAnytlsReuseGuard, summarizeAnytlsReuseGuard } from './anytlsReuseGuardCore'
import { applyVlessVisionMuxGuard, summarizeVlessVisionMuxGuard } from './vlessVisionMuxGuardCore'
import { buildBaseConfigWithProviders } from './providerConfigCore'
import { FAST_NODE_PROVIDER_ID } from './sparkleFastProviderCore'
import { MAIL_NODE_PROVIDER_ID } from './sparkleMailProviderCore'
import { AGY_NODE_PROVIDER_ID } from './sparkleAgyProviderCore'
import { GEMINI_NODE_PROVIDER_ID } from './sparkleGeminiProviderCore'
import { GROK_NODE_PROVIDER_ID } from './sparkleGrokProviderCore'
import { appendAppLog } from '../utils/log'

/**
 * proxy-provider 文件绝对路径（读写磁盘用）
 */
function getProviderFilePath(profileId: string): string {
  return path.join(profilesDir(), `${profileId}-proxies.yaml`)
}

/**
 * 写入 mihomo 配置的相对路径，避免 Application Support 空格导致 YAML 断行
 */
function getProviderConfigPath(profileId: string): string {
  return path.relative(mihomoWorkDir(), getProviderFilePath(profileId))
}

/**
 * 节点进入 provider 之前的协议级防护。每条防护都是幂等的纯函数、彼此独立；
 * 读路径（extractProxies）与写路径（generateProxyProvider）共用，新增防护只改这一处。
 */
function stabilizeProviderProxies(proxies: unknown[]): unknown[] {
  return applyAnytlsReuseGuard(applyVlessVisionMuxGuard(proxies))
}

/** 从订阅配置中提取 proxies 并施加协议级防护。 */
export function extractProxies(config: MihomoConfig): unknown[] {
  return stabilizeProviderProxies(config.proxies || [])
}

async function logVlessVisionMuxGuard(proxies: unknown[]): Promise<void> {
  const summary = summarizeVlessVisionMuxGuard(proxies)
  if (summary.visionNodeCount === 0) {
    return
  }
  const nodeList = summary.visionNodeNames.join(',')
  await appendAppLog(
    `[Provider]: vless_vision_mux_guard vision=${summary.visionNodeCount} stripped_multiplex=${summary.strippedMultiplexCount} ensured_smux_off=${summary.ensuredSmuxOffCount} nodes=[${nodeList}]\n`
  )
}

async function logAnytlsReuseGuard(proxies: unknown[]): Promise<void> {
  const summary = summarizeAnytlsReuseGuard(proxies)
  if (summary.nodeCount === 0) {
    return
  }
  const nodeList = summary.nodeNames.join(',')
  await appendAppLog(
    `[Provider]: anytls_reuse_guard anytls=${summary.nodeCount} reuse_disabled=${summary.reuseDisabledCount} nodes=[${nodeList}]\n`
  )
}

/**
 * 生成 proxy-provider 配置文件
 */
export async function generateProxyProvider(
  profileId: string,
  proxies: unknown[]
): Promise<string> {
  const providerConfig = {
    proxies: stabilizeProviderProxies(proxies)
  }

  const filePath = getProviderFilePath(profileId)
  await writeFile(filePath, stringifyYaml(providerConfig), 'utf-8')
  return filePath
}

/** 写入订阅主 provider 文件并记录协议级防护命中情况。 */
export async function setupProfileProviders(profileId: string, proxies: unknown[]): Promise<void> {
  await logAnytlsReuseGuard(proxies)
  await logVlessVisionMuxGuard(proxies)
  await generateProxyProvider(profileId, proxies)
}

/** 热刷新 proxy-provider 节点文件（订阅主与 sparkle-*），随后释放因节点变动成为孤儿的自动组固定。 */
export async function reloadMihomoProfileProviders(profileId: string): Promise<void> {
  await mihomoUpdateProxyProviders(profileId)
  try {
    await mihomoUpdateProxyProviders(FAST_NODE_PROVIDER_ID)
  } catch {
    // sparkle-fast 未启用时不阻断主订阅 provider 热重载
  }
  try {
    await mihomoUpdateProxyProviders(MAIL_NODE_PROVIDER_ID)
  } catch {
    // sparkle-mail 未启用时不阻断主订阅 provider 热重载
  }
  try {
    await mihomoUpdateProxyProviders(AGY_NODE_PROVIDER_ID)
  } catch {
    // sparkle-agy 未启用时不阻断主订阅 provider 热重载
  }
  try {
    await mihomoUpdateProxyProviders(GROK_NODE_PROVIDER_ID)
  } catch {
    // sparkle-grok 未启用时不阻断主订阅 provider 热重载
  }
  try {
    await mihomoUpdateProxyProviders(GEMINI_NODE_PROVIDER_ID)
  } catch {
    // gemini专用 未启用时不阻断主订阅 provider 热重载
  }
  const { releaseAutoSwitchPins } = await import('./autoSwitchPinRelease')
  await releaseAutoSwitchPins('orphans')
}

/**
 * 生成引用 proxy-provider 的基础配置
 * rules 保持原样不动，仅将 proxies 移至 proxy-provider
 */
export function generateBaseConfigWithProvider(
  originalConfig: MihomoConfig,
  profileId: string,
  switches: DedicatedGroupSwitches,
  healthCheck?: {
    enable: boolean
    url?: string
    interval?: number
  }
): MihomoConfig {
  return buildBaseConfigWithProviders(
    originalConfig,
    profileId,
    getProviderConfigPath,
    switches,
    healthCheck
  )
}

/**
 * 删除 provider 文件
 */
export async function deleteProvider(profileId: string): Promise<void> {
  const proxiesPath = getProviderFilePath(profileId)
  if (existsSync(proxiesPath)) {
    await rm(proxiesPath)
  }
}
