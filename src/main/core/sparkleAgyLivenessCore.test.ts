// [INPUT] sparkleAgyLivenessCore（候选顺序 / provider 归属 / 限频 / 隔离）· proxyNodeFingerprintCore::computeProxyNodeFingerprint · sparkleAgyProviderCore::AGY_NODE_PROVIDER_ID
// [OUTPUT] 存活守卫纯规则的断言：参数校准、候选顺序与排除、拨测通道归属、换出口限频、旧出口隔离
// [POS] 守卫规则的纯函数层：不碰定时器、不碰网络。守卫的行为见 sparkleAgyLiveness.test.ts。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeProxyNodeFingerprint } from './proxyNodeFingerprintCore'
import {
  AGY_LIVENESS_CANDIDATE_LIMIT,
  AGY_LIVENESS_CONCURRENCY,
  AGY_LIVENESS_COOLDOWN_MS,
  AGY_LIVENESS_PROBE_TIMEOUT_MS,
  AGY_LIVENESS_QUARANTINE_MS,
  AGY_LIVENESS_SWITCH_LIMIT,
  AGY_LIVENESS_SWITCH_WINDOW_MS,
  createLeafProviderResolver,
  createQuarantine,
  createSwitchLimiter,
  pickLivenessCandidates,
  type LivenessCandidateInput
} from './sparkleAgyLivenessCore'
import {
  AGY_NODE_PROVIDER_ID,
  type AgyNodeProbeRecord,
  type AgyProxyRecord
} from './sparkleAgyProviderCore'

const NOW = 1_700_000_000_000
const MINUTE_MS = 60_000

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
    flags: new Map(),
    excluded: () => false,
    nowMs: NOW,
    ...overrides
  })
}

describe('存活守卫的参数', () => {
  it('钉死校准值：改动要连同文档一起改', () => {
    // 其余用例都按符号引用这些常量，改值时它们仍会通过：数值本身必须由这里钉住。
    assert.deepEqual(
      {
        cooldownMs: AGY_LIVENESS_COOLDOWN_MS,
        probeTimeoutMs: AGY_LIVENESS_PROBE_TIMEOUT_MS,
        concurrency: AGY_LIVENESS_CONCURRENCY,
        candidateLimit: AGY_LIVENESS_CANDIDATE_LIMIT,
        quarantineMs: AGY_LIVENESS_QUARANTINE_MS,
        switchLimit: AGY_LIVENESS_SWITCH_LIMIT,
        switchWindowMs: AGY_LIVENESS_SWITCH_WINDOW_MS
      },
      {
        cooldownMs: 30_000,
        probeTimeoutMs: 5_000,
        concurrency: 4,
        candidateLimit: 12,
        quarantineMs: 10 * MINUTE_MS,
        switchLimit: 3,
        switchWindowMs: 30 * MINUTE_MS
      }
    )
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

  it('不当候选：缓存里判了不可用的、被拒记忆里的', () => {
    const cache = new Map([[fingerprint('日本-1'), record(false)]])
    const flags = new Map([[fingerprint('台湾-1'), NOW]])

    assert.deepEqual(pick(['日本-1', '台湾-1', '台湾-2'], { cache, flags }), ['台湾-2'])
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
  const listing = (providers: Record<string, string[]>): ControllerProxyProviders =>
    ({
      providers: Object.fromEntries(
        Object.entries(providers).map(([id, names]) => [
          id,
          { proxies: names.map((name) => ({ name })) }
        ])
      )
    }) as unknown as ControllerProxyProviders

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

describe('createSwitchLimiter', () => {
  const MINUTE_WINDOW = 30 * MINUTE_MS

  it('窗口内没换满上限就能换，换满就不能', () => {
    const limiter = createSwitchLimiter(3, MINUTE_WINDOW)

    for (let index = 0; index < 3; index++) {
      assert.equal(limiter.canSwitch(NOW + index), true)
      limiter.record(NOW + index)
    }

    assert.equal(limiter.canSwitch(NOW + 3), false)
  })

  it('窗口边缘：刚好满一个窗口的记录已经过期，差 1 毫秒还算在内', () => {
    const limiter = createSwitchLimiter(1, MINUTE_WINDOW)
    limiter.record(NOW)

    assert.equal(limiter.canSwitch(NOW + MINUTE_WINDOW - 1), false)
    assert.equal(limiter.canSwitch(NOW + MINUTE_WINDOW), true)
  })

  it('过期的记录不再占名额，名额按最早的记录逐个释放', () => {
    const limiter = createSwitchLimiter(2, MINUTE_WINDOW)
    limiter.record(NOW)
    limiter.record(NOW + 10 * MINUTE_MS)

    assert.equal(limiter.canSwitch(NOW + 20 * MINUTE_MS), false)
    assert.equal(limiter.canSwitch(NOW + MINUTE_WINDOW), true)
    limiter.record(NOW + MINUTE_WINDOW)
    assert.equal(limiter.canSwitch(NOW + MINUTE_WINDOW + 1), false)
    assert.equal(limiter.canSwitch(NOW + 40 * MINUTE_MS), true)
  })

  it('时钟回拨：「未来」的记录按已过期处理，限频不会长达回拨的幅度', () => {
    const limiter = createSwitchLimiter(1, MINUTE_WINDOW)
    limiter.record(NOW)

    assert.equal(limiter.canSwitch(NOW - 5 * MINUTE_MS), true)
  })
})

describe('createQuarantine', () => {
  const HOLD_MS = 10 * MINUTE_MS

  it('隔离期内按节点名拦住，其它节点不受影响', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)

    assert.equal(quarantine.has('台湾-1', NOW), true)
    assert.equal(quarantine.has('台湾-2', NOW), false)
  })

  it('边缘：差 1 毫秒还在隔离，满期即放行', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)

    assert.equal(quarantine.has('台湾-1', NOW + HOLD_MS - 1), true)
    assert.equal(quarantine.has('台湾-1', NOW + HOLD_MS), false)
  })

  it('再次加入会重新计时', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)
    quarantine.add('台湾-1', NOW + 8 * MINUTE_MS)

    assert.equal(quarantine.has('台湾-1', NOW + 15 * MINUTE_MS), true)
  })

  it('加入时顺手清掉已满期的旧条目，内存不随换出口次数增长', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)
    quarantine.add('台湾-2', NOW + HOLD_MS)

    assert.equal(quarantine.has('台湾-1', NOW + HOLD_MS - 1), false, '满期的条目已被清掉')
    assert.equal(quarantine.has('台湾-2', NOW + HOLD_MS), true)
  })

  it('时钟回拨：「未来」的条目按已满期处理', () => {
    const quarantine = createQuarantine(HOLD_MS)
    quarantine.add('台湾-1', NOW)

    assert.equal(quarantine.has('台湾-1', NOW - MINUTE_MS), false)
  })
})
