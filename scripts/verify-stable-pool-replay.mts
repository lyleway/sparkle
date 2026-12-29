#!/usr/bin/env tsx
// [INPUT] src/main/core/cursorNodeEvidenceCore::emptyEvidenceLedger/openEventWindow/recordCursorLogEvent/scoreNodeEvidence/isHealthyReplacementEvidence (POS: 稳定度台账纯逻辑) ·
//         src/main/core/cursorNodeEvidenceParse::parseCursorAppLogLine/parseCursorLogLine (POS: 日志行纯解析) ·
//         src/main/core/cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Cursor 专用组清单) ·
//         src/main/core/cursorStablePoolCollisionCore::planCursorPoolPinDedup (POS: 三组防撞与 UDP→TCP 无损迁移) ·
//         src/main/core/cursorStablePoolCore (POS: 稳定池候选建模、注入与 UDP 计数) ·
//         src/main/core/cursorStablePoolMaintainer::maintainCursorStablePool/INITIAL_POOL_MEMORY (POS: 稳定池维护编排) ·
//         src/main/core/cursorStablePoolPolicy::partitionCandidatesByTier/hasEligibleNonUdpReplacement (POS: 稳定池唯一四档策略真源) ·
//         src/main/core/cursorStablePoolRetireCore::INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS (POS: 紧急冷却常量) ·
//         src/main/core/cursorStablePoolState::PoolState (POS: 稳定池状态)
// [OUTPUT] 退出码 0 = 预演全量不变量通过；退出码 1 = 检测到不变量违规；退出码 2 = 本地无 Sparkle 日志或目录不可用
// [POS] 装包前纯只读生产日志预演门禁（零写盘、零网络探测）：用本机近 21 天真实核心/应用日志 + 当前订阅 + 当前稳定池状态，
//       在内存中端到端预演「v20 台账冷重建 → 四档分层 → 冷建池 → 现网漂移池收敛 + 三组落点分布」，装包前 3 秒确认无二阶回归。

import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'yaml'
import type { NodeEvidence } from '../src/main/core/cursorNodeEvidenceCore'
import type { CursorLogEvent } from '../src/main/core/cursorNodeEvidenceParse'
import type { GroupPinSnapshot } from '../src/main/core/cursorStablePoolCollisionCore'
import type { PoolCatalogEntry } from '../src/main/core/cursorStablePoolCore'
import type { PoolCatalog, PoolPorts } from '../src/main/core/cursorStablePoolMaintainer'
import type { PoolState } from '../src/main/core/cursorStablePoolState'

const requireSource = createRequire(import.meta.url)
const {
  emptyEvidenceLedger,
  isHealthyReplacementEvidence,
  openEventWindow,
  recordCursorLogEvent,
  scoreNodeEvidence
} = requireSource('../src/main/core/cursorNodeEvidenceCore') as typeof import('../src/main/core/cursorNodeEvidenceCore')
const { parseCursorAppLogLine, parseCursorLogLine } = requireSource(
  '../src/main/core/cursorNodeEvidenceParse'
) as typeof import('../src/main/core/cursorNodeEvidenceParse')
const { CURSOR_DEDICATED_GROUP_NAMES } = requireSource(
  '../src/main/core/cursorProxyGroup'
) as typeof import('../src/main/core/cursorProxyGroup')
const { planCursorPoolPinDedup } = requireSource(
  '../src/main/core/cursorStablePoolCollisionCore'
) as typeof import('../src/main/core/cursorStablePoolCollisionCore')
const {
  countUdpPoolMembers,
  CURSOR_STABLE_POOL_SIZE,
  injectCursorStablePool,
  MAX_UDP_POOL_SEATS,
  originalNodeNameOf,
  poolNodeNameOf,
  selectPoolCatalog
} = requireSource('../src/main/core/cursorStablePoolCore') as typeof import('../src/main/core/cursorStablePoolCore')
const { INITIAL_POOL_MEMORY, maintainCursorStablePool } = requireSource(
  '../src/main/core/cursorStablePoolMaintainer'
) as typeof import('../src/main/core/cursorStablePoolMaintainer')
const { hasEligibleNonUdpReplacement, partitionCandidatesByTier } = requireSource(
  '../src/main/core/cursorStablePoolPolicy'
) as typeof import('../src/main/core/cursorStablePoolPolicy')
const { INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS } = requireSource(
  '../src/main/core/cursorStablePoolRetireCore'
) as typeof import('../src/main/core/cursorStablePoolRetireCore')

const KIND_ORDER: Readonly<Record<CursorLogEvent['kind'], number>> = {
  startup: 0,
  'local-network-down': 0,
  route: 1,
  failure: 2,
  'transport-dial-failure': 2,
  'client-disconnect': 3,
  'pool-pin': 4,
  'pool-eviction': 5,
  'pool-dead-eviction': 5,
  'pool-disconnect-diag': 5
}

function parseCliArgs(argv: readonly string[]): { appDir: string; nowMs: number } {
  let appDir = path.join(os.homedir(), 'Library/Application Support/sparkle')
  let nowMs = Date.now()
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--app-dir' && argv[i + 1]) {
      appDir = argv[i + 1]
      i += 1
    } else if (argv[i] === '--now-ms' && argv[i + 1]) {
      const parsed = Number(argv[i + 1])
      if (Number.isFinite(parsed) && parsed > 0) nowMs = parsed
      i += 1
    }
  }
  return { appDir, nowMs }
}

function replayLogs(logDir: string, nowMs: number): {
  readonly evidence: ReadonlyMap<string, NodeEvidence>
  readonly totalEvents: number
  readonly diagEvents: number
} {
  const events: CursorLogEvent[] = []
  for (const name of fs.readdirSync(logDir).sort()) {
    const full = path.join(logDir, name)
    if (name.startsWith('core-') && name.endsWith('.log')) {
      for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
        const ev = parseCursorLogLine(line)
        if (ev) events.push(ev)
      }
    } else if (name.startsWith('app-') && name.endsWith('.log')) {
      for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
        const ev = parseCursorAppLogLine(line)
        if (ev) events.push(ev)
      }
    }
  }
  events.sort((a, b) => a.atMs - b.atMs || KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  const ledger = emptyEvidenceLedger()
  const win = openEventWindow(ledger, nowMs)
  for (const ev of events) {
    recordCursorLogEvent(ledger, ev, win)
  }
  return {
    evidence: scoreNodeEvidence(ledger, nowMs),
    totalEvents: events.length,
    diagEvents: events.filter((e) => e.kind === 'pool-disconnect-diag').length
  }
}

function loadSubscriptionEntries(appDir: string): PoolCatalogEntry[] {
  const rawProxies: unknown[] = []
  for (const dir of [path.join(appDir, 'profiles'), path.join(appDir, 'work/proxies')]) {
    if (!fs.existsSync(dir)) continue
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue
      let doc: { proxies?: unknown[] } | null
      try {
        doc = parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { proxies?: unknown[] } | null
      } catch {
        continue
      }
      if (Array.isArray(doc?.proxies)) {
        for (const p of doc.proxies) {
          if (typeof (p as { name?: unknown } | null)?.name === 'string') {
            const name = (p as { name: string }).name
            if (!name.startsWith('稳定池·')) rawProxies.push(p)
          }
        }
      }
    }
  }
  return selectPoolCatalog(rawProxies)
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
  const byName = new Map(catalog.entries.map((e) => [e.candidate.name, e.candidate]))
  const syncPins = (cur: PoolState): void => {
    const all = cur.members.map((m) => poolNodeNameOf(m.name))
    CURSOR_DEDICATED_GROUP_NAMES.forEach((group, idx) => {
      const existing = groupPins.get(group)
      if (!existing || !all.includes(existing)) {
        groupPins.set(group, all[idx % all.length] ?? '')
      }
    })
    const snaps: GroupPinSnapshot[] = CURSOR_DEDICATED_GROUP_NAMES.map((group) => ({
      group,
      fixed: groupPins.get(group) ?? '',
      all
    }))
    const moves = planCursorPoolPinDedup(snaps, () => true, evidence, {
      isAvoided: (p) => evidence.get(originalNodeNameOf(p) ?? '')?.tier === 'bad',
      isUdp: (p) => byName.get(originalNodeNameOf(p) ?? '')?.transport === 'udp'
    })
    for (const m of moves) groupPins.set(m.group, m.to)
  }
  if (state && state.members.length > 0) syncPins(state)

  for (let tick = 0; tick < 3; tick += 1) {
    const ports: PoolPorts = {
      now: () => nowMs,
      loadCatalog: async () => catalog,
      loadEvidence: async () => evidence,
      rankCandidates: async () => rankedNames,
      readProtectedMembers: async () =>
        new Set(
          [...groupPins.values()].flatMap((p) => {
            const orig = originalNodeNameOf(p)
            return orig ? [orig] : []
          })
        ),
      loadState: async () => state,
      saveState: async (next) => {
        state = next
      },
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
    nowMs += INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS + 1_000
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
  const { evidence, totalEvents, diagEvents } = replayLogs(logDir, nowMs)
  const entries = loadSubscriptionEntries(appDir)
  if (entries.length === 0) {
    console.error('[verify:pool-replay] SKIP: no subscription proxies found')
    process.exit(2)
  }
  const byName = new Map(entries.map((e) => [e.candidate.name, e.candidate]))
  const tiers = partitionCandidatesByTier(
    entries.map((e) => e.candidate),
    evidence
  )
  const liveState = fs.existsSync(poolPath)
    ? (JSON.parse(fs.readFileSync(poolPath, 'utf8')) as PoolState)
    : undefined
  const profileId = liveState?.profileId ?? 'replay'
  const catalog: PoolCatalog = { profileId, entries }
  const rankedNames = entries.map((e) => e.candidate.name)

  console.log(
    `[verify:pool-replay] replayed ${totalEvents} events (${diagEvents} disconnect diag), ${evidence.size} scored nodes`
  )
  console.log(
    `[verify:pool-replay] tiers: primaryTcp=${tiers.primaryTcp.length}, fallbackTcp=${tiers.fallbackTcp.length}, primaryUdp=${tiers.primaryUdp.length}, degradedTcp=${tiers.degradedTcp.length}, degradedUdp=${tiers.degradedUdp.length}`
  )

  const coldFinal = await simulateMaintenance(catalog, rankedNames, evidence, undefined, nowMs)
  const coldNames = coldFinal?.members.map((m) => m.name) ?? []
  const coldUdp = countUdpPoolMembers(coldNames.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : [])))
  const coldTcp = coldNames.length - coldUdp
  console.log(`[verify:pool-replay] cold build (${coldTcp} TCP + ${coldUdp} UDP): [${coldNames.join(', ')}]`)

  let failed = false
  const cleanTcpTotal = tiers.primaryTcp.length + tiers.fallbackTcp.length
  if (cleanTcpTotal >= CURSOR_STABLE_POOL_SIZE - MAX_UDP_POOL_SEATS && coldUdp > MAX_UDP_POOL_SEATS) {
    console.error(`[verify:pool-replay] FAIL: cold build exceeded UDP cap (${coldUdp} > ${MAX_UDP_POOL_SEATS})`)
    failed = true
  }
  if (coldNames.some((n) => evidence.get(n)?.tier === 'bad')) {
    console.error('[verify:pool-replay] FAIL: cold build admitted bad node')
    failed = true
  }

  if (liveState && liveState.members.length > 0) {
    const liveStartUdp = countUdpPoolMembers(
      liveState.members.flatMap((m) => (byName.has(m.name) ? [byName.get(m.name)!] : []))
    )
    const eligible = hasEligibleNonUdpReplacement(liveState, evidence, byName)
    const startAfterCooldown = Math.max(
      nowMs,
      (liveState.lastEvictionReloadAtMs ?? 0) + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS + 1_000
    )
    const converged = await simulateMaintenance(
      catalog,
      rankedNames,
      evidence,
      liveState,
      startAfterCooldown
    )
    const convNames = converged?.members.map((m) => m.name) ?? []
    const convUdp = countUdpPoolMembers(convNames.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : [])))
    const convTcp = convNames.length - convUdp
    console.log(
      `[verify:pool-replay] live pool (${liveState.members.length - liveStartUdp} TCP + ${liveStartUdp} UDP, eligibleNonUdp=${eligible}) -> converged (${convTcp} TCP + ${convUdp} UDP): [${convNames.join(', ')}]`
    )
    if (eligible && convUdp > MAX_UDP_POOL_SEATS) {
      console.error(`[verify:pool-replay] FAIL: converged pool exceeded UDP cap (${convUdp} > ${MAX_UDP_POOL_SEATS})`)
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
    for (const g of groups) {
      const top = g.proxies[0]
      const orig = originalNodeNameOf(top) ?? top
      const tr = byName.get(orig)?.transport ?? 'tcp'
      console.log(`[verify:pool-replay]   ${g.name} top=${orig} (${tr}) healthy=${isHealthyReplacementEvidence(evidence.get(orig))}`)
      if (convTcp >= CURSOR_DEDICATED_GROUP_NAMES.length && tr === 'udp') {
        console.error(`[verify:pool-replay] FAIL: ${g.name} top seat is UDP despite ${convTcp} TCP seats`)
        failed = true
      }
    }
  }

  if (failed) {
    process.exit(1)
  }
  console.log('[verify:pool-replay] PASS: all Cursor stable pool invariants verified on real local data')
}

void main()
