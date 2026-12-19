import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import {
  getSystemPowerEpoch,
  isPowerEpochStillValid,
  isSystemPowerReady,
  resetSystemPowerGuardForTests,
  startSystemPowerGuard,
  stopSystemPowerGuard,
  type SystemPowerMonitorEvent,
  type SystemPowerMonitorLike
} from './systemPowerGuard'
import {
  CLOCK_GAP_THRESHOLD_MS,
  createSystemPowerGuard,
  DARK_WAKE_SETTLE_MS,
  HEARTBEAT_INTERVAL_MS,
  ONLINE_STABILIZE_MS,
  USER_WAKE_SETTLE_MS
} from './systemPowerGuardCore'

interface Harness {
  wallMs: number
  monoMs: number
  online: boolean
  idleSec: number
  logs: string[]
  guard: ReturnType<typeof createSystemPowerGuard>
  advanceActive: (ms: number) => void
  sleepFor: (ms: number, opts?: { emitSuspend?: boolean; emitResume?: boolean }) => void
}

function createHarness(initial?: { online?: boolean; idleSec?: number }): Harness {
  const harness: Harness = {
    wallMs: 1_700_000_000_000,
    monoMs: 10_000,
    online: initial?.online ?? true,
    idleSec: initial?.idleSec ?? 0,
    logs: [],
    guard: undefined as unknown as ReturnType<typeof createSystemPowerGuard>,
    advanceActive(ms: number) {
      let remaining = ms
      while (remaining > 0) {
        const step = Math.min(HEARTBEAT_INTERVAL_MS, remaining)
        harness.wallMs += step
        harness.monoMs += step
        harness.guard.onHeartbeat()
        remaining -= step
      }
    },
    sleepFor(ms: number, opts?: { emitSuspend?: boolean; emitResume?: boolean }) {
      if (opts?.emitSuspend) {
        harness.guard.onSuspend()
      }
      // macOS 上休眠时墙钟前进、单调时钟基本停滞
      harness.wallMs += ms
      harness.idleSec += Math.floor(ms / 1000)
      if (opts?.emitResume) {
        harness.guard.onResume()
      }
    }
  }
  harness.guard = createSystemPowerGuard({
    nowWallMs: () => harness.wallMs,
    nowMonoMs: () => harness.monoMs,
    isOnline: () => harness.online,
    getIdleTimeSec: () => harness.idleSec,
    onLog: (msg) => harness.logs.push(msg)
  })
  return harness
}

describe('systemPowerGuardCore', () => {
  it('starts active and stays active on AC idle when the machine never slept', () => {
    const h = createHarness({ online: true, idleSec: 0 })
    assert.equal(h.guard.isReady(), true)
    assert.equal(h.guard.getEpoch(), 0)
    assert.equal(h.guard.isEpochValid(0), true)

    // 插电锁屏通宵挂机（不休眠）：必须始终放行后台守护
    h.guard.onLockScreen()
    h.idleSec = 7200
    h.advanceActive(60_000)
    assert.equal(h.guard.isReady(), true)
    assert.equal(h.guard.getEpoch(), 0)
    assert.equal(h.guard.snapshot().phase, 'active')
  })

  it('settles for USER_WAKE_SETTLE_MS (20s) on real user wake and invalidates pre-sleep epoch', () => {
    const h = createHarness()
    const beforeSleepEpoch = h.guard.getEpoch()

    h.sleepFor(600_000, { emitSuspend: true, emitResume: false })
    assert.equal(h.guard.snapshot().phase, 'settling')
    assert.equal(h.guard.isEpochValid(beforeSleepEpoch), false)

    // 用户开盖有 HID 活动
    h.idleSec = 0
    h.guard.onResume()
    assert.equal(h.guard.isReady(), false)
    assert.equal(h.guard.snapshot().darkWake, false)

    h.advanceActive(USER_WAKE_SETTLE_MS - 1)
    assert.equal(h.guard.isReady(), false)

    h.wallMs += 1
    h.monoMs += 1
    assert.equal(h.guard.isReady(), true)
    assert.equal(h.guard.snapshot().phase, 'active')
    assert.ok(h.guard.getEpoch() > beforeSleepEpoch)
  })

  it('absorbs all 20 overnight macOS 45s DarkWakes without resume event via lazy clock-gap + 60s gate', () => {
    const h = createHarness()
    h.guard.onLockScreen()

    for (let round = 0; round < 20; round++) {
      const epochBefore = h.guard.getEpoch()
      // 休眠 1 小时，macOS 进入 DarkWake 且不发 powerMonitor resume
      h.sleepFor(3615_000, { emitSuspend: false, emitResume: false })

      // 关键：即便某个探针定时器比 5s 心跳更早触发，isReady() 也必须立刻惰性拦截并递进 epoch
      assert.equal(h.guard.isReady(), false, `dark-wake #${round + 1} must block at T+0ms`)
      assert.equal(h.guard.isEpochValid(epochBefore), false)
      assert.equal(h.guard.snapshot().darkWake, true)

      // 模拟 macOS 实测 45s DarkWake 窗口全程
      h.advanceActive(45_000)
      assert.equal(h.guard.isReady(), false, `dark-wake #${round + 1} must stay blocked at T+45s`)
    }

    // 若机器保持醒着满 60s（非短暗唤醒），最终安全放行绝不死锁
    h.advanceActive(DARK_WAKE_SETTLE_MS - 45_000)
    assert.equal(h.guard.isReady(), true)
    // 模拟真实 macOS 短暗唤醒（0-1s USB-C 唤醒，单调钟几乎没走）后再睡 1 小时：第二次 clock-gap 绝不能被 2s 去重误吞
    const hShort = createHarness()
    hShort.guard.onLockScreen()
    hShort.sleepFor(3600_000, { emitSuspend: false, emitResume: false })
    assert.equal(hShort.guard.isReady(), false)
    const epochDW1 = hShort.guard.getEpoch()
    const logsDW1 = hShort.logs.length

    hShort.wallMs += 1_000
    hShort.monoMs += 1_000
    hShort.guard.isReady()

    hShort.sleepFor(3600_000, { emitSuspend: false, emitResume: false })
    assert.equal(hShort.guard.isReady(), false)
    assert.ok(hShort.guard.getEpoch() > epochDW1)
    assert.ok(hShort.logs.length > logsDW1)
  })

  it('treats unlocked idle DarkWake (no password on sleep) as dark-wake via idleTimeSec', () => {
    const h = createHarness()
    // 未触发 lock-screen，但睡眠 1 小时后 idleSec >= 30
    h.sleepFor(3600_000, { emitSuspend: true, emitResume: true })
    assert.equal(h.guard.snapshot().darkWake, true)
    h.advanceActive(45_000)
    assert.equal(h.guard.isReady(), false)
    h.advanceActive(15_000)
    assert.equal(h.guard.isReady(), true)
  })

  it('promotes dark-wake to 20s user-wake immediately when user unlocks lid mid-settle', () => {
    const h = createHarness()
    h.guard.onLockScreen()
    h.sleepFor(3600_000, { emitSuspend: true, emitResume: true })
    assert.equal(h.guard.snapshot().darkWake, true)

    // 5 秒后用户开盖指纹解锁
    h.advanceActive(5_000)
    h.idleSec = 0
    h.guard.onUnlockScreen()
    assert.equal(h.guard.snapshot().darkWake, false)
    assert.equal(h.guard.isReady(), false)

    // 只需再等 15s（总计 20s），不必死等 60s
    h.advanceActive(14_999)
    assert.equal(h.guard.isReady(), false)
    h.wallMs += 1
    h.monoMs += 1
    assert.equal(h.guard.isReady(), true)
  })

  it('stays blocked when offline at wake and enforces 8s online stabilization after reconnect', () => {
    const h = createHarness({ online: false })
    h.sleepFor(600_000, { emitSuspend: true, emitResume: true })
    h.idleSec = 0
    h.guard.onHeartbeat()

    // 过完 20s 仍离线 -> 继续挂起（绝不提前放行撞断网）
    h.advanceActive(40_000)
    assert.equal(h.guard.isReady(), false)

    // T+40s 联网 -> 需稳满 8s
    h.online = true
    h.guard.onHeartbeat()
    assert.equal(h.guard.isReady(), false)

    h.advanceActive(ONLINE_STABILIZE_MS - 1)
    assert.equal(h.guard.isReady(), false)

    // 中途掉线重连会重新计时 8s
    h.online = false
    h.guard.onHeartbeat()
    assert.equal(h.guard.isReady(), false)

    h.online = true
    h.guard.onHeartbeat()
    h.advanceActive(ONLINE_STABILIZE_MS - 1)
    assert.equal(h.guard.isReady(), false)

    h.wallMs += 1
    h.monoMs += 1
    assert.equal(h.guard.isReady(), true)
  })

  it('handles non-sleep Wi-Fi switch (online -> offline -> online) with epoch bump and 8s settle', () => {
    const h = createHarness({ online: true })
    const initialEpoch = h.guard.getEpoch()

    // 拔网线/切热点掉线
    h.online = false
    assert.equal(h.guard.isReady(), false)
    assert.equal(h.guard.isEpochValid(initialEpoch), false)
    const offlineEpoch = h.guard.getEpoch()
    assert.ok(offlineEpoch > initialEpoch)

    // 1 秒后连上新 Wi-Fi -> 进入 8s 稳态期并再次递进 epoch
    h.wallMs += 1_000
    h.monoMs += 1_000
    h.online = true
    assert.equal(h.guard.isReady(), false)
    assert.ok(h.guard.getEpoch() > offlineEpoch)

    h.advanceActive(ONLINE_STABILIZE_MS - 1)
    assert.equal(h.guard.isReady(), false)
    h.wallMs += 1
    h.monoMs += 1
    assert.equal(h.guard.isReady(), true)
  })

  it('upgrades reconnect settling to wake settling when resume arrives within 2s', () => {
    const h = createHarness({ online: false })
    h.guard.isReady()
    h.online = true
    h.guard.onHeartbeat()
    assert.equal(h.guard.snapshot().phase, 'settling')

    // 500ms 后收到真 resume，不能被 2s 去重误吞而停留在 8s 档
    h.wallMs += 500
    h.monoMs += 500
    h.idleSec = 0
    h.guard.onResume()

    h.advanceActive(ONLINE_STABILIZE_MS + 2_000)
    assert.equal(h.guard.isReady(), false)
    h.advanceActive(USER_WAKE_SETTLE_MS - (ONLINE_STABILIZE_MS + 2_000))
    assert.equal(h.guard.isReady(), true)
  })

  it('dedupes lazy clock-gap followed immediately by powerMonitor resume', () => {
    const h = createHarness()
    h.sleepFor(600_000, { emitSuspend: false, emitResume: false })
    h.idleSec = 0
    assert.equal(h.guard.isReady(), false)
    const epochAfterGap = h.guard.getEpoch()
    const logsAfterGap = h.logs.length

    h.wallMs += 50
    h.monoMs += 50
    h.guard.onResume()
    assert.equal(h.guard.getEpoch(), epochAfterGap)
    assert.equal(h.logs.length, logsAfterGap)
  })

  it('ignores NTP backward clock jump without false wake and catches App Nap mono gap', () => {
    const h = createHarness()
    // NTP 回拨 30s 不误判
    h.wallMs -= 30_000
    h.monoMs += 1_000
    assert.equal(h.guard.isReady(), true)
    assert.equal(h.guard.getEpoch(), 0)

    // App Nap 冻结单调时钟 20s 必须捕获
    h.wallMs += CLOCK_GAP_THRESHOLD_MS + 5_000
    h.monoMs += CLOCK_GAP_THRESHOLD_MS + 5_000
    assert.equal(h.guard.isReady(), false)
    assert.equal(h.guard.getEpoch(), 1)
  })

  it('recovers from suspended state via clock gap even if OS drops resume event', () => {
    const h = createHarness()
    h.guard.onSuspend()
    // 刚进入 suspend 的 100ms 内仍保持 suspended
    h.wallMs += 100
    h.monoMs += 100
    assert.equal(h.guard.snapshot().phase, 'suspended')
    assert.equal(h.guard.isReady(), false)

    // 若 OS 丢了 resume 事件，跳过 >= 15s 后自动转入 settling 并在满窗后恢复
    h.wallMs += CLOCK_GAP_THRESHOLD_MS
    h.idleSec = 0
    assert.equal(h.guard.snapshot().phase, 'settling')
    h.advanceActive(USER_WAKE_SETTLE_MS)
    assert.equal(h.guard.isReady(), true)
  })

  it('fails open if platform online/idle probes throw unexpectedly', () => {
    let wallMs = 1_000_000
    let monoMs = 1_000
    const guard = createSystemPowerGuard({
      nowWallMs: () => wallMs,
      nowMonoMs: () => monoMs,
      isOnline: () => {
        throw new Error('net unavailable')
      },
      getIdleTimeSec: () => {
        throw new Error('idle unavailable')
      }
    })
    assert.equal(guard.isReady(), true)
    wallMs += 600_000
    assert.equal(guard.isReady(), false)
    // getIdleTimeSec 抛错时回退为 0（用户唤醒 20s 档），按 5s 心跳推进 20s 后安全放行、绝不永久死锁
    for (let i = 0; i < 4; i++) {
      wallMs += HEARTBEAT_INTERVAL_MS
      monoMs += HEARTBEAT_INTERVAL_MS
      guard.onHeartbeat()
    }
    assert.equal(guard.isReady(), true)
  })
})

describe('systemPowerGuard runtime singleton & probe epoch invalidation', () => {
  afterEach(() => {
    resetSystemPowerGuardForTests()
    mock.timers.reset()
  })

  it('defaults to ready when not started and wires/detaches Electron listeners cleanly', () => {
    assert.equal(isSystemPowerReady(), true)
    assert.equal(getSystemPowerEpoch(), 0)
    assert.equal(isPowerEpochStillValid(0), true)

    const listeners = new Map<SystemPowerMonitorEvent, Set<() => void>>()
    const monitor: SystemPowerMonitorLike = {
      on(event, listener) {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
      },
      off(event, listener) {
        listeners.get(event)?.delete(listener)
      },
      getSystemIdleTime: () => 0
    }

    startSystemPowerGuard({ powerMonitor: monitor, net: { isOnline: () => true } })
    // 幂等二次调用不重复挂载监听
    startSystemPowerGuard({ powerMonitor: monitor, net: { isOnline: () => true } })
    assert.equal(listeners.get('suspend')?.size, 1)
    assert.equal(listeners.get('resume')?.size, 1)

    for (const cb of listeners.get('suspend') ?? []) cb()
    assert.equal(isSystemPowerReady(), false)
    assert.equal(getSystemPowerEpoch(), 1)
    assert.equal(isPowerEpochStillValid(0), false)

    for (const cb of listeners.get('lock-screen') ?? []) cb()
    for (const cb of listeners.get('resume') ?? []) cb()
    for (const cb of listeners.get('unlock-screen') ?? []) cb()
    assert.equal(isSystemPowerReady(), false)

    stopSystemPowerGuard()
    assert.equal(listeners.get('suspend')?.size, 0)
    assert.equal(isSystemPowerReady(), true)

    // 兼容仅实现 removeListener（无 off）的 EventEmitter 形态
    const legacyRemoved: SystemPowerMonitorEvent[] = []
    startSystemPowerGuard({
      powerMonitor: {
        on: () => undefined,
        removeListener(event) {
          legacyRemoved.push(event)
        },
        getSystemIdleTime: () => 0
      },
      net: { isOnline: () => true }
    })
    assert.equal(isPowerEpochStillValid(0), true)
    stopSystemPowerGuard()
    assert.deepEqual(legacyRemoved, ['suspend', 'resume', 'lock-screen', 'unlock-screen'])
  })
})
