// [INPUT] seededProperty::forSeedsAsync (POS: 固定 seed 随机化不变量测试工具) ·
//         cursorNodeEvidenceCore (POS: 节点稳定度台账事件分发与评分纯逻辑) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Cursor 专用组清单) ·
//         cursorStablePoolCollisionCore::planCursorPoolPinDedup/GroupPinSnapshot (POS: 三组防撞与 UDP→TCP 无损迁移) ·
//         cursorStablePoolCore (POS: 稳定池候选建模、注入与 UDP 计数) ·
//         cursorStablePoolMaintainerRig (POS: 稳定池维护世界夹具) ·
//         cursorStablePoolPolicy::isCleanFallbackTcpEvidence/MAX_TCP_FALLBACK_FAILURE_RATE (POS: 稳定池唯一四档策略真源) ·
//         cursorStablePoolRetireCore::INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS/splitConfirmedRetirePlans (POS: 在位淘汰纯决策)
// [OUTPUT] 随机化全链路属性不变量测试（200 固定 seed，覆盖冷建池、死席补位、漂移池收敛、TOCTOU 并发与 disconnect diag 90s 闭环）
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
  countUdpPoolMembers,
  CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT,
  CURSOR_STABLE_POOL_SIZE,
  injectCursorStablePool,
  MAX_UDP_POOL_SEATS,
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
import { isCleanFallbackTcpEvidence } from './cursorStablePoolPolicy'
import {
  INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS,
  splitConfirmedRetirePlans
} from './cursorStablePoolRetireCore'
import { markEvictionReload } from './cursorStablePoolState'
import { forSeeds, forSeedsAsync, type Random } from './seededProperty'

const DAY = 24 * 60 * 60_000
const NOW = Date.parse('2026-12-29T08:00:00.000Z')

interface SyntheticWorldSpec {
  readonly entries: PoolCatalogEntry[]
  readonly ranked: string[]
  readonly evidence: Map<string, NodeEvidence>
  readonly failing: Set<string>
  readonly slowDelays: Map<string, number>
  readonly openCircuitHosts: Set<string>
}

function buildRandomCatalog(rand: Random): SyntheticWorldSpec {
  const entries: PoolCatalogEntry[] = []
  const evidence = new Map<string, NodeEvidence>()
  const failing = new Set<string>()
  const slowDelays = new Map<string, number>()
  const openCircuitHosts = new Set<string>()
  const addNode = (
    name: string,
    host: string,
    proto: 'trojan' | 'anytls' | 'vmess' | 'hysteria2',
    ev?: NodeEvidence
  ): void => {
    entries.push(entry(name, host, proto))
    if (ev) evidence.set(name, ev)
    if (rand.chance(0.22)) failing.add(name)
    else if (rand.chance(0.15)) slowDelays.set(name, 950)
  }

  const nPrimaryTcp = rand.int(0, 8)
  const nFallbackTcp = rand.int(0, 8)
  const nDegradedTcp = rand.int(0, 5)
  const nUdp = rand.int(0, 10)
  const nBad = rand.int(0, 4)

  for (let i = 0; i < nPrimaryTcp; i += 1) {
    const proto = i % 2 === 0 ? 'vmess' : 'anytls'
    const ev: NodeEvidence | undefined =
      i % 3 === 0
        ? { tier: 'proven', failureRate: 0.0005, upperBound: 0.0015, attempts: 4000 }
        : i % 3 === 1
          ? { tier: 'unknown', failureRate: 0, upperBound: 0.004, attempts: 1200 }
          : undefined
    addNode(`PTCP-${i}`, `pt${i}.d${i % 6}.net`, proto, ev)
  }
  for (let i = 0; i < nFallbackTcp; i += 1) {
    const rate = 0.005 + rand.next() * 0.04
    addNode(`FTCP-${i}`, `ft${i}.f${i % 6}.net`, 'vmess', {
      tier: 'unknown',
      failureRate: rate,
      upperBound: rate + 0.015,
      attempts: 400,
      failureEvents: 5,
      evictions72h: 0,
      clientDisconnects72h: 0,
      outages72h: 0
    })
  }
  for (let i = 0; i < nDegradedTcp; i += 1) {
    const byOutage = i % 2 === 0
    addNode(`DTCP-${i}`, `dt${i}.g${i % 5}.net`, 'trojan', {
      tier: 'unknown',
      failureRate: byOutage ? 0.01 : 0.08 + rand.next() * 0.1,
      upperBound: 0.15,
      attempts: 300,
      failureEvents: 4,
      evictions72h: 0,
      clientDisconnects72h: 0,
      outages72h: byOutage ? 1 : 0
    })
  }
  for (let i = 0; i < nUdp; i += 1) {
    addNode(`UDP-${i}`, `u${i}.u${i % 6}.net`, 'hysteria2')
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
    addNode('PTCP-fallback', 'pt0.solo.net', 'anytls')
  }
  if (rand.chance(0.25) && entries.length > 2) {
    if (rand.chance(0.5)) {
      // 对抗模式：整批 Tier-1 primaryTcp 入口同时 5m 短路熔断，验证空池仍先选健康 Tier 2/3 而绝不抢跑熔断入口
      for (const e of entries) {
        if (e.candidate.name.startsWith('PTCP-')) {
          openCircuitHosts.add(String(e.record.server))
        }
      }
    } else {
      const host = String(rand.pick(entries).record.server)
      openCircuitHosts.add(host)
    }
  }

  // 刻意把 UDP 与劣化 Bucket 3 混排在前列，逼真还原实盘「未测 UDP 在 Bucket 2 排在老牌 TCP 前面」的最坏输入序
  const ranked = entries.map((e) => e.candidate.name)
  for (let i = ranked.length - 1; i > 0; i -= 1) {
    const j = rand.int(0, i)
    const tmp = ranked[i]
    ranked[i] = ranked[j]
    ranked[j] = tmp
  }
  return { entries, ranked, evidence, failing, slowDelays, openCircuitHosts }
}

describe('Cursor stable pool 200-seed randomized property invariants', () => {
  it('Property 1 (200 seeds): cold fill & partial refill enforce strict TCP-first SSOT, zero bad admission, zero non-empty degraded Bucket-3 pollution, and tail UDP ordering', async () => {
    await forSeedsAsync(200, async (rand) => {
      const spec = buildRandomCatalog(rand)
      const catalog = catalogOf(...spec.entries)
      const byName = new Map(spec.entries.map((e) => [e.candidate.name, e.candidate]))
      const world = worldOf({
        catalog,
        ranked: spec.ranked,
        evidence: spec.evidence,
        failing: spec.failing,
        slowDelays: spec.slowDelays,
        openCircuitHosts: spec.openCircuitHosts
      })

      await run(world)
      const finalMembers = membersOf(world)
      const isCleanTcp = (name: string): boolean => {
        const c = byName.get(name)
        const ev = spec.evidence.get(name)
        return (
          c !== undefined &&
          c.transport !== 'udp' &&
          ev?.tier !== 'bad' &&
          (isHealthyReplacementEvidence(ev) || isCleanFallbackTcpEvidence(ev))
        )
      }
      const isDegradedBucket3 = (name: string): boolean => {
        const c = byName.get(name)
        const ev = spec.evidence.get(name)
        if (!c || ev?.tier === 'bad') return false
        return c.transport !== 'udp'
          ? !isHealthyReplacementEvidence(ev) && !isCleanFallbackTcpEvidence(ev)
          : !isHealthyReplacementEvidence(ev)
      }

      // 铁律 1：绝不准入任何 bad 节点
      for (const m of finalMembers) {
        assert.notEqual(spec.evidence.get(m)?.tier, 'bad', `admitted bad node ${m}`)
      }

      // 铁律 2：只要存在任意通过探活且未熔断的干净 TCP 或干净 UDP，绝不把劣化 Bucket 3 放进池内；且空池存在未熔断健康候选时，第 1 席绝不抢跑熔断入口
      const anyCleanPassing = spec.entries.some((e) => {
        const name = e.candidate.name
        const ev = spec.evidence.get(name)
        if (ev?.tier === 'bad' || spec.failing.has(name)) return false
        if (spec.openCircuitHosts.has(String(e.record.server))) return false
        return e.candidate.transport !== 'udp'
          ? isHealthyReplacementEvidence(ev) || isCleanFallbackTcpEvidence(ev)
          : isHealthyReplacementEvidence(ev)
      })
      if (anyCleanPassing) {
        for (const m of finalMembers) {
          assert.equal(isDegradedBucket3(m), false, `degraded Bucket-3 ${m} leaked when clean node existed`)
          const srv = String(spec.entries.find((e) => e.candidate.name === m)?.record.server ?? '')
          assert.equal(
            spec.openCircuitHosts.has(srv),
            false,
            `circuit-open host ${m} (${srv}) leaked when healthy non-circuit candidate existed`
          )
        }
      }

      // 铁律 3：若可测且未熔断的健康干净 TCP 不少于 5 个（在预算内），最终池必然 ≥ 5 TCP 且 ≤ 1 UDP，且注入后所有 UDP 严格位于每组末尾
      const availableCleanTcp = spec.entries.filter((e) => {
        const name = e.candidate.name
        return (
          isCleanTcp(name) &&
          !spec.failing.has(name) &&
          !spec.openCircuitHosts.has(String(e.record.server))
        )
      })
      const failingCleanTcp = spec.entries.filter(
        (e) => isCleanTcp(e.candidate.name) && spec.failing.has(e.candidate.name)
      )
      if (
        availableCleanTcp.length >= CURSOR_STABLE_POOL_SIZE - MAX_UDP_POOL_SEATS &&
        failingCleanTcp.length <= CURSOR_POOL_MAX_NON_UDP_PROBES_PER_SEAT - 6
      ) {
        const udpMembers = finalMembers.filter((m) => byName.get(m)?.transport === 'udp')
        const tcpMembers = finalMembers.filter((m) => byName.get(m)?.transport !== 'udp')
        assert.ok(
          tcpMembers.length >= 5,
          `expected >=5 TCP when ${availableCleanTcp.length} clean TCP available, got ${tcpMembers.length} (${finalMembers.join(',')})`
        )
        assert.ok(udpMembers.length <= MAX_UDP_POOL_SEATS, `expected <=1 UDP, got ${udpMembers.length}`)
      }

      // 铁律 4：无论池里最终有几个 TCP 与几个 UDP，注入三组后每组中所有 UDP 永远位于末尾（至少当 TCP >= 3 时，前 3 位全 TCP）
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
        const tcpCount = finalMembers.filter((m) => byName.get(m)?.transport !== 'udp').length
        if (tcpCount >= CURSOR_DEDICATED_GROUP_NAMES.length) {
          for (const g of groups) {
            const firstUdpIdx = g.proxies.findIndex(
              (p) => byName.get(originalNodeNameOf(p) ?? '')?.transport === 'udp'
            )
            if (firstUdpIdx !== -1) {
              assert.ok(firstUdpIdx >= tcpCount, `group ${g.name} placed UDP at ${firstUdpIdx} before TCP`)
            }
          }
        }
      }
    })
  })

  it('Property 2 (200 seeds): drifted multi-UDP / multi-bad pools never evict active protected seats, preserve UDP cap under TOCTOU flips, and converge monotonically to >=5 TCP + 3/3 distinct TCP groups', async () => {
    await forSeedsAsync(200, async (rand) => {
      const tcpEntries = Array.from({ length: rand.int(5, 9) }, (_, i) =>
        entry(`TCP-${i}`, `t${i}.dom${i}.net`, i % 2 === 0 ? 'vmess' : 'anytls')
      )
      const udpEntries = Array.from({ length: 6 }, (_, i) =>
        entry(`UDP-${i}`, `u${i}.udom${i}.net`, 'hysteria2')
      )
      const degradedB3 = entry('BAD-B3', 'b3.bad.net', 'trojan')
      const allEntries = [...tcpEntries, ...udpEntries, degradedB3]
      const byName = new Map(allEntries.map((e) => [e.candidate.name, e.candidate]))
      const evidence = new Map<string, NodeEvidence>([
        [
          'BAD-B3',
          {
            tier: 'unknown',
            failureRate: 0.12,
            upperBound: 0.18,
            attempts: 200,
            failureEvents: 8,
            outages72h: 1
          }
        ]
      ])
      // 随机将一半 TCP 设为 Bucket 3 干净老牌（0 72h 实损/宕机，<= 4% 失败率）
      for (const e of tcpEntries) {
        if (rand.chance(0.5)) {
          evidence.set(e.candidate.name, {
            tier: 'unknown',
            failureRate: 0.01 + rand.next() * 0.03,
            upperBound: 0.05,
            attempts: 600,
            failureEvents: 6,
            evictions72h: 0,
            clientDisconnects72h: 0,
            outages72h: 0
          })
        }
      }

      // 构造极端漂移初始池（0..2 TCP + 4..6 UDP）
      const initTcpCount = rand.int(0, 2)
      const initMembers = [
        ...tcpEntries.slice(0, initTcpCount).map((e) => e.candidate.name),
        ...udpEntries.slice(0, CURSOR_STABLE_POOL_SIZE - initTcpCount).map((e) => e.candidate.name)
      ]
      const groupPins: Record<string, string> = {
        [CURSOR_DEDICATED_GROUP_NAMES[0]]: poolNodeNameOf(initMembers[0]),
        [CURSOR_DEDICATED_GROUP_NAMES[1]]: poolNodeNameOf(initMembers[1]),
        [CURSOR_DEDICATED_GROUP_NAMES[2]]: poolNodeNameOf(initMembers[2])
      }
      const flipVictim = rand.chance(0.35) ? initMembers[3] : undefined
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
        ranked: ['BAD-B3', ...udpEntries.map((e) => e.candidate.name), ...tcpEntries.map((e) => e.candidate.name)],
        stored: markEvictionReload(poolOf(initMembers), START),
        nowMs: START + INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS + 1_000,
        livenessProbe: livenessOf(Object.fromEntries(initMembers.map((m) => [m, true]))),
        evidence,
        protectedMembers: currentProtected
      })

      // Tick 1：绝不淘汰受保护成员（含 TOCTOU 临时变活跃者）、绝不准入 BAD-B3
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
      assert.equal(after1.includes('BAD-B3'), false, 'degraded Bucket-3 leaked during convergence')

      // Pin 无损迁移（UDP -> 新入池的空闲 TCP）
      const snaps: GroupPinSnapshot[] = CURSOR_DEDICATED_GROUP_NAMES.map((group) => ({
        group,
        fixed: groupPins[group],
        all: after1.map(poolNodeNameOf)
      }))
      const moves = planCursorPoolPinDedup(snaps, () => true, evidence, {
        isUdp: (poolNode) => byName.get(originalNodeNameOf(poolNode) ?? '')?.transport === 'udp'
      })
      for (const m of moves) {
        groupPins[m.group] = m.to
      }

      // Tick 2 & 3（1h 步进，无 TOCTOU 干扰）必须单调收敛至 <= 1 UDP 且 3/3 组全在互异 TCP 上
      world.protectedMembers = () =>
        new Set<string>(
          Object.values(groupPins).flatMap((p) => {
            const orig = originalNodeNameOf(p)
            return orig ? [orig] : []
          })
        )
      for (let tick = 0; tick < 2; tick += 1) {
        world.nowMs += INCUMBENT_EMERGENCY_RELOAD_COOLDOWN_MS + 1_000
        world.livenessProbe = livenessOf(Object.fromEntries(membersOf(world).map((m) => [m, true])))
        await run(world)
        const s: GroupPinSnapshot[] = CURSOR_DEDICATED_GROUP_NAMES.map((group) => ({
          group,
          fixed: groupPins[group],
          all: membersOf(world).map(poolNodeNameOf)
        }))
        for (const m of planCursorPoolPinDedup(s, () => true, evidence, {
          isUdp: (poolNode) => byName.get(originalNodeNameOf(poolNode) ?? '')?.transport === 'udp'
        })) {
          groupPins[m.group] = m.to
        }
      }

      const finalPool = membersOf(world)
      const finalUdp = countUdpPoolMembers(finalPool.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : [])))
      assert.ok(finalUdp <= MAX_UDP_POOL_SEATS, `did not converge to <=1 UDP: got ${finalUdp}`)
      assert.equal(new Set(Object.values(groupPins)).size, 3, '3/3 groups must occupy distinct seats')
      for (const pin of Object.values(groupPins)) {
        assert.notEqual(
          byName.get(originalNodeNameOf(pin) ?? '')?.transport,
          'udp',
          `group remained on UDP ${pin} despite >=5 TCP seats`
        )
      }

      // 验证 splitConfirmedRetirePlans 在随机并发跳过 UDP 退席时严守 UDP 上限
      const split = splitConfirmedRetirePlans(
        [
          {
            target: {
              name: udpEntries[0].candidate.name,
              reason: 'degraded',
              tier: 'bad',
              evictions24h: 2,
              evictions72h: 2,
              clientDisconnects24h: 0,
              clientDisconnects72h: 0
            },
            replacement: tcpEntries[0].candidate.name,
            detail: 'tcp'
          },
          {
            target: {
              name: tcpEntries[1].candidate.name,
              reason: 'degraded',
              tier: 'bad',
              evictions24h: 2,
              evictions72h: 2,
              clientDisconnects24h: 0,
              clientDisconnects72h: 0
            },
            replacement: udpEntries[1].candidate.name,
            detail: 'udp',
            usedUdpFallback: true
          }
        ],
        new Set([udpEntries[0].candidate.name]),
        {
          state: poolOf([
            udpEntries[0].candidate.name,
            tcpEntries[1].candidate.name,
            tcpEntries[2].candidate.name,
            tcpEntries[3].candidate.name,
            tcpEntries[4].candidate.name,
            tcpEntries[0].candidate.name
          ]),
          candidateByName: byName
        }
      )
      assert.deepEqual(split.confirmed, [])
      assert.equal(split.deferred.some((d) => d.deferReason === 'udp-cap'), true)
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
