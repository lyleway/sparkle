import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ActiveGroupSnapshot } from './activeGroupQualityCore'
import { createActiveGroupQualityGuard } from './activeGroupQualityEngine'
import { AGY_DEDICATED_GROUP_NAME, GEMINI_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { createGroupFailoverEngine } from './groupFailoverEngine'
import { createGeminiExitRotation } from './sparkleGeminiExitRotation'
import type { ThroughputReading } from './sparkleNodeQualityCore'
import { createTcpDialFailureWatch } from './tcpDialFailureCore'

const NOW = 1_700_000_000_000
const ISO_NOW = new Date(NOW).toISOString()

function leaf(name: string, delay: number) {
  return { name, isGroup: false, alive: true, history: [{ time: ISO_NOW, delay }] }
}

function createHarness(
  initialGroups: ActiveGroupSnapshot[],
  readings: Record<string, ThroughputReading>
) {
  let clock = NOW
  const groups = initialGroups.map((g) => ({ ...g }))
  const sunk = new Set<string>()
  const healthy = new Map<string, number>()
  const managedPins = new Map<string, string>()
  const switches: Array<{ group: string; node: string }> = []
  const closed: Array<{ node: string; group: string }> = []
  const logs: string[] = []
  const probes: string[] = []
  const timeouts: Array<{ task: () => void; delayMs: number }> = []
  let agyAllowed = new Set<string>()
  let connections: ControllerConnections | undefined = {
    connections: []
  } as unknown as ControllerConnections

  const guard = createActiveGroupQualityGuard({
    subscribeLogs: () => () => undefined,
    loadConnections: async () => connections,
    loadGroups: async () => groups.map((g) => ({ ...g })),
    measure: async (node, role) => {
      probes.push(`${node}:${role}`)
      return readings[node] ?? { kind: 'measured', kbps: 500 }
    },
    loadSunk: async () => new Set(sunk),
    markSunk: async (nodes) => {
      for (const n of nodes) sunk.add(n)
    },
    isRecentlyHealthy: (node, nowMs) => {
      const at = healthy.get(node)
      return at !== undefined && nowMs - at < 30 * 60 * 1000
    },
    rememberHealthy: (node, nowMs) => {
      healthy.set(node, nowMs)
    },
    forgetHealthy: (node) => {
      healthy.delete(node)
    },
    isManagedPin: (group, node) => managedPins.get(group) === node,
    setManagedPin: (group, node) => {
      managedPins.set(group, node)
    },
    switchGroup: async (groupName, node) => {
      switches.push({ group: groupName, node })
      const target = groups.find((g) => g.name === groupName)
      if (target) {
        target.now = node
        target.fixed = node
      }
      return true
    },
    closeConnections: async (node, group) => {
      closed.push({ node, group })
    },
    loadAgyAllowedNodes: async () => new Set(agyAllowed),
    log: async (line) => {
      logs.push(line)
    },
    now: () => clock,
    scheduleTimeout: (task, delayMs) => {
      timeouts.push({ task, delayMs })
      return () => undefined
    },
    scheduleInterval: () => () => undefined
  })

  return {
    guard,
    groups,
    sunk,
    healthy,
    managedPins,
    switches,
    closed,
    logs,
    probes,
    timeouts,
    setAgyAllowed: (names: string[]) => {
      agyAllowed = new Set(names)
    },
    setConnections: (chainsList: string[][]) => {
      connections = {
        connections: chainsList.map((chains) => ({ chains }))
      } as unknown as ControllerConnections
    },
    advanceClock: (ms: number) => {
      clock += ms
    }
  }
}

describe('activeGroupQualityGuard runtime', () => {
  it('performs zero probes when no guarded group is active', async () => {
    const h = createHarness(
      [
        {
          name: 'Sparkle-台湾',
          type: 'URLTest',
          now: '台湾-I0',
          members: [leaf('台湾-I0', 110), leaf('台湾-02', 160)]
        }
      ],
      { '台湾-I0': { kind: 'measured', kbps: 26 }, '台湾-02': { kind: 'measured', kbps: 1800 } }
    )

    await h.guard.runHeartbeatNow()

    assert.deepEqual(h.probes, [])
    assert.deepEqual(h.switches, [])
  })

  it('replaces a 26 KB/s node in an active regional group, sinks it, closes old connections and registers managed pin', async () => {
    const h = createHarness(
      [
        {
          name: 'Sparkle-台湾',
          type: 'URLTest',
          now: '台湾-I0',
          members: [leaf('台湾-I0', 110), leaf('台湾-02', 165), leaf('台湾-V1', 173)]
        }
      ],
      {
        '台湾-I0': { kind: 'measured', kbps: 26 },
        '台湾-02': { kind: 'measured', kbps: 1800 }
      }
    )

    h.guard.handleLog({
      type: 'info',
      payload: '[TCP] 198.18.0.1:1 --> example.com:443 using 🚀 节点选择[Sparkle-台湾[台湾-I0]]'
    })
    assert.equal(h.timeouts.length, 1)
    await h.guard.checkGroupNow('Sparkle-台湾')

    assert.deepEqual(h.switches, [{ group: 'Sparkle-台湾', node: '台湾-02' }])
    assert.deepEqual(h.closed, [{ node: '台湾-I0', group: 'Sparkle-台湾' }])
    assert.equal(h.sunk.has('台湾-I0'), true)
    assert.equal(h.managedPins.get('Sparkle-台湾'), '台湾-02')
  })

  it('skips probing completely when the user manually pinned the group', async () => {
    const h = createHarness(
      [
        {
          name: 'Sparkle-台湾',
          type: 'URLTest',
          now: '台湾-I0',
          fixed: '台湾-I0',
          members: [leaf('台湾-I0', 110), leaf('台湾-02', 165)]
        }
      ],
      { '台湾-I0': { kind: 'measured', kbps: 26 }, '台湾-02': { kind: 'measured', kbps: 1800 } }
    )
    h.setConnections([['台湾-I0', 'Sparkle-台湾']])

    await h.guard.runHeartbeatNow()

    assert.deepEqual(h.probes, [])
    assert.deepEqual(h.switches, [])
  })

  it('reuses cross-group healthy cache with zero network probes', async () => {
    const h = createHarness(
      [
        {
          name: 'Sparkle-日本',
          type: 'URLTest',
          now: '日本-02',
          members: [leaf('日本-02', 106), leaf('日本-01', 150)]
        }
      ],
      {}
    )
    h.healthy.set('日本-02', NOW)
    h.setConnections([['日本-02', 'Sparkle-日本']])

    await h.guard.runHeartbeatNow()

    assert.deepEqual(h.probes, [])
    assert.deepEqual(h.switches, [])
  })

  it('never switches agy dedicated group to unproven nodes during cold start', async () => {
    const h = createHarness(
      [
        {
          name: AGY_DEDICATED_GROUP_NAME,
          type: 'Selector',
          now: '日本-慢',
          members: [leaf('日本-慢', 100), leaf('日本-未验证', 110)]
        }
      ],
      { '日本-慢': { kind: 'measured', kbps: 20 }, '日本-未验证': { kind: 'measured', kbps: 2000 } }
    )
    h.setAgyAllowed([])
    h.setConnections([['日本-慢', AGY_DEDICATED_GROUP_NAME]])

    await h.guard.runHeartbeatNow()

    assert.deepEqual(h.switches, [])
  })

  it('allows groupFailoverEngine and sparkleGeminiExitRotation to take over Sparkle-managed pins', async () => {
    const managedPins = new Map<string, string>([
      ['Sparkle-台湾', '台湾-02'],
      [GEMINI_DEDICATED_GROUP_NAME, '日本-02']
    ])
    const failoverSwitched: string[] = []
    const failover = createGroupFailoverEngine({
      subscribeAlerts: () => () => undefined,
      loadGroup: async () => ({
        name: 'Sparkle-台湾',
        type: 'URLTest',
        now: '台湾-02',
        fixed: '台湾-02',
        members: [leaf('台湾-02', 165), leaf('台湾-V1', 173)]
      }),
      pinNode: async (_group, node) => {
        failoverSwitched.push(node)
        return true
      },
      unpinNode: async () => undefined,
      externalOwnPin: (group) => managedPins.get(group),
      clearExternalOwnPin: (group) => {
        managedPins.delete(group)
      },
      log: async () => undefined,
      now: (() => {
        let t = NOW
        return () => {
          t += 35_000
          return t
        }
      })(),
      schedule: () => () => undefined
    })

    await failover.handleAlert({
      type: 'warning',
      payload: 'because Sparkle-台湾 failed multiple times, activate health check'
    })
    await failover.handleAlert({
      type: 'warning',
      payload: 'because Sparkle-台湾 failed multiple times, activate health check'
    })
    assert.deepEqual(failoverSwitched, ['台湾-V1'])
    assert.equal(managedPins.has('Sparkle-台湾'), false)

    const watch = createTcpDialFailureWatch(GEMINI_DEDICATED_GROUP_NAME, 30_000)
    const geminiRotated: string[] = []
    let geminiNow = NOW
    const rotation = createGeminiExitRotation({
      loadGroup: async () => ({
        now: '日本-02',
        fixed: '日本-02',
        all: ['日本-02', '日本-01']
      }),
      pinNode: async (node) => {
        geminiRotated.push(node)
      },
      unpinNode: async () => undefined,
      externalOwnPin: () => managedPins.get(GEMINI_DEDICATED_GROUP_NAME),
      clearExternalOwnPin: () => {
        managedPins.delete(GEMINI_DEDICATED_GROUP_NAME)
      },
      failures: watch,
      now: () => geminiNow,
      schedule: () => () => undefined,
      log: async () => undefined
    })

    // 先建立上岗时间，过 15s 后记录 8 条拨号失败
    await rotation.rotate(async () => true)
    geminiNow += 20_000
    for (let i = 0; i < 8; i++) {
      watch.observe(
        {
          payload: `[TCP] dial ${GEMINI_DEDICATED_GROUP_NAME} (match test) error: i/o timeout`
        },
        geminiNow + i * 1000
      )
    }
    geminiNow += 10_000
    const outcome = await rotation.rotate(async () => true)
    assert.equal(outcome, 'switched')
    assert.deepEqual(geminiRotated, ['日本-01'])
    assert.equal(managedPins.has(GEMINI_DEDICATED_GROUP_NAME), false)
  })
})
