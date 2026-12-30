#!/usr/bin/env tsx
// [INPUT] src/main/core/cursorClientLogDiscovery::discoverCursorClientLogs (POS: Cursor 客户端热日志枚举) ·
//         src/main/core/cursorH2CloseDiag::readCursorH2CloseDiag (POS: 可选 HTTP/2 关流诊断协议层佐证) ·
//         src/main/core/cursorNodeEvidenceCore::CoreCoverageSpan/emptyEvidenceLedger/isHealthyReplacementEvidence/isSolidEvidence/openEventWindow/pruneEvidenceLedger/rankByEvidence/recordCursorLogEvent/scoreNodeEvidence (POS: 稳定度台账纯逻辑) ·
//         src/main/core/cursorNodeEvidenceParse::parseCursorAppLogLine/parseCursorLogLine (POS: 日志行纯解析) ·
//         src/main/core/cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Cursor 专用组清单) ·
//         src/main/core/cursorStablePoolCollisionCore::planCursorPoolPinDedup (POS: 三组防撞与劣化席位无损疏散) ·
//         src/main/core/cursorStablePoolCore (POS: 稳定池候选建模与三组错位注入) ·
//         src/main/core/cursorStablePoolMaintainer::maintainCursorStablePool/INITIAL_POOL_MEMORY (POS: 稳定池维护编排) ·
//         src/main/core/cursorStablePoolPolicy::isCleanFallbackEvidence/partitionCandidatesByTier (POS: 稳定池唯一纯质量优先分层真源) ·
//         src/main/core/cursorStablePoolRetireCore::INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS/isFrequentDeadEvidence (POS: 在位劣化淘汰与常规冷却) ·
//         src/main/core/cursorStablePoolState::PoolState (POS: 稳定池状态) ·
//         src/main/core/proxyTransportEndpointCore::buildProxyEndpointIndex (POS: 代理端点反查索引) ·
//         src/main/core/proxyTransportOutageCore::createProxyTransportOutageTracker (POS: 全系统传输层宕机波段聚类) ·
//         src/main/core/subscriptionQuotaCore::filterHealthySubscriptionEntries/resolveSubscriptionOwners (POS: 订阅余量与到期过滤)
// [OUTPUT] 退出码 0 = 预演全量不变量通过；退出码 1 = 检测到不变量违规；退出码 2 = 本地无 Sparkle 日志或目录不可用
// [POS] 装包前纯只读生产日志预演门禁（零写盘、零网络探测，1:1 对齐真实运行时口径）：
//       读取当前 `profile.yaml` 活跃订阅构造 `buildProxyEndpointIndex` 端点反查索引并执行订阅配额过滤、同步扫入 `core-*.log`（附覆盖区间 `CoreCoverageSpan` 与 `createProxyTransportOutageTracker` 传输层宕机聚类）+ `app-*.log` + `Cursor*` 客户端日志与 `sparkle-fast-delays.json` 延迟样本，
//       在内存中端到端预演「v21 台账冷重建与 `pruneEvidenceLedger` 21 天裁剪 → 真实延迟+口碑排序 → 纯质量优先三档分层 → 冷建池 → 现网劣化池收敛 + 三组落点分布」，装包前 3 秒确认无二阶回归。

import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'yaml'
import type { CoreCoverageSpan, NodeEvidence } from '../src/main/core/cursorNodeEvidenceCore'
import type { CursorLogEvent } from '../src/main/core/cursorNodeEvidenceParse'
import type { GroupPinSnapshot } from '../src/main/core/cursorStablePoolCollisionCore'
import type { PoolCatalogEntry } from '../src/main/core/cursorStablePoolCore'
import type { PoolCatalog, PoolPorts } from '../src/main/core/cursorStablePoolMaintainer'
import type { PoolState } from '../src/main/core/cursorStablePoolState'

const req = createRequire(import.meta.url)
const { discoverCursorClientLogs } = req('../src/main/core/cursorClientLogDiscovery') as typeof import('../src/main/core/cursorClientLogDiscovery')
const { readCursorH2CloseDiag } = req('../src/main/core/cursorH2CloseDiag') as typeof import('../src/main/core/cursorH2CloseDiag')
const {
  emptyEvidenceLedger,
  isHealthyReplacementEvidence,
  isSolidEvidence,
  openEventWindow,
  pruneEvidenceLedger,
  rankByEvidence,
  recordCursorLogEvent,
  scoreNodeEvidence
} = req('../src/main/core/cursorNodeEvidenceCore') as typeof import('../src/main/core/cursorNodeEvidenceCore')
const { parseCursorAppLogLine, parseCursorLogLine } = req('../src/main/core/cursorNodeEvidenceParse') as typeof import('../src/main/core/cursorNodeEvidenceParse')
const { CURSOR_DEDICATED_GROUP_NAMES } = req('../src/main/core/cursorProxyGroup') as typeof import('../src/main/core/cursorProxyGroup')
const { planCursorPoolPinDedup } = req('../src/main/core/cursorStablePoolCollisionCore') as typeof import('../src/main/core/cursorStablePoolCollisionCore')
const {
  CURSOR_STABLE_POOL_SIZE,
  injectCursorStablePool,
  originalNodeNameOf,
  poolNodeNameOf,
  selectPoolCatalog
} = req('../src/main/core/cursorStablePoolCore') as typeof import('../src/main/core/cursorStablePoolCore')
const { INITIAL_POOL_MEMORY, maintainCursorStablePool } = req('../src/main/core/cursorStablePoolMaintainer') as typeof import('../src/main/core/cursorStablePoolMaintainer')
const { isCleanFallbackEvidence, partitionCandidatesByTier } = req('../src/main/core/cursorStablePoolPolicy') as typeof import('../src/main/core/cursorStablePoolPolicy')
const { INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS, isFrequentDeadEvidence } = req('../src/main/core/cursorStablePoolRetireCore') as typeof import('../src/main/core/cursorStablePoolRetireCore')
const { buildProxyEndpointIndex } = req('../src/main/core/proxyTransportEndpointCore') as typeof import('../src/main/core/proxyTransportEndpointCore')
const { createProxyTransportOutageTracker } = req('../src/main/core/proxyTransportOutageCore') as typeof import('../src/main/core/proxyTransportOutageCore')
const { filterHealthySubscriptionEntries, resolveSubscriptionOwners } = req('../src/main/core/subscriptionQuotaCore') as typeof import('../src/main/core/subscriptionQuotaCore')

const CLIENT_LOG_MAX_AGE_MS = 21 * 24 * 60 * 60_000
const KIND_ORDER: Readonly<Record<CursorLogEvent['kind'], number>> = {
  startup: 0,
  'local-network-down': 0,
  route: 1,
  failure: 2,
  'transport-dial-failure': 2,
  'head-timeout': 2,
  'client-disconnect': 3,
  'pool-pin': 4,
  'pool-eviction': 5,
  'pool-dead-eviction': 5,
  'pool-disconnect-diag': 5
}

interface ReplayProfileDoc {
  readonly current?: string
  readonly items?: readonly ProfileItem[]
}

function parseCliArgs(argv: readonly string[]): { appDir: string; nowMs: number } {
  let appDir = path.join(os.homedir(), 'Library/Application Support/sparkle')
  let nowMs = Date.now()
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--app-dir' && argv[i + 1]) {
      appDir = argv[++i]
    } else if (argv[i] === '--now-ms' && argv[i + 1]) {
      const parsed = Number(argv[++i])
      if (Number.isFinite(parsed) && parsed > 0) nowMs = parsed
    }
  }
  return { appDir, nowMs }
}

function extractRawProxies(filePath: string): Record<string, unknown>[] {
  if (!fs.existsSync(filePath)) return []
  try {
    const doc = parse(fs.readFileSync(filePath, 'utf8')) as { proxies?: unknown[] } | null
    if (!Array.isArray(doc?.proxies)) return []
    return doc.proxies.filter((p): p is Record<string, unknown> => {
      const name = (p as { name?: unknown } | null)?.name
      return typeof name === 'string' && name.length > 0 && !name.startsWith('稳定池·')
    })
  } catch {
    return []
  }
}

function extractCoreLineMs(line: string): number | undefined {
  if (!line.startsWith('time="')) return undefined
  const end = line.indexOf('"', 6)
  if (end <= 6) return undefined
  const atMs = Date.parse(line.slice(6, end))
  return Number.isFinite(atMs) ? atMs : undefined
}

async function replayLogs(
  appDir: string,
  logDir: string,
  nowMs: number,
  rawProxies: readonly Record<string, unknown>[]
): Promise<{
  readonly evidence: ReadonlyMap<string, NodeEvidence>
  readonly totalEvents: number
  readonly diagEvents: number
  readonly headTimeoutEvents: number
  readonly transportEvents: number
  readonly clientFiles: number
  readonly clientDisconnects: number
}> {
  const endpointIndex = rawProxies.length > 0 ? buildProxyEndpointIndex(rawProxies) : undefined
  const events: CursorLogEvent[] = []
  const coreSpans: CoreCoverageSpan[] = []
  for (const name of fs.readdirSync(logDir).sort()) {
    const full = path.join(logDir, name)
    if (name.startsWith('core-') && name.endsWith('.log')) {
      let minMs = Number.POSITIVE_INFINITY
      let maxMs = Number.NEGATIVE_INFINITY
      for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
        const lineMs = extractCoreLineMs(line)
        if (lineMs !== undefined) {
          if (lineMs < minMs) minMs = lineMs
          if (lineMs > maxMs) maxMs = lineMs
        }
        const ev = parseCursorLogLine(line, endpointIndex)
        if (ev) events.push(ev)
      }
      if (Number.isFinite(minMs) && Number.isFinite(maxMs)) coreSpans.push([minMs, maxMs])
    } else if (name.startsWith('app-') && name.endsWith('.log')) {
      for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
        const ev = parseCursorAppLogLine(line)
        if (ev) events.push(ev)
      }
    }
  }
  const h2Diag = await readCursorH2CloseDiag().catch(() => undefined)
  const discovered = await discoverCursorClientLogs(
    path.dirname(appDir),
    nowMs,
    CLIENT_LOG_MAX_AGE_MS,
    new Map(),
    () => h2Diag,
    new Map(),
    undefined,
    os.homedir()
  ).catch(() => [])
  let clientDisconnects = 0
  for (const file of discovered) {
    try {
      for (const line of fs.readFileSync(file.filePath, 'utf8').split('\n')) {
        const ev = file.parse(line)
        if (ev) {
          events.push(ev)
          clientDisconnects += 1
        }
      }
    } catch {
      // 忽略并发轮转的客户端日志文件
    }
  }
  events.sort((a, b) => a.atMs - b.atMs || KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  const ledger = emptyEvidenceLedger()
  const win = openEventWindow(ledger, nowMs, coreSpans)
  const outageTracker = createProxyTransportOutageTracker()
  for (const ev of events) recordCursorLogEvent(ledger, ev, win, outageTracker)
  pruneEvidenceLedger(ledger, nowMs)
  return {
    evidence: scoreNodeEvidence(ledger, nowMs),
    totalEvents: events.length,
    diagEvents: events.filter((e) => e.kind === 'pool-disconnect-diag').length,
    headTimeoutEvents: events.filter((e) => e.kind === 'head-timeout').length,
    transportEvents: events.filter((e) => e.kind === 'transport-dial-failure').length,
    clientFiles: discovered.length,
    clientDisconnects
  }
}

async function loadActiveSubscriptionCatalog(
  appDir: string,
  nowMs: number
): Promise<{
  readonly profileId: string
  readonly profileName: string
  readonly rawProxies: readonly Record<string, unknown>[]
  readonly entries: readonly PoolCatalogEntry[]
  readonly excludedNames: readonly string[]
}> {
  const profileMetaPath = path.join(appDir, 'profile.yaml')
  const profilesDir = path.join(appDir, 'profiles')
  if (fs.existsSync(profileMetaPath)) {
    const meta = parse(fs.readFileSync(profileMetaPath, 'utf8')) as ReplayProfileDoc | null
    const currentId = meta?.current
    const items = meta?.items ?? []
    const currentItem = items.find((item) => item.id === currentId)
    if (currentId && currentId !== 'default') {
      const rawProxies = extractRawProxies(path.join(profilesDir, `${currentId}.yaml`))
      if (rawProxies.length > 0) {
        const allEntries = selectPoolCatalog(rawProxies)
        const owners = await resolveSubscriptionOwners(
          currentItem,
          items,
          allEntries.map((e) => e.candidate.name),
          async (sourceId) =>
            extractRawProxies(path.join(profilesDir, `${sourceId}.yaml`)).map((p) => String(p.name))
        )
        const { kept, excludedSources } = filterHealthySubscriptionEntries(
          allEntries,
          (e) => e.candidate.name,
          owners,
          nowMs
        )
        return {
          profileId: currentId,
          profileName: currentItem?.name ?? currentId,
          rawProxies,
          entries: kept,
          excludedNames: excludedSources.map((s) => s.name)
        }
      }
    }
  }
  const fallbackRaw: Record<string, unknown>[] = []
  if (fs.existsSync(profilesDir)) {
    for (const file of fs.readdirSync(profilesDir).sort()) {
      if (file.endsWith('.yaml') || file.endsWith('.yml')) {
        fallbackRaw.push(...extractRawProxies(path.join(profilesDir, file)))
      }
    }
  }
  return {
    profileId: 'replay',
    profileName: 'fallback-profiles',
    rawProxies: fallbackRaw,
    entries: selectPoolCatalog(fallbackRaw),
    excludedNames: []
  }
}

function loadFastDelaySamples(appDir: string): ReadonlyMap<string, number> {
  const filePath = path.join(appDir, 'sparkle-fast-delays.json')
  if (!fs.existsSync(filePath)) return new Map()
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      samples?: Record<string, unknown>
    }
    const map = new Map<string, number>()
    for (const [name, value] of Object.entries(parsed.samples ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) map.set(name, value)
    }
    return map
  } catch {
    return new Map()
  }
}

function rankReplayCandidates(
  entries: readonly PoolCatalogEntry[],
  evidence: ReadonlyMap<string, NodeEvidence>,
  delays: ReadonlyMap<string, number>
): readonly string[] {
  const hasDelaySamples = entries.some((entry) => Number.isFinite(delays.get(entry.candidate.name)))
  const base = entries
    .map((entry, index) => ({
      name: entry.candidate.name,
      index,
      delay: delays.get(entry.candidate.name) ?? Number.POSITIVE_INFINITY
    }))
    .filter((item) => {
      if (!hasDelaySamples) return true
      const ev = evidence.get(item.name)
      return (
        Number.isFinite(item.delay) ||
        (ev !== undefined && (ev.tier === 'proven' || isSolidEvidence(ev)))
      )
    })
    .sort((a, b) => (a.delay !== b.delay ? a.delay - b.delay : a.index - b.index))
    .map((item) => item.name)
  return rankByEvidence(base, evidence)
}

async function simulateMaintenance(
  catalog: PoolCatalog,
  rankedNames: readonly string[],
  evidence: ReadonlyMap<string, NodeEvidence>,
  initialState: PoolState | undefined,
  startNowMs: number
): Promise<PoolState | undefined> {
  let state = initialState
  let nowMs = startNowMs
  let mem = INITIAL_POOL_MEMORY
  const groupPins = new Map<string, string>()
  const syncPins = (cur: PoolState): void => {
    const all = cur.members.map((m) => poolNodeNameOf(m.name))
    CURSOR_DEDICATED_GROUP_NAMES.forEach((group, idx) => {
      const existing = groupPins.get(group)
      if (!existing || !all.includes(existing)) groupPins.set(group, all[idx % all.length] ?? '')
    })
    const snaps: GroupPinSnapshot[] = CURSOR_DEDICATED_GROUP_NAMES.map((group) => ({
      group,
      fixed: groupPins.get(group) ?? '',
      all
    }))
    const isAvoided = (p: string): boolean =>
      isFrequentDeadEvidence(evidence.get(originalNodeNameOf(p) ?? ''))
    for (const m of planCursorPoolPinDedup(snaps, (p) => !isAvoided(p), evidence, { isAvoided })) {
      groupPins.set(m.group, m.to)
    }
  }
  if (state && state.members.length > 0) syncPins(state)

  for (let tick = 0; tick < 3; tick += 1) {
    const ports: PoolPorts = {
      now: () => nowMs,
      loadCatalog: async () => catalog,
      loadEvidence: async () => evidence,
      rankCandidates: async () => rankedNames,
      readProtectedMembers: async () =>
        new Set([...groupPins.values()].flatMap((p) => { const o = originalNodeNameOf(p); return o ? [o] : [] })),
      loadState: async () => state,
      saveState: async (next) => { state = next },
      readLiveness: async () =>
        state && state.members.length > 0
          ? {
              kind: 'ok',
              liveness: {
                loaded: new Set(state.members.map((m) => m.name)),
                observed: new Map(state.members.map((m) => [m.name, true]))
              }
            }
          : { kind: 'missing' },
      walk: async (candidates) =>
        candidates.length > 0
          ? { kind: 'passed', node: candidates[0], detail: 'replay-ok', rejected: [], deferred: [] }
          : { kind: 'exhausted', rejected: [], deferred: [] },
      applyMembership: async () => undefined,
      log: async () => undefined
    }
    const out = await maintainCursorStablePool(ports, mem)
    mem = out.memory
    if (state && state.members.length > 0) syncPins(state)
    nowMs += INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS + 1_000
  }
  return state
}

async function main(): Promise<void> {
  const { appDir, nowMs } = parseCliArgs(process.argv.slice(2))
  const logDir = path.join(appDir, 'logs')
  const poolPath = path.join(appDir, 'cursor-stable-pool.json')
  if (!fs.existsSync(logDir)) {
    console.error(`[verify:pool-replay] SKIP: log dir missing (${logDir})`)
    process.exit(2)
  }
  const { profileId, profileName, rawProxies, entries, excludedNames } =
    await loadActiveSubscriptionCatalog(appDir, nowMs)
  if (entries.length === 0) {
    console.error('[verify:pool-replay] SKIP: no active subscription proxies found')
    process.exit(2)
  }
  const replay = await replayLogs(appDir, logDir, nowMs, rawProxies)
  const { evidence } = replay
  const byName = new Map(entries.map((e) => [e.candidate.name, e.candidate]))
  const delays = loadFastDelaySamples(appDir)
  const rankedNames = rankReplayCandidates(entries, evidence, delays)
  const rankedCandidates = rankedNames.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : []))
  const tiers = partitionCandidatesByTier(rankedCandidates, evidence)
  const liveState = fs.existsSync(poolPath)
    ? (JSON.parse(fs.readFileSync(poolPath, 'utf8')) as PoolState)
    : undefined
  const catalog: PoolCatalog = { profileId: liveState?.profileId ?? profileId, entries }
  const badCount = entries.filter((e) => evidence.get(e.candidate.name)?.tier === 'bad').length

  console.log(`[verify:pool-replay] profile=${profileId} (${profileName}), kept=${entries.length}, excludedQuota=[${excludedNames.join(', ')}], delays=${delays.size}`)
  console.log(
    `[verify:pool-replay] replayed ${replay.totalEvents} events (${replay.diagEvents} disconnect diag, ${replay.headTimeoutEvents} head-timeout, ${replay.transportEvents} transport-dial, ${replay.clientFiles} client logs / ${replay.clientDisconnects} client-disc), ${evidence.size} scored nodes (${badCount} bad)`
  )
  console.log(`[verify:pool-replay] eligible=${rankedCandidates.length} quality tiers: primary=${tiers.primary.length}, fallback=${tiers.fallback.length}, degraded=${tiers.degraded.length}`)

  const coldFinal = await simulateMaintenance(catalog, rankedNames, evidence, undefined, nowMs)
  const coldNames = coldFinal?.members.map((m) => m.name) ?? []
  console.log(`[verify:pool-replay] cold build (${coldNames.length}/${CURSOR_STABLE_POOL_SIZE}): [${coldNames.join(', ')}]`)

  let failed = false
  const cleanTotal = tiers.primary.length + tiers.fallback.length
  if (coldNames.some((n) => isFrequentDeadEvidence(evidence.get(n)))) {
    console.error('[verify:pool-replay] FAIL: cold build admitted degraded/bad node')
    failed = true
  }
  if (
    cleanTotal > 0 &&
    coldNames.some((n) => {
      const ev = evidence.get(n)
      return !isHealthyReplacementEvidence(ev) && !isCleanFallbackEvidence(ev)
    })
  ) {
    console.error('[verify:pool-replay] FAIL: cold build leaked degraded tier node despite clean candidates')
    failed = true
  }

  if (liveState && liveState.members.length > 0) {
    const liveDegraded = liveState.members
      .map((m) => m.name)
      .filter((name) => isFrequentDeadEvidence(evidence.get(name)))
    const startAfterCooldown = Math.max(
      nowMs,
      (liveState.lastEvictionReloadAtMs ?? 0) + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS + 1_000
    )
    const converged = await simulateMaintenance(catalog, rankedNames, evidence, liveState, startAfterCooldown)
    const convNames = converged?.members.map((m) => m.name) ?? []
    const convDegraded = convNames.filter((name) => isFrequentDeadEvidence(evidence.get(name)))
    console.log(`[verify:pool-replay] live pool (${liveState.members.length} seats, degraded=[${liveDegraded.join(', ')}]) -> converged (${convNames.length} seats, degraded=[${convDegraded.join(', ')}]): [${convNames.join(', ')}]`)
    if (cleanTotal >= CURSOR_STABLE_POOL_SIZE && convDegraded.length > 0) {
      console.error(`[verify:pool-replay] FAIL: converged pool still contains degraded incumbents: [${convDegraded.join(', ')}]`)
      failed = true
    }
    const profile = {
      proxies: [],
      'proxy-groups': CURSOR_DEDICATED_GROUP_NAMES.map((name) => ({ name, type: 'select', proxies: ['DIRECT'] }))
    } as unknown as MihomoConfig
    injectCursorStablePool(
      profile,
      convNames.flatMap((name) => {
        const found = entries.find((e) => e.candidate.name === name)
        return found ? [found.record] : []
      })
    )
    const groups = profile['proxy-groups'] as Array<{ name: string; proxies: string[] }>
    const topNodes = new Set<string>()
    for (const g of groups) {
      const orig = originalNodeNameOf(g.proxies[0]) ?? g.proxies[0]
      const tr = byName.get(orig)?.transport ?? 'tcp'
      const ev = evidence.get(orig)
      topNodes.add(orig)
      console.log(`[verify:pool-replay]   ${g.name} top=${orig} (${tr}) tier=${ev?.tier ?? 'unknown'} healthy=${!isFrequentDeadEvidence(ev)}`)
      if (cleanTotal >= CURSOR_STABLE_POOL_SIZE && isFrequentDeadEvidence(ev)) {
        console.error(`[verify:pool-replay] FAIL: ${g.name} top seat ${orig} is degraded`)
        failed = true
      }
    }
    if (convNames.length >= CURSOR_DEDICATED_GROUP_NAMES.length && topNodes.size < CURSOR_DEDICATED_GROUP_NAMES.length) {
      console.error('[verify:pool-replay] FAIL: Cursor dedicated groups did not land on distinct seats')
      failed = true
    }
  }

  if (failed) process.exit(1)
  console.log('[verify:pool-replay] PASS: all Cursor stable pool invariants verified on real local data')
}

void main()
