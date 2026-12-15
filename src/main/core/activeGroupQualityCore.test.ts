import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ACTIVE_GROUP_MIN_FALLBACK_KBPS,
  advanceActiveGroupIncumbent,
  createInitialActiveGroupReview,
  extractActiveGuardedGroupsFromConnections,
  extractActiveGuardedGroupsFromLog,
  isQualityGuardedGroup,
  isUserManualPin,
  planActiveGroupCandidates,
  walkActiveGroupReplacement,
  type ActiveGroupSnapshot
} from './activeGroupQualityCore'
import {
  AGY_DEDICATED_GROUP_NAME,
  AUTO_SELECT_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  GEMINI_DEDICATED_GROUP_NAME,
  GROK_DEDICATED_GROUP_NAME,
  MAIL_DEDICATED_GROUP_NAME,
  MAIL_PROBE_HIDDEN_GROUP_NAME
} from './cursorProxyGroup'
import {
  clearHealthyThroughputMemory,
  isRecentlyHealthyThroughputNode,
  NODE_HEALTHY_CACHE_MS,
  rememberHealthyThroughputNode
} from './nodeThroughputMemory'
import {
  clearAllSparkleManagedPins,
  getSparkleManagedPin,
  isSparkleManagedPin,
  setSparkleManagedPin
} from './sparkleManagedPins'
import type { ThroughputReading } from './sparkleNodeQualityCore'

const NOW = 1_700_000_000_000
const ISO_NOW = new Date(NOW).toISOString()

function member(name: string, delay?: number, alive = true) {
  return {
    name,
    isGroup: false,
    alive,
    history: delay !== undefined ? [{ time: ISO_NOW, delay }] : []
  }
}

describe('activeGroupQualityCore · scope & activity extraction', () => {
  it('guards regional-auto and probe-dedicated groups while excluding auto-select, Cursor and hidden probe', () => {
    assert.equal(isQualityGuardedGroup({ name: 'Sparkle-台湾', type: 'url-test' }), true)
    assert.equal(isQualityGuardedGroup({ name: 'Sparkle-香港', type: 'url-test' }), true)
    assert.equal(
      isQualityGuardedGroup({ name: GEMINI_DEDICATED_GROUP_NAME, type: 'fallback' }),
      true
    )
    assert.equal(isQualityGuardedGroup({ name: MAIL_DEDICATED_GROUP_NAME, type: 'fallback' }), true)
    assert.equal(isQualityGuardedGroup({ name: GROK_DEDICATED_GROUP_NAME, type: 'select' }), true)
    assert.equal(isQualityGuardedGroup({ name: AGY_DEDICATED_GROUP_NAME, type: 'select' }), true)

    assert.equal(isQualityGuardedGroup({ name: AUTO_SELECT_GROUP_NAME, type: 'fallback' }), false)
    assert.equal(
      isQualityGuardedGroup({ name: CURSOR_DEDICATED_GROUP_NAME, type: 'fallback' }),
      false
    )
    assert.equal(
      isQualityGuardedGroup({ name: MAIL_PROBE_HIDDEN_GROUP_NAME, type: 'select' }),
      false
    )
    assert.equal(isQualityGuardedGroup({ name: '🚀 节点选择', type: 'select' }), false)
  })

  it('extracts guarded groups from flat and nested mihomo routing logs while ignoring hidden probe traffic', () => {
    assert.deepEqual(
      extractActiveGuardedGroupsFromLog(
        '[TCP] 198.18.0.1:1234 --> x.com:443 match DomainSuffix(x.com) using Sparkle-香港[🇭🇰 香港 01]'
      ),
      ['Sparkle-香港']
    )
    assert.deepEqual(
      extractActiveGuardedGroupsFromLog(
        '[TCP] 198.18.0.1:1234 --> example.com:443 match MATCH using 🚀 节点选择[Sparkle-台湾[🇨🇳 台湾 I0]]'
      ),
      ['Sparkle-台湾']
    )
    assert.deepEqual(
      extractActiveGuardedGroupsFromLog(
        '[TCP] 198.18.0.1:1234 --> example.com:443 match MATCH using Sparkle-美国[🇺🇸 [Cloudflare] 美国 0.1倍率]'
      ),
      ['Sparkle-美国']
    )
    assert.deepEqual(
      extractActiveGuardedGroupsFromLog(
        `[TCP] 127.0.0.1:17899 --> dl.google.com:443 using ${MAIL_PROBE_HIDDEN_GROUP_NAME}[🇹🇼 台湾 02]`
      ),
      []
    )
    assert.deepEqual(
      extractActiveGuardedGroupsFromLog(
        '[TCP] 198.18.0.1:1234 --> google.com:443 using 自动选择[日本JP-HY2]'
      ),
      []
    )
  })

  it('extracts guarded groups from active connections and ignores probe tunnel connections', () => {
    const active = extractActiveGuardedGroupsFromConnections({
      connections: [
        { chains: ['🇨🇳 台湾 I0', 'Sparkle-台湾', '🚀 节点选择'] },
        { chains: ['🇯🇵 日本 01', GEMINI_DEDICATED_GROUP_NAME] },
        { chains: ['🇹🇼 台湾 02', MAIL_PROBE_HIDDEN_GROUP_NAME] }
      ]
    } as unknown as ControllerConnections)

    assert.deepEqual([...active].sort(), ['Sparkle-台湾', GEMINI_DEDICATED_GROUP_NAME].sort())
  })
})

describe('activeGroupQualityCore · user pins & candidate planning', () => {
  it('respects user manual pins on url-test/fallback while allowing Sparkle-managed pins and select groups', () => {
    clearAllSparkleManagedPins()
    assert.equal(
      isUserManualPin(
        { name: 'Sparkle-台湾', type: 'URLTest', now: '台湾-1', fixed: '台湾-1' },
        isSparkleManagedPin
      ),
      true
    )

    setSparkleManagedPin('Sparkle-台湾', '台湾-2')
    assert.equal(getSparkleManagedPin('Sparkle-台湾'), '台湾-2')
    assert.equal(
      isUserManualPin(
        { name: 'Sparkle-台湾', type: 'URLTest', now: '台湾-2', fixed: '台湾-2' },
        isSparkleManagedPin
      ),
      false
    )
    // 用户改成另一个节点后，自动识别为用户固定
    assert.equal(
      isUserManualPin(
        { name: 'Sparkle-台湾', type: 'URLTest', now: '台湾-3', fixed: '台湾-3' },
        isSparkleManagedPin
      ),
      true
    )
    assert.equal(
      isUserManualPin(
        { name: AGY_DEDICATED_GROUP_NAME, type: 'Selector', now: '日本-1', fixed: '日本-1' },
        isSparkleManagedPin
      ),
      false
    )
  })

  it('orders url-test candidates by delay ascending and preserves priority order for fallback/select', () => {
    const regional: ActiveGroupSnapshot = {
      name: 'Sparkle-台湾',
      type: 'URLTest',
      now: '台湾-I0',
      members: [
        member('台湾-I0', 110),
        member('台湾-慢', 120),
        member('台湾-快', 130),
        member('台湾-中', 180),
        member('台湾-挂', undefined, false),
        member('台湾-未测', undefined, true)
      ]
    }
    assert.deepEqual(planActiveGroupCandidates(regional, new Set(['台湾-慢']), NOW), [
      '台湾-快',
      '台湾-中',
      '台湾-未测'
    ])

    const gemini: ActiveGroupSnapshot = {
      name: GEMINI_DEDICATED_GROUP_NAME,
      type: 'Fallback',
      now: '日本-1',
      members: [member('日本-1', 200), member('日本-2', 300), member('台湾-1', 100)]
    }
    assert.deepEqual(planActiveGroupCandidates(gemini, new Set(), NOW), ['日本-2', '台湾-1'])
  })
})

describe('activeGroupQualityCore · replacement walk & incumbent progression', () => {
  it('immediately uses a recently cached healthy node with zero probes', async () => {
    let probes = 0
    const outcome = await walkActiveGroupReplacement(['节点-A', '节点-B'], {
      measure: async () => {
        probes += 1
        return { kind: 'measured', kbps: 500 }
      },
      isRecentlyHealthy: (node) => node === '节点-A',
      isCancelled: () => false
    })
    assert.equal(outcome.kind, 'passed')
    assert.equal(outcome.node, '节点-A')
    assert.equal(probes, 0)
  })

  it('picks first >=300 KB/s node, or falls back to best >=150 KB/s node when none reaches 300', async () => {
    const readings: Record<string, ThroughputReading> = {
      慢节点: { kind: 'measured', kbps: 26 },
      中等节点: { kind: 'measured', kbps: ACTIVE_GROUP_MIN_FALLBACK_KBPS + 50 },
      更快中等: { kind: 'measured', kbps: ACTIVE_GROUP_MIN_FALLBACK_KBPS + 100 }
    }
    const outcome = await walkActiveGroupReplacement(['慢节点', '中等节点', '更快中等'], {
      measure: async (node, role) =>
        role === 'control' ? { kind: 'measured', kbps: 500 } : readings[node],
      isRecentlyHealthy: () => false,
      isCancelled: () => false
    })
    assert.equal(outcome.kind, 'passed')
    assert.equal(outcome.node, '更快中等')
    assert.equal(outcome.rejected.length, 1)
    assert.equal(outcome.rejected[0].node, '慢节点')
  })

  it('replaces an unverified slow incumbent immediately but requires two degraded readings for a verified one', () => {
    const unverified = createInitialActiveGroupReview('台湾-I0', NOW, false)
    const first = advanceActiveGroupIncumbent(unverified, 'degraded', NOW)
    assert.equal(first.replace, true)

    const verified = createInitialActiveGroupReview('台湾-02', NOW, true)
    const dip = advanceActiveGroupIncumbent(verified, 'degraded', NOW)
    assert.equal(dip.replace, false)
    const confirmed = advanceActiveGroupIncumbent(dip.state, 'degraded', NOW + 50_000)
    assert.equal(confirmed.replace, true)
  })

  it('expires healthy throughput memory after TTL', () => {
    clearHealthyThroughputMemory()
    rememberHealthyThroughputNode('日本-02', NOW)
    assert.equal(isRecentlyHealthyThroughputNode('日本-02', NOW + NODE_HEALTHY_CACHE_MS - 1), true)
    assert.equal(isRecentlyHealthyThroughputNode('日本-02', NOW + NODE_HEALTHY_CACHE_MS), false)
  })
})
