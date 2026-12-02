// [INPUT] sparkleAgyLivenessCore（候选顺序 / provider 归属）· mihomoProxyDelayCore::ProviderLeafListing · proxyNodeFingerprintCore::computeProxyNodeFingerprint · sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID · sparkleAgyReputation::AGY_REJECTION_MEMORY_MS
// [OUTPUT] agy 存活守卫纯规则的断言：候选上限、候选顺序与排除、拨测通道归属
// [POS] 守卫规则的纯函数层：不碰定时器、不碰网络。守卫的行为见 sparkleAgyLiveness.test.ts，共用规则见 dedicatedLivenessCore.test.ts。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ProviderLeafListing } from './mihomoProxyDelayCore'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import {
  AGY_LIVENESS_CANDIDATE_LIMIT,
  createLeafProviderResolver,
  pickLivenessCandidates,
  type LivenessCandidateInput
} from './sparkleAgyLivenessCore'
import {
  AGY_NODE_PROVIDER_ID,
  type AgyNodeProbeRecord,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'
import { AGY_REJECTION_MEMORY_MS } from './sparkleAgyReputation'

const NOW = 1_700_000_000_000

const node = (name: string): AgyProxyRecord => ({
  name,
  type: 'ss',
  server: `${name}.example.com`,
  port: 443
})
const fingerprint = (name: string): string => computeProxyNodeFingerprint(node(name))

const record = (usable: boolean): AgyNodeProbeRecord => ({ usable, rttMs: 100, checkedAt: NOW })

function pick(names: readonly string[], overrides: Partial<LivenessCandidateInput> = {}): string[] {
  return pickLivenessCandidates({
    proxies: names.map(node),
    regionPriority: ['日本', '台湾'],
    cache: new Map(),
    rejections: new Map(),
    excluded: () => false,
    nowMs: NOW,
    ...overrides
  })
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
