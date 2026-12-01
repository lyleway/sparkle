// [INPUT] ownedPins（被测，读写内核的动作用替身注入）
// [OUTPUT] 自有固定的归属与到期释放的断言：认得自己的固定、到期只在固定仍是自己时交还、改选取消旧释放、失败保留归属并重试
// [POS] 固定的生命周期是「谁做的谁交还」：用户的固定不动，自己的固定不能泄漏成永久固定。
// 故障转移引擎与 gemini 轮换都经它管固定，各自的行为测试覆盖接线，这里钉死它本身的规则。

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { flush } from './groupFailoverEngineHarness'
import { createOwnedPins } from './ownedPins'

const GROUP = 'gemini专用'
const HOLD_MS = 600_000

interface Scheduled {
  task: () => void
  delayMs: number
  cancelled: boolean
}

function createRig() {
  const state = {
    fixed: undefined as string | undefined,
    loadFailure: undefined as Error | undefined,
    unpinFailure: undefined as Error | undefined
  }
  const unpins: string[] = []
  const logs: string[] = []
  const scheduled: Scheduled[] = []
  const pins = createOwnedPins({
    loadFixed: async () => {
      if (state.loadFailure) {
        throw state.loadFailure
      }
      return state.fixed
    },
    unpin: async () => {
      if (state.unpinFailure) {
        throw state.unpinFailure
      }
      unpins.push(state.fixed ?? '')
      state.fixed = undefined
    },
    schedule: (task, delayMs) => {
      const entry: Scheduled = { task, delayMs, cancelled: false }
      scheduled.push(entry)
      return () => {
        entry.cancelled = true
      }
    },
    enqueue: (task) => task(),
    log: async (line) => {
      logs.push(line)
    },
    logTag: '[Test]',
    holdMs: HOLD_MS
  })
  return { state, pins, unpins, logs, scheduled }
}

describe('ownedPins', () => {
  it('knows which pin it made, and nothing else', () => {
    const rig = createRig()

    assert.equal(rig.pins.ownerOf(GROUP), undefined)
    rig.pins.hold(GROUP, 'n1')

    assert.equal(rig.pins.ownerOf(GROUP), 'n1')
    assert.equal(rig.pins.ownerOf('another group'), undefined)
  })

  it('schedules the release for the hold period', () => {
    const rig = createRig()
    rig.pins.hold(GROUP, 'n1')

    assert.equal(rig.scheduled.length, 1)
    assert.equal(rig.scheduled[0].delayMs, HOLD_MS)
  })

  it('hands the group back when the hold is over and the pin is still its own', async () => {
    const rig = createRig()
    rig.state.fixed = 'n1'
    rig.pins.hold(GROUP, 'n1')

    rig.scheduled[0].task()
    await flush()

    assert.deepEqual(rig.unpins, ['n1'])
    assert.equal(rig.pins.ownerOf(GROUP), undefined)
    assert.deepEqual(rig.logs, [`[Test]: released group=${GROUP} node=n1\n`])
  })

  it('leaves a pin alone that someone else changed meanwhile, and stops owning it', async () => {
    const rig = createRig()
    rig.state.fixed = 'someone-else'
    rig.pins.hold(GROUP, 'n1')

    rig.scheduled[0].task()
    await flush()

    assert.deepEqual(rig.unpins, [])
    assert.equal(rig.pins.ownerOf(GROUP), undefined)
    assert.deepEqual(rig.logs, [])
  })

  it('stops owning a pin the kernel dropped by itself', async () => {
    const rig = createRig()
    rig.pins.hold(GROUP, 'n1')

    rig.scheduled[0].task()
    await flush()

    assert.deepEqual(rig.unpins, [])
    assert.equal(rig.pins.ownerOf(GROUP), undefined)
  })

  it('cancels the previous release when the group is pinned again', async () => {
    const rig = createRig()
    rig.pins.hold(GROUP, 'n1')
    rig.pins.hold(GROUP, 'n2')

    assert.equal(rig.scheduled[0].cancelled, true)
    assert.equal(rig.scheduled[1].cancelled, false)
    assert.equal(rig.pins.ownerOf(GROUP), 'n2')
  })

  it('ignores a stale release of a pin that was replaced', async () => {
    const rig = createRig()
    rig.state.fixed = 'n2'
    rig.pins.hold(GROUP, 'n1')
    rig.pins.hold(GROUP, 'n2')

    rig.scheduled[0].task()
    await flush()

    assert.deepEqual(rig.unpins, [], 'n1’s timer must not unpin the fresh pin on n2')
    assert.equal(rig.pins.ownerOf(GROUP), 'n2')
  })

  it('keeps the claim and tries again after another hold when the kernel cannot be read', async () => {
    const rig = createRig()
    rig.state.fixed = 'n1'
    rig.pins.hold(GROUP, 'n1')
    rig.state.loadFailure = new Error('controller down')

    rig.scheduled[0].task()
    await flush()

    assert.equal(rig.pins.ownerOf(GROUP), 'n1')
    assert.equal(rig.scheduled.length, 2)
    assert.equal(rig.scheduled[1].delayMs, HOLD_MS)
    assert.match(rig.logs.join(''), /release failed group=gemini专用 err=controller down/)

    rig.state.loadFailure = undefined
    rig.scheduled[1].task()
    await flush()
    assert.deepEqual(rig.unpins, ['n1'])
    assert.equal(rig.pins.ownerOf(GROUP), undefined)
  })

  it('keeps the claim and retries when unpinning fails', async () => {
    const rig = createRig()
    rig.state.fixed = 'n1'
    rig.pins.hold(GROUP, 'n1')
    rig.state.unpinFailure = new Error('socket closed')

    rig.scheduled[0].task()
    await flush()
    assert.equal(rig.pins.ownerOf(GROUP), 'n1')

    rig.state.unpinFailure = undefined
    rig.scheduled[1].task()
    await flush()
    assert.deepEqual(rig.unpins, ['n1'])
  })

  it('runs the release through the shared queue', async () => {
    const queued: Array<() => Promise<void>> = []
    const pins = createOwnedPins({
      loadFixed: async () => 'n1',
      unpin: async () => undefined,
      schedule: (task) => {
        queued.push(async () => task())
        return () => undefined
      },
      enqueue: async (task) => {
        queued.push(task)
      },
      log: async () => undefined,
      logTag: '[Test]',
      holdMs: HOLD_MS
    })
    pins.hold(GROUP, 'n1')

    await queued[0]()
    assert.equal(queued.length, 2, 'the due release is handed to the queue, not run inline')
  })
})
