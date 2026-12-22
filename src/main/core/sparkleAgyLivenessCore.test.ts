// [INPUT] sparkleAgyLivenessCore（候选顺序 / provider 归属）· mihomoProxyDelayCore::ProviderLeafListing · proxyNodeFingerprintCore::computeProxyNodeFingerprint · sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID · sparkleAgyReputation::AGY_PROOF_MEMORY_MS/AGY_REJECTION_MEMORY_MS
// [OUTPUT] agy 存活守卫纯规则的断言：候选上限、被放行过的优先、候选顺序与排除、最后手段的落点、拨测通道归属
// [POS] 守卫规则的纯函数层：不碰定时器、不碰网络。守卫的行为见 sparkleAgyLiveness.test.ts，共用规则见 dedicatedLivenessCore.test.ts。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ProviderLeafListing } from './mihomoProxyDelayCore'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import {
  AGY_LIVENESS_CANDIDATE_LIMIT,
  createLeafProviderResolver,
  pickLastResort,
  pickLivenessCandidates,
  type LivenessCandidate,
  type LivenessCandidateInput
} from './sparkleAgyLivenessCore'
import {
  AGY_NODE_PROVIDER_ID,
  type AgyNodeProbeRecord,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import { AGY_PROOF_MEMORY_MS, AGY_REJECTION_MEMORY_MS } from './sparkleAgyReputation'

const NOW = 1_700_000_000_000
const HOUR_MS = 60 * 60 * 1000

const node = (name: string): AgyProxyRecord => ({
  name,
  type: 'ss',
  server: `${name}.example.com`,
  port: 443
})
const fingerprint = (name: string): string => computeProxyNodeFingerprint(node(name))

const record = (usable: boolean): AgyNodeProbeRecord => ({ usable, rttMs: 100, checkedAt: NOW })

function pickCandidates(
  names: readonly string[],
  overrides: Partial<LivenessCandidateInput> = {}
): LivenessCandidate[] {
  return pickLivenessCandidates({
    proxies: names.map(node),
    regionPriority: ['日本', '台湾'],
    cache: new Map(),
    rejections: new Map(),
    proofs: new Map(),
    attempted: new Map(),
    excluded: () => false,
    nowMs: NOW,
    ...overrides
  })
}

function pick(names: readonly string[], overrides: Partial<LivenessCandidateInput> = {}): string[] {
  return pickCandidates(names, overrides).map(({ name }) => name)
}

describe('存活守卫的参数', () => {
  it('钉死候选上限：改动要连同文档一起改', () => {
    // 其余用例按符号引用它，改值时它们仍会通过：数值本身必须由这里钉住。
    assert.equal(AGY_LIVENESS_CANDIDATE_LIMIT, 12)
  })
})

describe('pickLivenessCandidates', () => {
  it('没有任何验证记录时按地区优先级排', () => {
    assert.deepEqual(pick(['美国-1', '台湾-1', '日本-1', '台湾-2']), [
      '日本-1',
      '台湾-1',
      '台湾-2',
      '美国-1'
    ])
  })

  it('已通过真实 agy 请求的排在没测过的前面，两组各自再按地区排', () => {
    const cache = new Map([
      [fingerprint('美国-1'), record(true)],
      [fingerprint('台湾-2'), record(true)]
    ])

    assert.deepEqual(pick(['美国-1', '台湾-1', '日本-1', '台湾-2'], { cache }), [
      '台湾-2',
      '美国-1',
      '日本-1',
      '台湾-1'
    ])
  })

  it('只有实战台账记着放行的节点同样排在没测过的前面，与缓存里的放行一起算一组', () => {
    const cache = new Map([[fingerprint('美国-1'), record(true)]])
    const proofs = new Map([['台湾-2', NOW - 60_000]])

    assert.deepEqual(pickCandidates(['美国-1', '台湾-1', '日本-1', '台湾-2'], { cache, proofs }), [
      { name: '台湾-2', proven: true },
      { name: '美国-1', proven: true },
      { name: '日本-1', proven: false },
      { name: '台湾-1', proven: false }
    ])
  })

  it('台账的放行过了有效期就不算放行', () => {
    const proofs = new Map([
      ['台湾-1', NOW - AGY_PROOF_MEMORY_MS],
      ['台湾-2', NOW - AGY_PROOF_MEMORY_MS + 1]
    ])

    assert.deepEqual(pickCandidates(['台湾-1', '台湾-2'], { proofs }), [
      { name: '台湾-2', proven: true },
      { name: '台湾-1', proven: false }
    ])
  })

  it('刚被判不可用的节点即使台账里有放行也不当候选：被拒证据优先', () => {
    const proofs = new Map([['台湾-1', NOW - HOUR_MS]])
    const rejections = new Map([['台湾-1', NOW - 60_000]])

    assert.deepEqual(pick(['台湾-1', '台湾-2'], { proofs, rejections }), ['台湾-2'])
  })

  it('刚试过的节点排到没被放行的那一组的后面，守卫每次触发都往前推进', () => {
    const attempted = new Map([[fingerprint('日本-1'), NOW - 60_000]])

    assert.deepEqual(pick(['日本-1', '日本-2', '台湾-1'], { attempted }), [
      '日本-2',
      '台湾-1',
      '日本-1'
    ])
  })

  it('被放行过的候选占满上限时，没被放行过的不再入列', () => {
    const names = Array.from({ length: 14 }, (_, index) => `台湾-${index + 1}`)
    const proofs = new Map(names.map((name) => [name, NOW - 60_000]))

    const candidates = pickCandidates([...names, '日本-1'], { proofs })

    assert.equal(candidates.length, AGY_LIVENESS_CANDIDATE_LIMIT)
    assert.ok(candidates.every(({ proven }) => proven))
  })

  it('没被放行过的只填满被放行过的剩下的名额', () => {
    const proven = ['台湾-1', '台湾-2', '台湾-3']
    const unproven = Array.from({ length: 20 }, (_, index) => `日本-${index + 1}`)
    const proofs = new Map(proven.map((name) => [name, NOW - 60_000]))

    const candidates = pickCandidates([...unproven, ...proven], { proofs })

    assert.equal(candidates.length, AGY_LIVENESS_CANDIDATE_LIMIT)
    assert.deepEqual(
      candidates.filter(({ proven: flag }) => flag).map(({ name }) => name),
      proven
    )
  })

  it('排除调用方点名的节点（正在被怀疑的出口、被隔离的出口）', () => {
    assert.deepEqual(
      pick(['日本-1', '台湾-1', '台湾-2'], { excluded: (name) => name === '日本-1' }),
      ['台湾-1', '台湾-2']
    )
  })

  it('不当候选：缓存里判了不可用的、被拒证据里的', () => {
    const cache = new Map([[fingerprint('日本-1'), record(false)]])
    const rejections = new Map([['台湾-1', NOW]])

    assert.deepEqual(pick(['日本-1', '台湾-1', '台湾-2'], { cache, rejections }), ['台湾-2'])
  })

  it('被拒证据按节点名认：机场轮换了入口域名，被拒的线路仍不当候选', () => {
    const rotated = { ...node('台湾-1'), server: 'rotated.example.com' }
    const rejections = new Map([['台湾-1', NOW]])

    assert.notEqual(computeProxyNodeFingerprint(rotated), fingerprint('台湾-1'))
    assert.deepEqual(pick([], { proxies: [rotated, node('台湾-2')], rejections }), ['台湾-2'])
  })

  it('被拒证据在有效期之外就不再排除', () => {
    const rejections = new Map([['台湾-1', NOW - AGY_REJECTION_MEMORY_MS]])

    assert.deepEqual(pick(['台湾-1', '台湾-2'], { rejections }), ['台湾-1', '台湾-2'])
  })

  it('香港不在 agy 可用地区内，不当候选；重名只留一个', () => {
    assert.deepEqual(pick(['香港-1', '台湾-1', '台湾-1']), ['台湾-1'])
  })

  it('一次最多给出上限个候选，按顺位截断', () => {
    const names = Array.from({ length: 20 }, (_, index) => `台湾-${index + 1}`)

    const candidates = pick(names)

    assert.equal(candidates.length, AGY_LIVENESS_CANDIDATE_LIMIT)
    assert.deepEqual(candidates, names.slice(0, AGY_LIVENESS_CANDIDATE_LIMIT))
  })

  it('没有候选时给空列表', () => {
    assert.deepEqual(pick([]), [])
    assert.deepEqual(pick(['台湾-1'], { excluded: () => true }), [])
  })

  it('全系统传输层劣化节点（outageBad/5m 熔断）即使曾放行也降级到健康候选之后，仅小池全员耗尽时兜底', () => {
    const cache = new Map([
      [fingerprint('日本-02'), record(true)],
      [fingerprint('台湾-1'), record(true)]
    ])
    const degraded = new Set(['日本-02'])

    // 健康已放行（台湾-1）> 健康未放行（日本-1）> 传输劣化已放行（日本-02）
    assert.deepEqual(
      pickCandidates(['日本-02', '日本-1', '台湾-1'], {
        cache,
        transportDegraded: degraded
      }),
      [
        { name: '台湾-1', proven: true },
        { name: '日本-1', proven: false },
        { name: '日本-02', proven: true }
      ]
    )

    // 极小池仅剩传输劣化节点时仍保留为最后兜底，不饿死
    assert.deepEqual(
      pickCandidates(['日本-02'], {
        cache,
        transportDegraded: degraded
      }),
      [{ name: '日本-02', proven: true }]
    )
  })
})

describe('pickLastResort', () => {
  const reachable = ['台湾-1', '台湾-2', '台湾-3'].map(node)
  const pickName = (tried: readonly string[]): string | undefined =>
    pickLastResort(reachable, (proxy) => tried.includes(String(proxy.name)))?.name as
      | string
      | undefined

  it('谁也没被试过：按候选顺序取第一个', () => {
    assert.equal(pickName([]), '台湾-1')
  })

  it('试过却没结论的排在没试过的后面：它们多半有毛病', () => {
    assert.equal(pickName(['台湾-1', '台湾-2']), '台湾-3')
    assert.equal(pickName(['台湾-1']), '台湾-2')
  })

  it('全都试过且没结论：别无选择，仍取顺序上第一个', () => {
    assert.equal(pickName(['台湾-1', '台湾-2', '台湾-3']), '台湾-1')
  })

  it('没有连得通的节点：没有落点', () => {
    assert.equal(
      pickLastResort([], () => false),
      undefined
    )
  })
})

describe('createLeafProviderResolver', () => {
  const listing = (providers: Record<string, string[]>): ProviderLeafListing => ({
    providers: Object.fromEntries(
      Object.entries(providers).map(([id, names]) => [
        id,
        { proxies: names.map((name) => ({ name })) }
      ])
    )
  })

  const resolve = createLeafProviderResolver(
    listing({
      [AGY_NODE_PROVIDER_ID]: ['台湾-1'],
      p1: ['台湾-1', '台湾-2'],
      p2: ['日本-1']
    })
  )

  it('agy provider 里的节点经 agy provider 拨测：真实流量走的就是这份节点实例', () => {
    assert.equal(resolve('台湾-1'), AGY_NODE_PROVIDER_ID)
  })

  it('池外的节点借收录它的 provider 拨测', () => {
    assert.equal(resolve('台湾-2'), 'p1')
    assert.equal(resolve('日本-1'), 'p2')
  })

  it('哪个 provider 都没收录的节点没有拨测通道', () => {
    assert.equal(resolve('新加坡-1'), undefined)
  })

  it('读不到 provider 列表：没有任何通道', () => {
    const blind = createLeafProviderResolver(undefined)

    assert.equal(blind('台湾-1'), undefined)
  })

  it('agy provider 还没收录任何节点也不影响其它 provider', () => {
    const empty = createLeafProviderResolver(listing({ p1: ['台湾-1'] }))

    assert.equal(empty('台湾-1'), 'p1')
  })
})
