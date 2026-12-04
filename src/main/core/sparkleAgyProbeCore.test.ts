import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import { runAgyAudit, type AgyAuditOutcome } from './sparkleAgyProbeCore'
import {
  agyProxyName,
  type AgyNodeProbeRecord,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import type { AgyVerdictMemory } from './sparkleAgyReputation'

const NODES: AgyProxyRecord[] = [
  { name: '新加坡-优化2-GPT', type: 'vmess', server: 'sg.example', port: 16618 },
  { name: '美国LA-优化2-GPT', type: 'vmess', server: 'us.example', port: 16648 },
  { name: '🇯🇵 日本 02', type: 'vless', server: 'jp.example', port: 443 }
]

function outcomeOf(
  verdict: AgyAuditOutcome['verdict'],
  rttMs = 500,
  fatal = false
): AgyAuditOutcome {
  return { verdict, rttMs, fatal }
}

describe('runAgyAudit', () => {
  it('records usable and unusable verdicts by node fingerprint', async () => {
    const cache = new Map<string, AgyNodeProbeRecord>()
    const probed: string[] = []
    const verdicts = new Map<string, AgyAuditOutcome>([
      ['新加坡-优化2-GPT', outcomeOf('unusable', 210)],
      ['美国LA-优化2-GPT', outcomeOf('usable', 640)],
      ['🇯🇵 日本 02', outcomeOf('unknown', 0)]
    ])

    const result = await runAgyAudit(
      { pending: NODES, cache, budgetMs: 60_000, probeTimeoutMs: 60_000 },
      {
        now: () => 1000,
        probeNode: async (node) => {
          probed.push(node)
          return verdicts.get(node) ?? outcomeOf('unknown')
        }
      }
    )

    assert.deepEqual(probed, ['新加坡-优化2-GPT', '美国LA-优化2-GPT', '🇯🇵 日本 02'])
    assert.deepEqual(result, {
      probed: 2,
      usable: 1,
      aborted: false,
      outOfTime: false,
      fatal: false,
      usableNode: '美国LA-优化2-GPT'
    })
    assert.deepEqual(cache.get(computeProxyNodeFingerprint(NODES[0]!)), {
      usable: false,
      rttMs: 210,
      checkedAt: 1000
    })
    assert.deepEqual(cache.get(computeProxyNodeFingerprint(NODES[1]!)), {
      usable: true,
      rttMs: 640,
      checkedAt: 1000
    })
    // 无法定性的节点绝不写缓存，避免把健康节点误标成不可用。
    assert.equal(cache.has(computeProxyNodeFingerprint(NODES[2]!)), false)
  })

  it('stops on the first usable node when stopOnUsable is set', async () => {
    const cache = new Map<string, AgyNodeProbeRecord>()
    const probed: string[] = []

    const result = await runAgyAudit(
      { pending: NODES, cache, budgetMs: 60_000, probeTimeoutMs: 60_000, stopOnUsable: true },
      {
        probeNode: async (node) => {
          probed.push(node)
          return outcomeOf('usable', 320)
        }
      }
    )

    assert.deepEqual(probed, ['新加坡-优化2-GPT'])
    assert.deepEqual(result, {
      probed: 1,
      usable: 1,
      aborted: false,
      outOfTime: false,
      fatal: false,
      usableNode: '新加坡-优化2-GPT'
    })
    assert.equal(cache.size, 1)
  })

  it('keeps scanning unusable nodes until a usable one is found', async () => {
    const cache = new Map<string, AgyNodeProbeRecord>()
    const probed: string[] = []

    const result = await runAgyAudit(
      { pending: NODES, cache, budgetMs: 60_000, probeTimeoutMs: 60_000, stopOnUsable: true },
      {
        probeNode: async (node) => {
          probed.push(node)
          return node === '🇯🇵 日本 02' ? outcomeOf('usable', 900) : outcomeOf('unusable', 120)
        }
      }
    )

    assert.deepEqual(probed, ['新加坡-优化2-GPT', '美国LA-优化2-GPT', '🇯🇵 日本 02'])
    assert.deepEqual(result, {
      probed: 3,
      usable: 1,
      aborted: false,
      outOfTime: false,
      fatal: false,
      usableNode: '🇯🇵 日本 02'
    })
  })

  it('records every attempted node (including undecided timeouts) for repair progress', async () => {
    const cache = new Map<string, AgyNodeProbeRecord>()
    const attempted = new Map<string, number>()

    await runAgyAudit(
      { pending: NODES, cache, budgetMs: 60_000, probeTimeoutMs: 60_000, attempted },
      {
        now: () => 1000,
        probeNode: async (node) =>
          node === '🇯🇵 日本 02' ? outcomeOf('unknown') : outcomeOf('usable')
      }
    )

    assert.equal(attempted.get(computeProxyNodeFingerprint(NODES[0]!)), 1000)
    assert.equal(attempted.get(computeProxyNodeFingerprint(NODES[2]!)), 1000)
    // 超时仍然不写缓存（避免误判节点死亡），只是记录「试过了」。
    assert.equal(cache.has(computeProxyNodeFingerprint(NODES[2]!)), false)
  })

  it('stops the whole audit on a fatal outcome', async () => {
    const cache = new Map<string, AgyNodeProbeRecord>()
    const probed: string[] = []

    const result = await runAgyAudit(
      { pending: NODES, cache, budgetMs: 60_000, probeTimeoutMs: 60_000 },
      {
        now: () => 1000,
        probeNode: async (node) => {
          probed.push(node)
          return node === '美国LA-优化2-GPT'
            ? outcomeOf('fatal', 0, true)
            : outcomeOf('usable', 300)
        }
      }
    )

    assert.deepEqual(probed, ['新加坡-优化2-GPT', '美国LA-优化2-GPT'])
    assert.deepEqual(result, {
      probed: 1,
      usable: 1,
      aborted: true,
      outOfTime: false,
      fatal: true,
      usableNode: '新加坡-优化2-GPT'
    })
  })

  it('does not record a node as attempted when the probe itself was unavailable for it', async () => {
    const attempted = new Map<string, number>()

    const result = await runAgyAudit(
      { pending: NODES, cache: new Map(), budgetMs: 60_000, probeTimeoutMs: 60_000, attempted },
      { now: () => 1000, probeNode: async () => outcomeOf('unknown', 0, true) }
    )

    assert.equal(result.fatal, true)
    // 没被测过的节点不能被排到下一轮的后面：手段恢复后它们理应还在最前。
    assert.equal(attempted.size, 0)
  })

  it('stops when the audit budget is exhausted and keeps earlier verdicts', async () => {
    const cache = new Map<string, AgyNodeProbeRecord>()
    let clock = 0

    const result = await runAgyAudit(
      { pending: NODES, cache, budgetMs: 500, probeTimeoutMs: 60_000 },
      {
        now: () => clock,
        probeNode: async () => {
          clock += 900
          return outcomeOf('usable', 400)
        }
      }
    )

    assert.deepEqual(result, {
      probed: 1,
      usable: 1,
      aborted: true,
      outOfTime: false,
      fatal: false,
      usableNode: '新加坡-优化2-GPT'
    })
  })

  it('keeps probing while the elapsed time equals the budget and stops one millisecond past it', async () => {
    const cache = new Map<string, AgyNodeProbeRecord>()
    let clock = 0

    const result = await runAgyAudit(
      { pending: NODES, cache, budgetMs: 500, probeTimeoutMs: 60_000 },
      {
        now: () => clock,
        probeNode: async () => {
          clock += 500
          return outcomeOf('unusable')
        }
      }
    )

    // 第 2 个节点开始时恰好用掉 500ms：预算「超过」才中止，所以第 2 个还要测；第 3 个开始时已超出。
    assert.deepEqual(result, {
      probed: 2,
      usable: 0,
      aborted: true,
      outOfTime: false,
      fatal: false,
      usableNode: null
    })
  })

  it('handles an empty pending list', async () => {
    const result = await runAgyAudit(
      { pending: [], cache: new Map(), budgetMs: 1000, probeTimeoutMs: 60_000 },
      { probeNode: async () => outcomeOf('usable') }
    )
    assert.deepEqual(result, {
      probed: 0,
      usable: 0,
      aborted: false,
      outOfTime: false,
      fatal: false,
      usableNode: null
    })
  })
})

describe('runAgyAudit remembers verdicts', () => {
  const [sg, us, jp] = NODES as [AgyProxyRecord, AgyProxyRecord, AgyProxyRecord]
  const memoryOf = (
    rejections: Array<[AgyProxyRecord, number]> = [],
    proofs: Array<[AgyProxyRecord, number]> = []
  ): AgyVerdictMemory => ({
    rejections: new Map(rejections.map(([proxy, at]) => [agyProxyName(proxy), at])),
    proofs: new Map(proofs.map(([proxy, at]) => [agyProxyName(proxy), at]))
  })
  const verdictByNode = (verdicts: Record<string, AgyAuditOutcome['verdict']>) => ({
    now: () => 5000,
    probeNode: async (node: string): Promise<AgyAuditOutcome> =>
      outcomeOf(verdicts[node] ?? 'unknown')
  })
  const audit = (pending: AgyProxyRecord[], reputation: AgyVerdictMemory | undefined) =>
    ({ pending, cache: new Map(), budgetMs: 60_000, probeTimeoutMs: 60_000, reputation }) as const

  it('records unusable exits as rejections and usable exits in the ledger, with the judgement time', async () => {
    const reputation = memoryOf()

    await runAgyAudit(
      audit(NODES, reputation),
      verdictByNode({ '新加坡-优化2-GPT': 'unusable', '美国LA-优化2-GPT': 'usable' })
    )

    assert.deepEqual([...reputation.rejections], [[agyProxyName(sg), 5000]])
    assert.deepEqual([...reputation.proofs], [[agyProxyName(us), 5000]])
  })

  it('lets a later passing probe leave an earlier rejection standing, and proves the node again', async () => {
    const reputation = memoryOf([[us, 1000]])

    await runAgyAudit(audit([us], reputation), verdictByNode({ '美国LA-优化2-GPT': 'usable' }))

    assert.equal(reputation.rejections.get(agyProxyName(us)), 1000)
    assert.equal(reputation.proofs.get(agyProxyName(us)), 5000)
  })

  it('refreshes the rejection when a remembered node is judged unusable again', async () => {
    const reputation = memoryOf([[jp, 1000]])

    await runAgyAudit(audit([jp], reputation), verdictByNode({ '🇯🇵 日本 02': 'unusable' }))

    assert.equal(reputation.rejections.get(agyProxyName(jp)), 5000)
  })

  it('revokes the proof of a node that is judged unusable', async () => {
    const reputation = memoryOf([], [[sg, 1000]])

    await runAgyAudit(audit([sg], reputation), verdictByNode({ '新加坡-优化2-GPT': 'unusable' }))

    assert.equal(reputation.proofs.size, 0)
    assert.equal(reputation.rejections.get(agyProxyName(sg)), 5000)
  })

  it('does not record a node that only timed out, and keeps what it already had', async () => {
    const reputation = memoryOf([[us, 1000]], [[jp, 2000]])

    await runAgyAudit(audit(NODES, reputation), verdictByNode({}))

    assert.deepEqual([...reputation.rejections], [[agyProxyName(us), 1000]])
    assert.deepEqual([...reputation.proofs], [[agyProxyName(jp), 2000]])
  })

  it('stamps each verdict with the time it was reached, not with the time the audit started', async () => {
    const reputation = memoryOf()
    let clock = 5000

    await runAgyAudit(audit([sg, us], reputation), {
      now: () => clock,
      probeNode: async () => {
        clock += 20_000
        return outcomeOf('usable')
      }
    })

    assert.deepEqual(Object.fromEntries(reputation.proofs), {
      [agyProxyName(sg)]: 25_000,
      [agyProxyName(us)]: 45_000
    })
  })

  it('audits normally when no memory is supplied', async () => {
    const result = await runAgyAudit(
      audit([sg], undefined),
      verdictByNode({ '新加坡-优化2-GPT': 'unusable' })
    )

    assert.equal(result.probed, 1)
  })
})
