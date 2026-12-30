// [INPUT] seededProperty::forSeedsAsync (POS: 固定 seed 随机化不变量测试工具) ·
//         cursorNodeEvidenceCore (POS: 节点稳定度台账事件分发与评分纯逻辑) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Cursor 专用组清单) ·
//         cursorStablePoolCollisionCore::planCursorPoolPinDedup/GroupPinSnapshot (POS: 三组防撞与劣化席位无损疏散) ·
//         cursorStablePoolCore (POS: 稳定池候选建模与三组错位注入) ·
//         cursorStablePoolMaintainerRig (POS: 稳定池维护世界夹具) ·
//         cursorStablePoolPolicy::isCleanFallbackEvidence (POS: 稳定池唯一纯质量优先三档分层真源) ·
//         cursorStablePoolRetireCore::INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS/isFrequentDeadEvidence/splitConfirmedRetirePlans (POS: 在位淘汰纯决策) ·
//         proxyProbeQualityCore::evaluateProbeHistoryQuality/ProbeQualitySummary (POS: 实时探活历史质量判定)
// [OUTPUT] 随机化全链路属性不变量测试（200 固定 seed，覆盖冷建池、死席补位、在位劣化收敛、TOCTOU 并发与 disconnect diag 90s 闭环）
// [POS] Cursor 稳定池最高级别回归防线：以 200 组确定性随机订阅与故障世界暴力校验 5 条核心数学铁律，杜绝局部修补引发二阶回归。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DISCONNECT_DIAG_EXONERATE_WINDOW_MS,
  emptyEvidenceLedger,
  isHealthyReplacementEvidence,
  openEventWindow,
  recordCursorLogEvent,
  scoreNodeEvidence,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
import {
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { planCursorPoolPinDedup, type GroupPinSnapshot } from './cursorStablePoolCollisionCore'
import {
  CURSOR_POOL_MAX_PROBES_PER_SEAT,
  CURSOR_STABLE_POOL_SIZE,
  injectCursorStablePool,
  originalNodeNameOf,
  poolNodeNameOf,
  type PoolCatalogEntry
} from './cursorStablePoolCore'
import {
  catalogOf,
  entry,
  livenessOf,
  membersOf,
  poolOf,
  run,
  START,
  worldOf
} from './cursorStablePoolMaintainerRig'
import { isCleanFallbackEvidence } from './cursorStablePoolPolicy'
import {
  INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS,
  isFrequentDeadEvidence,
  splitConfirmedRetirePlans
} from './cursorStablePoolRetireCore'
import { markEvictionReload } from './cursorStablePoolState'
import { evaluateProbeHistoryQuality, type ProbeQualitySummary } from './proxyProbeQualityCore'
import { forSeeds, forSeedsAsync, type Random } from './seededProperty'

const DAY = 24 * 60 * 60_000
const NOW = Date.parse('2026-12-29T08:00:00.000Z')

const POOR_ADMISSION_PROBE: ProbeQualitySummary = evaluateProbeHistoryQuality([
  {
    alive: true,
    history: [
      { time: '2026-12-29T00:00:00Z', delay: 0 },
      { time: '2026-12-29T00:05:00Z', delay: 0 },
      { time: '2026-12-29T00:10:00Z', delay: 120 },
      { time: '2026-12-29T00:15:00Z', delay: 130 },
      { time: '2026-12-29T00:20:00Z', delay: 140 },
      { time: '2026-12-29T00:25:00Z', delay: 150 },
      { time: '2026-12-29T00:30:00Z', delay: 150 },
      { time: '2026-12-29T00:35:00Z', delay: 150 },
      { time: '2026-12-29T00:40:00Z', delay: 150 },
      { time: '2026-12-29T00:45:00Z', delay: 150 },
      { time: '2026-12-29T00:50:00Z', delay: 150 }
    ]
  }
])

const POOR_INCUMBENT_PROBE: ProbeQualitySummary = evaluateProbeHistoryQuality([
  {
    alive: true,
    history: [
      { time: '2026-12-29T00:00:00Z', delay: 0 },
      { time: '2026-12-29T00:05:00Z', delay: 0 },
      { time: '2026-12-29T00:10:00Z', delay: 120 },
      { time: '2026-12-29T00:15:00Z', delay: 130 },
      { time: '2026-12-29T00:20:00Z', delay: 140 }
    ]
  }
])

interface SyntheticWorldSpec {
  readonly entries: PoolCatalogEntry[]
  readonly ranked: string[]
  readonly evidence: Map<string, NodeEvidence>
  readonly probeQuality: Map<string, ProbeQualitySummary>
  readonly failing: Set<string>
  readonly slowDelays: Map<string, number>
  readonly openCircuitHosts: Set<string>
}

function buildRandomCatalog(rand: Random): SyntheticWorldSpec {
  const entries: PoolCatalogEntry[] = []
  const evidence = new Map<string, NodeEvidence>()
  const probeQuality = new Map<string, ProbeQualitySummary>()
  const failing = new Set<string>()
  const slowDelays = new Map<string, number>()
  const openCircuitHosts = new Set<string>()
  const addNode = (
    name: string,
    host: string,
    proto: 'trojan' | 'anytls' | 'vmess' | 'hysteria2',
    ev?: NodeEvidence,
    pq?: ProbeQualitySummary
  ): void => {
    entries.push(entry(name, host, proto))
    if (ev) evidence.set(name, ev)
    if (pq) probeQuality.set(name, pq)
    if (rand.chance(0.22)) failing.add(name)
    else if (rand.chance(0.15)) slowDelays.set(name, 950)
  }

  const nPrimary = rand.int(0, 10)
  const nFallback = rand.int(0, 8)
  const nDegraded = rand.int(0, 6)
  const nPoorProbe = rand.int(0, 5)
  const nBad = rand.int(0, 4)

  for (let i = 0; i < nPrimary; i += 1) {
    const proto = i % 3 === 0 ? 'hysteria2' : i % 3 === 1 ? 'anytls' : 'vmess'
    const ev: NodeEvidence | undefined =
      i % 3 === 0
        ? { tier: 'proven', failureRate: 0.0005, upperBound: 0.0015, attempts: 4000 }
        : i % 3 === 1
          ? { tier: 'unknown', failureRate: 0, upperBound: 0.004, attempts: 1200 }
          : undefined
    addNode(`PRI-${i}`, `p${i}.d${i % 6}.net`, proto, ev)
  }
  for (let i = 0; i < nFallback; i += 1) {
    const rate = 0.005 + rand.next() * 0.04
    addNode(`FB-${i}`, `f${i}.f${i % 6}.net`, i % 2 === 0 ? 'vmess' : 'hysteria2', {
      tier: 'unknown',
      failureRate: rate,
      upperBound: rate + 0.015,
      attempts: 400,
      failureEvents: 5,
      evictions72h: 0,
      clientDisconnects72h: 0,
      outages72h: 0,
      headTimeouts72h: rand.int(0, 3)
    })
  }
  for (let i = 0; i < nDegraded; i += 1) {
    const kind = i % 3
    addNode(`DEG-${i}`, `d${i}.g${i % 5}.net`, i % 2 === 0 ? 'trojan' : 'hysteria2', {
      tier: 'unknown',
      failureRate: kind === 0 ? 0.01 : 0.08 + rand.next() * 0.1,
      upperBound: 0.15,
      attempts: 300,
      failureEvents: 4,
      evictions72h: 0,
      clientDisconnects72h: 0,
      outages72h: kind === 0 ? 1 : 0,
      headTimeouts72h: kind === 2 ? 6 : 0
    })
  }
  for (let i = 0; i < nPoorProbe; i += 1) {
    addNode(
      `FLAKY-${i}`,
      `fl${i}.fl${i % 4}.net`,
      i % 2 === 0 ? 'vmess' : 'hysteria2',
      undefined,
      i % 2 === 0 ? POOR_ADMISSION_PROBE : POOR_INCUMBENT_PROBE
    )
  }
  for (let i = 0; i < nBad; i += 1) {
    addNode(`BAD-${i}`, `b${i}.b${i % 4}.net`, i % 2 === 0 ? 'trojan' : 'hysteria2', {
      tier: 'bad',
      failureRate: 0.04,
      upperBound: 0.06,
      attempts: 500,
      evictions24h: 2,
      evictions72h: 2
    })
  }
  if (entries.length === 0) {
    addNode('PRI-solo', 'p0.solo.net', 'anytls')
  }
  if (rand.chance(0.25) && entries.length > 2) {
    if (rand.chance(0.5)) {
      // 对抗模式：整批 Tier-1 primary 入口同时 5m 短路熔断，验证空池仍先选健康 Tier 2/3 而绝不抢跑熔断入口
      for (const e of entries) {
        if (e.candidate.name.startsWith('PRI-')) {
          openCircuitHosts.add(String(e.record.server))
        }
      }
    } else {
      const host = String(rand.pick(entries).record.server)
      openCircuitHosts.add(host)
    }
  }

  const ranked = entries.map((e) => e.candidate.name)
  for (let i = ranked.length - 1; i > 0; i -= 1) {
    const j = rand.int(0, i)
    const tmp = ranked[i]
    ranked[i] = ranked[j]
    ranked[j] = tmp
  }
  return { entries, ranked, evidence, probeQuality, failing, slowDelays, openCircuitHosts }
}

describe('Cursor stable pool 200-seed randomized property invariants', () => {
  it('Property 1 (200 seeds): cold fill enforces pure quality-first SSOT, zero bad/poor-probe/degraded pollution when clean passing candidates exist, and 3-group distinct staggered injection', async () => {
    await forSeedsAsync(200, async (rand) => {
      const spec = buildRandomCatalog(rand)
      const catalog = catalogOf(...spec.entries)
      const world = worldOf({
        catalog,
        ranked: spec.ranked,
        evidence: spec.evidence,
        probeQuality: spec.probeQuality,
        failing: spec.failing,
        slowDelays: spec.slowDelays,
        openCircuitHosts: spec.openCircuitHosts
      })

      await run(world)
      const finalMembers = membersOf(world)
      const isCleanHealthy = (name: string): boolean => {
        const ev = spec.evidence.get(name)
        const pq = spec.probeQuality.get(name)
        if (ev?.tier === 'bad' || pq?.poorForAdmission) return false
        return isHealthyReplacementEvidence(ev) || isCleanFallbackEvidence(ev, pq)
      }

      // 铁律 1：绝不准入任何 bad 节点
      for (const m of finalMembers) {
        assert.notEqual(spec.evidence.get(m)?.tier, 'bad', `admitted bad node ${m}`)
      }

      // 铁律 2：只要存在任意通过探活且未熔断的干净健康候选（TCP 或 UDP），绝不把劣化/垃圾探活候选放进池内，也不抢跑熔断入口
      const anyCleanPassing = spec.entries.some((e) => {
        const name = e.candidate.name
        return (
          isCleanHealthy(name) &&
          !spec.failing.has(name) &&
          !spec.openCircuitHosts.has(String(e.record.server))
        )
      })
      if (anyCleanPassing) {
        for (const m of finalMembers) {
          assert.equal(isCleanHealthy(m), true, `degraded or poor-probe ${m} leaked when clean node existed`)
          assert.equal(
            isFrequentDeadEvidence(spec.evidence.get(m), spec.probeQuality.get(m)),
            false,
            `retire-eligible node ${m} must never be admitted when clean node existed`
          )
          const srv = String(spec.entries.find((e) => e.candidate.name === m)?.record.server ?? '')
          assert.equal(
            spec.openCircuitHosts.has(srv),
            false,
            `circuit-open host ${m} (${srv}) leaked when healthy non-circuit candidate existed`
          )
        }
      }

      // 铁律 3：若健康干净候选数量充足且未超探活预算，满额填满 6 席
      const availableClean = spec.entries.filter(
        (e) =>
          isCleanHealthy(e.candidate.name) &&
          !spec.failing.has(e.candidate.name) &&
          !spec.openCircuitHosts.has(String(e.record.server))
      )
      const failingClean = spec.entries.filter(
        (e) => isCleanHealthy(e.candidate.name) && spec.failing.has(e.candidate.name)
      )
      if (
        availableClean.length >= CURSOR_STABLE_POOL_SIZE &&
        failingClean.length <= CURSOR_POOL_MAX_PROBES_PER_SEAT - CURSOR_STABLE_POOL_SIZE
      ) {
        assert.equal(finalMembers.length, CURSOR_STABLE_POOL_SIZE)
      }

      // 铁律 4：注入三组后保持完整集合且当席位 ≥ 3 时三组默认首选严格互异
      if (finalMembers.length > 0) {
        const profile = {
          proxies: [],
          'proxy-groups': CURSOR_DEDICATED_GROUP_NAMES.map((name) => ({
            name,
            type: 'select',
            proxies: ['DIRECT']
          }))
        } as unknown as MihomoConfig
        injectCursorStablePool(
          profile,
          finalMembers.map((name) => spec.entries.find((e) => e.candidate.name === name)!.record)
        )
        const groups = profile['proxy-groups'] as Array<{ name: string; proxies: string[] }>
        if (finalMembers.length >= CURSOR_DEDICATED_GROUP_NAMES.length) {
          assert.equal(new Set(groups.map((g) => g.proxies[0])).size, CURSOR_DEDICATED_GROUP_NAMES.length)
        }
        for (const g of groups) {
          assert.equal(new Set(g.proxies).size, finalMembers.length)
        }
      }
    })
  })

  it('Property 2 (200 seeds): pools with bad/probe-degraded/compound-degraded incumbents never evict active protected seats and converge monotonically to 0 degraded incumbents + 3/3 distinct healthy groups with 0 oscillation', async () => {
    await forSeedsAsync(200, async (rand) => {
      const cleanEntries = Array.from({ length: rand.int(6, 9) }, (_, i) =>
        entry(`GOOD-${i}`, `g${i}.dom${i}.net`, i % 2 === 0 ? 'hysteria2' : 'anytls')
      )
      const badEntries = Array.from({ length: 4 }, (_, i) =>
        entry(`BAD-${i}`, `b${i}.bdom${i}.net`, i % 2 === 0 ? 'vmess' : 'hysteria2')
      )
      const garbageCandidate = entry('GARBAGE-PROBE', 'gb.bad.net', 'trojan')
      const allEntries = [...cleanEntries, ...badEntries, garbageCandidate]
      const evidence = new Map<string, NodeEvidence>()
      const probeQuality = new Map<string, ProbeQualitySummary>([
        ['GARBAGE-PROBE', POOR_ADMISSION_PROBE]
      ])

      // 混合三种在位劣化类型：bad、探活滑坡 poorForIncumbent、近 72h 实损+高体检超时复合劣化
      for (let i = 0; i < badEntries.length; i += 1) {
        const name = badEntries[i].candidate.name
        if (i === 0) {
          evidence.set(name, {
            tier: 'bad',
            failureRate: 0.05,
            upperBound: 0.08,
            attempts: 400,
            evictions24h: 2,
            evictions72h: 2
          })
        } else if (i === 1) {
          probeQuality.set(name, POOR_INCUMBENT_PROBE)
        } else if (i === 2) {
          evidence.set(name, {
            tier: 'unknown',
            failureRate: 0.01,
            upperBound: 0.02,
            attempts: 500,
            evictions72h: 1,
            headTimeouts72h: 6
          })
        } else {
          evidence.set(name, {
            tier: 'unknown',
            failureRate: 0.01,
            upperBound: 0.03,
            attempts: 500,
            clientDisconnects72h: 1,
            outages72h: 1
          })
        }
      }

      const initBadCount = rand.int(1, 4)
      const initMembers = [
        ...badEntries.slice(0, initBadCount).map((e) => e.candidate.name),
        ...cleanEntries.slice(0, CURSOR_STABLE_POOL_SIZE - initBadCount).map((e) => e.candidate.name)
      ]
      const groupPins: Record<string, string> = {
        [CURSOR_DEDICATED_GROUP_NAMES[0]]: poolNodeNameOf(initMembers[0]),
        [CURSOR_DEDICATED_GROUP_NAMES[1]]: poolNodeNameOf(initMembers[1]),
        [CURSOR_DEDICATED_GROUP_NAMES[2]]: poolNodeNameOf(initMembers[2])
      }
      const flipVictim = rand.chance(0.35) ? initMembers[0] : undefined
      let reads = 0
      const currentProtected = (): ReadonlySet<string> => {
        reads += 1
        const set = new Set<string>(
          Object.values(groupPins).flatMap((p) => {
            const orig = originalNodeNameOf(p)
            return orig ? [orig] : []
          })
        )
        if (reads === 2 && flipVictim) {
          set.add(flipVictim)
        }
        return set
      }

      const world = worldOf({
        catalog: catalogOf(...allEntries),
        ranked: ['GARBAGE-PROBE', ...badEntries.map((e) => e.candidate.name), ...cleanEntries.map((e) => e.candidate.name)],
        stored: markEvictionReload(poolOf(initMembers), START),
        nowMs: START + INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS + 1_000,
        livenessProbe: livenessOf(Object.fromEntries(initMembers.map((m) => [m, true]))),
        evidence,
        probeQuality,
        protectedMembers: currentProtected
      })

      const syncPins = (): number => {
        const all = membersOf(world).map(poolNodeNameOf)
        const snaps: GroupPinSnapshot[] = CURSOR_DEDICATED_GROUP_NAMES.map((group) => ({
          group,
          fixed: groupPins[group],
          all
        }))
        const moves = planCursorPoolPinDedup(snaps, () => true, evidence, {
          isAvoided: (p) => {
            const orig = originalNodeNameOf(p) ?? ''
            return isFrequentDeadEvidence(evidence.get(orig), probeQuality.get(orig))
          }
        })
        for (const m of moves) groupPins[m.group] = m.to
        return moves.length
      }

      // Tick 1：绝不淘汰活跃受保护席位、绝不准入 GARBAGE-PROBE
      const protectedAtCommit = new Set(
        Object.values(groupPins).flatMap((p) => {
          const orig = originalNodeNameOf(p)
          return orig ? [orig] : []
        })
      )
      if (flipVictim) protectedAtCommit.add(flipVictim)
      await run(world)
      const after1 = membersOf(world)
      for (const p of protectedAtCommit) {
        assert.ok(after1.includes(p), `protected member ${p} was evicted!`)
      }
      assert.equal(after1.includes('GARBAGE-PROBE'), false, 'poor-probe garbage leaked during convergence')

      // Pin 疏散 + Tick 2/3 收敛至 0 劣化席位、3/3 互异健康组、0 震荡
      syncPins()
      world.protectedMembers = () =>
        new Set<string>(
          Object.values(groupPins).flatMap((p) => {
            const orig = originalNodeNameOf(p)
            return orig ? [orig] : []
          })
        )
      for (let tick = 0; tick < 2; tick += 1) {
        world.nowMs += INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS + 1_000
        world.livenessProbe = livenessOf(Object.fromEntries(membersOf(world).map((m) => [m, true])))
        await run(world)
        syncPins()
      }

      const finalPool = membersOf(world)
      assert.equal(finalPool.length, CURSOR_STABLE_POOL_SIZE)
      for (const m of finalPool) {
        assert.equal(
          isFrequentDeadEvidence(evidence.get(m), probeQuality.get(m)),
          false,
          `degraded incumbent ${m} remained after convergence`
        )
      }
      assert.equal(new Set(Object.values(groupPins)).size, 3, '3/3 groups must occupy distinct seats')
      for (const pin of Object.values(groupPins)) {
        const orig = originalNodeNameOf(pin) ?? ''
        assert.equal(
          isFrequentDeadEvidence(evidence.get(orig), probeQuality.get(orig)),
          false,
          `group remained on degraded ${pin}`
        )
      }

      // 稳态二次检查：0 Pin 搬迁 + 0 重载（零震荡）
      world.nowMs += INCUMBENT_EVICTION_RELOAD_COOLDOWN_MS + 1_000
      world.livenessProbe = livenessOf(Object.fromEntries(finalPool.map((m) => [m, true])))
      assert.equal(syncPins(), 0, 'steady state must have 0 pin moves')
      assert.equal((await run(world)).changed, false, 'steady state must have 0 reloads')

      // TOCTOU 二次复核：被保护目标绝不提交
      const split = splitConfirmedRetirePlans(
        [
          {
            target: {
              name: badEntries[0].candidate.name,
              reason: 'degraded',
              tier: 'bad',
              evictions24h: 2,
              evictions72h: 2,
              clientDisconnects24h: 0,
              clientDisconnects72h: 0
            },
            replacement: cleanEntries[0].candidate.name,
            detail: 'ok'
          }
        ],
        new Set([badEntries[0].candidate.name])
      )
      assert.deepEqual(split.confirmed, [])
      assert.equal(split.deferred[0]?.deferReason, 'became-active')
    })
  })

  it('Property 3 (200 seeds): disconnect diag 90s single-latest exoneration clears lastNodeFailureAtMs to prevent false 10x probe escalation while preserving confirmed failures and real evictions', () => {
    forSeeds(200, (rand) => {
      const ledger = emptyEvidenceLedger()
      const win = openEventWindow(ledger, NOW + DAY)
      const discAt = NOW
      const delayMs = rand.int(1_000, 120_000)
      const diagAt = discAt + delayMs
      const mode = rand.pick(['node-alive', 'both-failed', 'confirmed-bad', 'no-peer'] as const)
      const nodeAlive = mode === 'node-alive'
      const peerAlive = mode === 'both-failed' ? false : mode === 'confirmed-bad' ? true : undefined

      recordCursorLogEvent(
        ledger,
        { kind: 'route', atMs: discAt - 90_000, group: CURSOR_DEDICATED_GROUP_NAME, leaf: poolNodeNameOf('老牌TCP') },
        win
      )
      recordCursorLogEvent(
        ledger,
        { kind: 'client-disconnect', atMs: discAt, group: CURSOR_DEDICATED_GROUP_NAME },
        win
      )
      recordCursorLogEvent(
        ledger,
        {
          kind: 'pool-disconnect-diag',
          atMs: diagAt,
          node: '老牌TCP',
          group: CURSOR_DEDICATED_GROUP_NAME,
          nodeAlive,
          ...(peerAlive !== undefined ? { peerAlive } : {})
        },
        win
      )

      const shouldExonerate =
        (nodeAlive || peerAlive === false) && delayMs <= DISCONNECT_DIAG_EXONERATE_WINDOW_MS

      if (shouldExonerate) {
        assert.equal(ledger.clientDisconnects['老牌TCP'], undefined)
        assert.equal(ledger.lastNodeFailureAtMs['老牌TCP'], undefined)
        // 随后在 60s 内如果恰好发生纯探针切换（未佐证），因 lastNodeFailureAtMs 已清零绝不能被误升格为 10x 实损强换！
        if (delayMs <= 55_000) {
          recordCursorLogEvent(
            ledger,
            {
              kind: 'pool-eviction',
              atMs: diagAt + 1_000,
              node: '老牌TCP',
              group: CURSOR_DEDICATED_GROUP_NAME
            },
            win
          )
          assert.equal(
            ledger.poolEvictions['老牌TCP'],
            undefined,
            `exonerated disconnect (delay=${delayMs}ms) falsely escalated probe eviction!`
          )
        }
      } else {
        assert.deepEqual(ledger.clientDisconnects['老牌TCP'], [discAt])
        assert.equal(ledger.lastNodeFailureAtMs['老牌TCP'], discAt)
      }

      // 真实 degraded 强换永远不受后续同节点 node=alive 诊断影响
      const realEvictAt = diagAt + 10 * 60_000
      recordCursorLogEvent(
        ledger,
        {
          kind: 'pool-eviction',
          atMs: realEvictAt,
          node: '老牌TCP',
          group: CURSOR_DEDICATED_GROUP_NAME,
          degraded: true
        },
        win
      )
      recordCursorLogEvent(
        ledger,
        {
          kind: 'pool-disconnect-diag',
          atMs: realEvictAt + 5_000,
          node: '老牌TCP',
          group: CURSOR_DEDICATED_GROUP_NAME,
          nodeAlive: true
        },
        win
      )
      assert.deepEqual(ledger.poolEvictions['老牌TCP'], [realEvictAt])
      const scores = scoreNodeEvidence(ledger, realEvictAt + 60_000)
      assert.equal(scores.get('老牌TCP')?.evictions24h, 1)
    })
  })
})
