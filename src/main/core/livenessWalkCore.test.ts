// [INPUT] livenessWalkCore::findFirstAlive (POS: 按给定顺序找第一个活着的节点的纯编排)
// [OUTPUT] 顺序即优先级（结果是顺序上的第一个存活节点而不是最先返回的）、找到即停、分批并发且批内并发不超限、全死 / 空候选的边界断言
// [POS] 存活层共用的找活节点编排的纯逻辑测试：探测用可控的假实现，不碰网络与定时器。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { findFirstAlive } from './livenessWalkCore'

const NAMES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']

/** 假探测：记录被测过的节点，并发数峰值，存活集合之外一律判死。 */
function fakeProbe(alive: readonly string[], latencyOf: (name: string) => number = () => 0) {
  const tested: string[] = []
  let inFlight = 0
  let peakInFlight = 0
  const isAlive = async (name: string): Promise<boolean> => {
    tested.push(name)
    inFlight += 1
    peakInFlight = Math.max(peakInFlight, inFlight)
    await delay(latencyOf(name))
    inFlight -= 1
    return alive.includes(name)
  }
  return { isAlive, tested, peak: () => peakInFlight }
}

describe('findFirstAlive', () => {
  it('returns the first alive node in candidate order, not the first one to answer', async () => {
    // b 比 c 慢得多：如果按「先返回者」取，会错选 c，而 b 才是顺序上更优先的。
    const probe = fakeProbe(['b', 'c'], (name) => (name === 'b' ? 20 : 0))

    const walk = await findFirstAlive(NAMES, probe.isAlive, 4)

    assert.equal(walk.alive, 'b')
  })

  it('stops after the batch that contains an alive node', async () => {
    const probe = fakeProbe(['b'])

    const walk = await findFirstAlive(NAMES, probe.isAlive, 4)

    assert.deepEqual(probe.tested, ['a', 'b', 'c', 'd'])
    assert.equal(walk.tested, 4)
  })

  it('reports every dead node it tested, including those after the alive one in the same batch', async () => {
    const probe = fakeProbe(['b'])

    const walk = await findFirstAlive(NAMES, probe.isAlive, 4)

    assert.deepEqual(walk.dead, ['a', 'c', 'd'])
  })

  it('walks batch after batch past dead nodes until it finds an alive one', async () => {
    const probe = fakeProbe(['f'])

    const walk = await findFirstAlive(NAMES, probe.isAlive, 4)

    assert.equal(walk.alive, 'f')
    assert.deepEqual(walk.dead, ['a', 'b', 'c', 'd', 'e', 'g', 'h'])
    assert.equal(walk.tested, 8)
  })

  it('returns no alive node when every candidate is dead', async () => {
    const probe = fakeProbe([])

    const walk = await findFirstAlive(NAMES, probe.isAlive, 4)

    assert.equal(walk.alive, undefined)
    assert.deepEqual(walk.dead, NAMES)
    assert.equal(walk.tested, NAMES.length)
  })

  it('handles an empty candidate list without probing', async () => {
    const probe = fakeProbe(['a'])

    const walk = await findFirstAlive([], probe.isAlive, 4)

    assert.deepEqual(walk, { alive: undefined, dead: [], tested: 0 })
    assert.deepEqual(probe.tested, [])
  })

  it('never has more probes in flight than the concurrency', async () => {
    const probe = fakeProbe([], () => 2)

    await findFirstAlive(NAMES, probe.isAlive, 3)

    assert.equal(probe.peak(), 3)
  })

  it('probes one node at a time when the concurrency is below one', async () => {
    const probe = fakeProbe(['c'])

    const walk = await findFirstAlive(NAMES, probe.isAlive, 0)

    assert.equal(walk.alive, 'c')
    assert.deepEqual(probe.tested, ['a', 'b', 'c'])
    assert.equal(probe.peak(), 1)
  })
})
