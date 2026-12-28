// [INPUT] antigravityRuleInjection::injectAntigravityTrafficRules (POS: agy 专用组前置规则) ·
//         buildDriftCore::logBuildDriftAtStartup (POS: 构建漂移日志) ·
//         cnDirectBaseline::ensureCnDirectBaseline (POS: 国内直连兜底规则) ·
//         config::getControledMihomoConfig/getProfileConfig/getProfile/getProfileStr… (POS: 应用 / 内核 / 订阅 / 覆写配置读写) ·
//         corporateDirectRules::ensureCorporateDirectRules/ensureCorporateDnsPolicy (POS: 公司内网直连规则与 DNS 策略) ·
//         cursorNodeEvidenceStore::setCursorEvidenceEndpointIndex (POS: 代理端点反查索引即时同步) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         cursorRuleInjection::injectCursorDomainRules (POS: Cursor 路由规则注入) ·
//         cursorStablePoolCore::injectCursorStablePool/resolveStablePoolMembers (POS: Cursor 稳定池的纯逻辑) ·
//         cursorStablePoolStore::loadCursorStablePoolState (POS: 稳定池状态的落盘) ·
//         customProxyGroups::ensureCustomProxyGroups (POS: Sparkle 自有分组注入) ·
//         dedicatedGroups::resolveDedicatedGroupSwitches (POS: 可开关专用组注册表与开关解析) ·
//         dedicatedTrafficRuleInjection::injectDedicatedTrafficRules/injectRegionTrafficRules (POS: 香港 / grok / Gemini / 地区组专用流量前置规则) ·
//         defaultAutoSwitchProxy::ensureSelectGroupsDefaultToAutoSwitch (POS: 自动选择与地区组默认配置) ·
//         dnsFallbackIntegrity::ensureBrowserDohBypassGuardRules/ensureDnsFallbackIntegrity/ensureTunStrictRoute (POS: DNS 引导、国内/海外正交隔离与浏览器 DoH 旁路防护) ·
//         dnsRoutingInvariants::ensureRuntimeDnsRoutingInvariants (POS: 运行时路由不变量守卫) ·
//         fakeIpRoutingIntegrity::ensureFakeIpRoutingIntegrity (POS: fake-ip 路由一致性) ·
//         mailTrafficRuleInjection::injectMailTrafficRules (POS: 海外邮件客户端前置规则) ·
//         overrideProfile::overrideProfile (POS: 覆写层) ·
//         profileGroupNormalize::collectSubscriptionGroupNames/dropUnknownGroupMembers/ensureMatchFallbackRule/removeNonSubscriptionProxyGroups… (POS: 订阅分组归一与规则目标修复) ·
//         provider::extractProxies/setupProfileProviders/generateBaseConfigWithProvider (POS: 订阅节点 → provider 文件) ·
//         proxyGroupOrder::orderProxyGroups (POS: 分组展示顺序与档位) ·
//         proxyTransportCore::collectUdpProxyNodeNames (POS: 订阅 UDP/QUIC 节点原名提取) ·
//         proxyTransportEndpointCore::buildProxyEndpointIndex (POS: 订阅代理端点零冲突索引) ·
//         proxyTransportHealthView::setUdpProxyNodeNames (POS: UDP 节点原名只读内存同步) ·
//         quicTrafficRuleInjection::injectQuicTrafficRules (POS: QUIC / STUN 阻断规则) ·
//         regionPriority::resolveEffectiveRegionPriority (POS: 地区优先级与地区匹配) ·
//         regionalAutoSelectGroupsCore::buildProxyCatalog (POS: 地区 url-test 组构建) ·
//         runtimeConfigSanitize::cleanProfile/dedupeProxyGroupProviderUse (POS: 配置清洗层) ·
//         sparkleProviderFiles::writeSparkleProviderFiles (POS: sparkle provider 文件层) ·
//         stripeDedicatedGroup::ensureStripeDedicatedGroup/refreshStripeDedicatedGroupMembers (POS: stripe 专用出口组) ·
//         utils/dirs::mihomoProfileWorkDir/mihomoWorkConfigPath/mihomoWorkDir (POS: 应用目录与路径常量) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志) ·
//         utils/merge::deepMerge (POS: 对象深合并) ·
//         utils/notification::showNotification (POS: 应用通知) ·
//         utils/yaml::parseYaml/stringifyYaml (POS: YAML 解析与序列化) ·
//         vlessVisionMuxGuardCore::applyVlessVisionMuxGuard/summarizeVlessVisionMuxGuard (POS: VLESS Vision 与 mux 互斥防护)
// [OUTPUT] generateProfile: 生成 work/config.yaml · loadRuntimeConfigFromDisk · hydrateRuntimeConfigFromDiskIfEmpty · getRuntimeConfig(Str) · getRawProfileStr · getCurrentProfileStr · getOverrideProfileStr
// [POS] runtime 配置生成流水线的编排与落盘：覆写 → 节点 provider 与基础配置 → Vision 防护 → Sparkle 分组与专用流量规则 → 规则目标修复 → 自动选路组 → stripe 专用成员刷新 → Cursor 稳定池 → 分组排序与成员清理 → provider 文件 → Cursor / 公司直连规则、DNS 与 fake-ip 完整性 → agy 与地区组流量规则 → 国内直连基线 → 兜底 `MATCH` → QUIC 阻断 → DNS/内网路由不变量守卫 → 序列化写盘；每一步职责在各自模块；四个可开关专用组的开关在一次生成开头只读一次，基础配置、分组注入与 provider 文件写入共用这一份，避免出现悬空引用。

import {
  getControledMihomoConfig,
  getProfileConfig,
  getProfile,
  getProfileStr,
  getAppConfig
} from '../config'
import { mihomoProfileWorkDir, mihomoWorkConfigPath, mihomoWorkDir } from '../utils/dirs'
import { parseYaml, stringifyYaml } from '../utils/yaml'
import { copyFile, mkdir, readdir, writeFile } from 'fs/promises'
import { deepMerge } from '../utils/merge'
import { logBuildDriftAtStartup } from './buildDriftCore'
import { existsSync } from 'fs'
import path from 'path'
import { extractProxies, setupProfileProviders, generateBaseConfigWithProvider } from './provider'
import {
  collectSubscriptionGroupNames,
  dropUnknownGroupMembers,
  ensureMatchFallbackRule,
  removeNonSubscriptionProxyGroups,
  rewriteMissingRuleProxyGroupTargets
} from './profileGroupNormalize'
import { ensureCustomProxyGroups } from './customProxyGroups'
import {
  ensureStripeDedicatedGroup,
  refreshStripeDedicatedGroupMembers
} from './stripeDedicatedGroup'
import { resolveDedicatedGroupSwitches } from './dedicatedGroups'
import { ensureCnDirectBaseline } from './cnDirectBaseline'
import {
  cleanProfile,
  dedupeProxyGroupProviderUse,
  stripEmptyControlledDnsPlaceholders
} from './runtimeConfigSanitize'
import { overrideProfile } from './overrideProfile'
import { writeSparkleProviderFiles } from './sparkleProviderFiles'
import { buildProxyCatalog } from './regionalAutoSelectGroupsCore'
import {
  injectDedicatedTrafficRules,
  injectRegionTrafficRules
} from './dedicatedTrafficRuleInjection'
import { injectMailTrafficRules } from './mailTrafficRuleInjection'
import { injectAntigravityTrafficRules } from './antigravityRuleInjection'
import { injectQuicTrafficRules } from './quicTrafficRuleInjection'
import { ensureSelectGroupsDefaultToAutoSwitch } from './defaultAutoSwitchProxy'
import { orderProxyGroups } from './proxyGroupOrder'
import { resolveEffectiveRegionPriority } from './regionPriority'
import { injectCursorDomainRules } from './cursorRuleInjection'
import { injectCursorStablePool, resolveStablePoolMembers } from './cursorStablePoolCore'
import { loadCursorStablePoolState } from './cursorStablePoolStore'
import { setCursorEvidenceEndpointIndex } from './cursorNodeEvidenceStore'
import { collectUdpProxyNodeNames } from './proxyTransportCore'
import { buildProxyEndpointIndex } from './proxyTransportEndpointCore'
import { setUdpProxyNodeNames } from './proxyTransportHealthView'
import { ensureCorporateDirectRules, ensureCorporateDnsPolicy } from './corporateDirectRules'
import { ensureDomesticDirectRules } from './domesticDirectRules'
import { ensureFakeIpRoutingIntegrity } from './fakeIpRoutingIntegrity'
import {
  ensureBrowserDohBypassGuardRules,
  ensureDnsFallbackIntegrity,
  ensureTunStrictRoute
} from './dnsFallbackIntegrity'
import { applyVlessVisionMuxGuard, summarizeVlessVisionMuxGuard } from './vlessVisionMuxGuardCore'
import { ensureRuntimeDnsRoutingInvariants } from './dnsRoutingInvariants'
import { showNotification } from '../utils/notification'
import { CURSOR_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { appendAppLog } from '../utils/log'
import { performance } from 'node:perf_hooks'
import { readFile } from 'fs/promises'

let cursorDedicatedGroupRenameNotified = false

let runtimeConfigStr: string,
  rawProfileStr: string,
  currentProfileStr: string,
  overrideProfileStr: string,
  runtimeConfig: MihomoConfig

let generateProfileChain: Promise<void> = Promise.resolve()
let generateProfileLastStep = 'idle'

const GENERATE_PROFILE_WALL_CLOCK_MS = 60_000

async function logGenerateProfileStep(step: string, startedAtMs: number): Promise<void> {
  generateProfileLastStep = step
  const elapsedMs = Math.round(performance.now() - startedAtMs)
  await appendAppLog(`[Factory]: generateProfile step=${step} elapsed_ms=${elapsedMs}\n`)
}

/** Read merged work/config.yaml when in-memory runtimeConfig is empty (post-install / hung regen). */
export async function loadRuntimeConfigFromDisk(): Promise<MihomoConfig | null> {
  try {
    const { diffWorkDir = false } = await getAppConfig()
    const { current } = await getProfileConfig()
    const configPath = mihomoWorkConfigPath(diffWorkDir ? current : 'work')
    const raw = await readFile(configPath, 'utf-8')
    const parsed = parseYaml<MihomoConfig>(raw)
    return typeof parsed === 'object' && parsed ? parsed : null
  } catch {
    return null
  }
}

/** Populate in-memory runtime from disk when regen failed or was skipped. */
export async function hydrateRuntimeConfigFromDiskIfEmpty(): Promise<boolean> {
  const groupCount = (runtimeConfig?.['proxy-groups'] as unknown[] | undefined)?.length ?? 0
  if (groupCount > 0) {
    return false
  }
  const disk = await loadRuntimeConfigFromDisk()
  if (!disk) {
    return false
  }
  runtimeConfig = disk
  runtimeConfigStr = stringifyYaml(disk)
  await appendAppLog(
    `[Factory]: hydrate_runtime_from_disk groups=${(disk['proxy-groups'] as unknown[] | undefined)?.length ?? 0}\n`
  )
  return true
}

export async function generateProfile(): Promise<void> {
  const run = async (): Promise<void> => {
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => {
        reject(
          new Error(
            `generateProfile wall-clock timeout after ${GENERATE_PROFILE_WALL_CLOCK_MS}ms last_step=${generateProfileLastStep}`
          )
        )
      }, GENERATE_PROFILE_WALL_CLOCK_MS)
    })
    try {
      await Promise.race([generateProfileImpl(), timedOut])
    } finally {
      // 不清掉的话，每次生成都会留下一个 60s 的挂起定时器，拖住事件循环
      clearTimeout(watchdog)
    }
  }
  const next = generateProfileChain.then(run, run)
  generateProfileChain = next.catch(async (error) => {
    const message = error instanceof Error ? error.message : String(error)
    await appendAppLog(
      `[Factory]: generateProfile failed err=${message} last_step=${generateProfileLastStep}\n`
    )
    await hydrateRuntimeConfigFromDiskIfEmpty()
  })
  await next
}

async function generateProfileImpl(): Promise<void> {
  const stepStartedAtMs = performance.now()
  await logGenerateProfileStep('begin', stepStartedAtMs)
  await logBuildDriftAtStartup()
  const { current } = await getProfileConfig()
  const {
    diffWorkDir = false,
    controlDns = true,
    controlSniff = true,
    dedicatedGroups
  } = await getAppConfig()
  // 一次生成内的开关快照：分组 / provider 配置 / provider 文件三处必须同口径，否则会出现悬空引用。
  const dedicatedSwitches = resolveDedicatedGroupSwitches(dedicatedGroups)
  const currentProfileConfig = await getProfile(current)
  rawProfileStr = await getProfileStr(current)
  currentProfileStr = stringifyYaml(currentProfileConfig)
  const currentProfile = await overrideProfile(current, currentProfileConfig)
  overrideProfileStr = stringifyYaml(currentProfile)
  await logGenerateProfileStep('override_profile', stepStartedAtMs)
  const controledMihomoConfig = await getControledMihomoConfig()

  const configToMerge = JSON.parse(JSON.stringify(controledMihomoConfig))
  if (!controlDns) {
    delete configToMerge.dns
    delete configToMerge.hosts
  } else {
    stripEmptyControlledDnsPlaceholders(configToMerge)
  }
  if (!controlSniff) {
    delete configToMerge.sniffer
  }

  const useProvider = current && current !== 'default'
  let profile: MihomoConfig

  if (useProvider) {
    const proxies = extractProxies(currentProfile)

    if (proxies.length > 0) {
      await setupProfileProviders(current, proxies)
      await logGenerateProfileStep('setup_profile_providers', stepStartedAtMs)
      const baseConfig = generateBaseConfigWithProvider(currentProfile, current, dedicatedSwitches)
      profile = deepMerge(JSON.parse(JSON.stringify(baseConfig)), configToMerge)
      await logGenerateProfileStep('merge_provider_base', stepStartedAtMs)
    } else {
      profile = deepMerge(JSON.parse(JSON.stringify(currentProfile)), configToMerge)
    }
  } else {
    profile = deepMerge(JSON.parse(JSON.stringify(currentProfile)), configToMerge)
  }

  if (Array.isArray(profile.proxies)) {
    // 必须先统计再归一化：归一化会剥掉 multiplex，之后再统计 stripped 恒为 0
    const muxSummary = summarizeVlessVisionMuxGuard(profile.proxies as unknown[])
    ;(profile as MihomoConfig).proxies = applyVlessVisionMuxGuard(
      profile.proxies as unknown[]
    ) as MihomoConfig['proxies']
    if (muxSummary.visionNodeCount > 0) {
      const nodeList = muxSummary.visionNodeNames.join(',')
      await appendAppLog(
        `[Factory]: vless_vision_mux_guard vision=${muxSummary.visionNodeCount} stripped_multiplex=${muxSummary.strippedMultiplexCount} ensured_smux_off=${muxSummary.ensuredSmuxOffCount} nodes=[${nodeList}]\n`
      )
    }
  }

  await cleanProfile(profile, controlDns, controlSniff)
  await logGenerateProfileStep('clean_profile', stepStartedAtMs)
  dedupeProxyGroupProviderUse(profile)
  const subscriptionGroupNames = collectSubscriptionGroupNames(currentProfile)
  const subscriptionNodes = extractProxies(currentProfile)
  if (subscriptionNodes.length > 0) {
    setCursorEvidenceEndpointIndex(buildProxyEndpointIndex(subscriptionNodes))
    setUdpProxyNodeNames(collectUdpProxyNodeNames(subscriptionNodes))
  }
  const leafProxyNames = (subscriptionNodes as { name?: string }[])
    .map((proxy) => proxy.name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0)
  const leafProxyCatalog = buildProxyCatalog(subscriptionNodes)
  const providerProfileId = current && current !== 'default' ? current : undefined
  const legacyCursorGroupMigrated = ensureCustomProxyGroups(
    profile,
    leafProxyNames,
    dedicatedSwitches,
    providerProfileId
  )
  ensureStripeDedicatedGroup(profile)
  injectDedicatedTrafficRules(profile)
  injectMailTrafficRules(profile)
  if (legacyCursorGroupMigrated && !cursorDedicatedGroupRenameNotified) {
    cursorDedicatedGroupRenameNotified = true
    const detail =
      `Cursor 代理组已统一为「${CURSOR_DEDICATED_GROUP_NAME}」，所有 Cursor 流量走专用组。` +
      '请在 Sparkle 代理页查看稳定池出口状态。'
    await appendAppLog(`[Factory]: ${detail}\n`)
    void showNotification({
      title: 'Cursor 代理组已更新',
      body: detail,
      variant: 'warning'
    })
  }
  rewriteMissingRuleProxyGroupTargets(profile)
  removeNonSubscriptionProxyGroups(profile, subscriptionGroupNames)
  const {
    proxySwitchPriority = [],
    cursorBidiOptimize = true,
    cursorProxyAppPathPrefixes
  } = await getAppConfig()
  ensureSelectGroupsDefaultToAutoSwitch(profile, providerProfileId, {
    leafProxyNames,
    leafProxyCatalog,
    regionPriority: resolveEffectiveRegionPriority(proxySwitchPriority)
  })
  refreshStripeDedicatedGroupMembers(profile)
  await logGenerateProfileStep('auto_switch_groups', stepStartedAtMs)
  // 池只在 Cursor 规则生效时有意义；成员来自池维护流程落盘的状态，状态属于别的订阅时为空
  const stablePoolNodeNames = cursorBidiOptimize
    ? injectCursorStablePool(
        profile,
        resolveStablePoolMembers(
          await loadCursorStablePoolState(),
          providerProfileId,
          subscriptionNodes
        )
      )
    : []
  orderProxyGroups(profile)
  const droppedGroupMembers = dropUnknownGroupMembers(profile, [
    ...leafProxyNames,
    ...stablePoolNodeNames
  ])
  if (droppedGroupMembers.length > 0) {
    const summary = droppedGroupMembers
      .map(({ group, dropped }) => `${group}->[${dropped.join(',')}]`)
      .join('; ')
    await appendAppLog(`[Factory]: dropped unknown group members: ${summary}\n`)
  }
  await writeSparkleProviderFiles(currentProfile, proxySwitchPriority, dedicatedSwitches)
  if (cursorBidiOptimize !== false) {
    injectCursorDomainRules(profile, cursorProxyAppPathPrefixes ?? [])
  }
  await logGenerateProfileStep('cursor_rules', stepStartedAtMs)
  ensureCorporateDirectRules(profile)
  ensureDomesticDirectRules(profile)
  await ensureCorporateDnsPolicy(profile)
  await logGenerateProfileStep('corporate_dns', stepStartedAtMs)
  ensureFakeIpRoutingIntegrity(profile)
  ensureDnsFallbackIntegrity(profile)
  ensureTunStrictRoute(profile)
  await logGenerateProfileStep('integrity_patches', stepStartedAtMs)
  // Antigravity/Code-Assist 与地区组流量规则注入放在所有组构建完成之后：
  // guard 检查的目标组（自动选择、Sparkle-<地区>）由 auto_switch_groups 及后续步骤确保存在，
  // 早于此处注入会被 guard 误拦（时序 bug 已实测）。
  injectAntigravityTrafficRules(profile)
  injectRegionTrafficRules(profile)
  await logGenerateProfileStep('antigravity_geo_rules', stepStartedAtMs)
  if (ensureCnDirectBaseline(profile)) {
    await appendAppLog('[Factory]: subscription has no CN rules, appended CN direct baseline\n')
  }
  await logGenerateProfileStep('cn_direct_baseline', stepStartedAtMs)
  const matchFallback = ensureMatchFallbackRule(profile)
  if (matchFallback) {
    await appendAppLog(`[Factory]: appended MATCH fallback -> ${matchFallback}\n`)
  }
  await logGenerateProfileStep('match_fallback', stepStartedAtMs)
  ensureBrowserDohBypassGuardRules(profile)
  injectQuicTrafficRules(profile)
  const routingInvariantReport = ensureRuntimeDnsRoutingInvariants(profile)
  if (routingInvariantReport.repaired.length > 0) {
    await appendAppLog(
      `[Factory]: routing invariants repaired: ${routingInvariantReport.repaired.join(', ')}\n`
    )
  }
  if (routingInvariantReport.violations.length > 0) {
    await appendAppLog(
      `[Factory]: routing invariants violated: ${routingInvariantReport.violations.join(', ')}\n`
    )
  }
  await logGenerateProfileStep('quic_traffic_rules', stepStartedAtMs)

  runtimeConfig = profile
  runtimeConfigStr = stringifyYaml(profile)
  await logGenerateProfileStep('stringify_runtime', stepStartedAtMs)
  if (diffWorkDir) {
    await prepareProfileWorkDir(current)
    await logGenerateProfileStep('prepare_work_dir', stepStartedAtMs)
  }
  await writeFile(
    diffWorkDir ? mihomoWorkConfigPath(current) : mihomoWorkConfigPath('work'),
    runtimeConfigStr
  )
  await logGenerateProfileStep(
    `done groups=${(profile['proxy-groups'] as unknown[] | undefined)?.length ?? 0}`,
    stepStartedAtMs
  )
}

async function prepareProfileWorkDir(current: string | undefined): Promise<void> {
  const targetDir = mihomoProfileWorkDir(current)
  const sourceDir = mihomoWorkDir()
  if (!existsSync(targetDir)) {
    await mkdir(targetDir, { recursive: true })
  }
  const copy = async (file: string): Promise<void> => {
    const targetPath = path.join(targetDir, file)
    const sourcePath = path.join(sourceDir, file)
    if (!existsSync(targetPath) && existsSync(sourcePath)) {
      await copyFile(sourcePath, targetPath)
    }
  }
  const files = await readdir(sourceDir, { withFileTypes: true })
  await Promise.all(
    files
      .filter((file) => file.isFile() && /(?:db|dat)$/i.test(file.name))
      .map((file) => copy(file.name))
  )
}

export async function getRuntimeConfigStr(): Promise<string> {
  return runtimeConfigStr
}

export async function getRawProfileStr(): Promise<string> {
  return rawProfileStr
}

export async function getCurrentProfileStr(): Promise<string> {
  return currentProfileStr
}

export async function getOverrideProfileStr(): Promise<string> {
  return overrideProfileStr
}

export async function getRuntimeConfig(): Promise<MihomoConfig> {
  return runtimeConfig
}
