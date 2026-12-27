import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import {
  hasPotentialUnoccupiedTarget,
  planCursorPoolPinDedup,
  type GroupPinSnapshot
} from './cursorStablePoolCollisionCore'
import type { NodeEvidence } from './cursorNodeEvidenceCore'
import { poolNodeNameOf } from './cursorStablePoolCore'

const A = poolNodeNameOf('日本 02')
const B = poolNodeNameOf('日本JP-HY2')
const C = poolNodeNameOf('新加坡SG-HY2')
const D = poolNodeNameOf('新加坡 02')

describe('cursorStablePoolCollisionCore', () => {
  it('returns no moves and short-circuits fast check when all 3 groups pin distinct nodes', () => {
    const snapshots: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: A, all: [A, D, B, C] },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: B, all: [B, D, C, A] },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: C, all: [C, D, A, B] }
    ]

    assert.equal(
      hasPotentialUnoccupiedTarget(snapshots, () => false),
      false
    )
    assert.deepEqual(
      planCursorPoolPinDedup(snapshots, () => true),
      []
    )
  })

  it('keeps the primary owner of a shared node and moves the colliding sibling to the unoccupied hot standby', () => {
    const snapshots: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: B, all: [A, D, B, C] },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: B, all: [B, D, C, A] },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: C, all: [C, D, A, B] }
    ]

    assert.equal(
      hasPotentialUnoccupiedTarget(snapshots, (node) => node === A),
      true
    )
    assert.deepEqual(
      planCursorPoolPinDedup(snapshots, (node) => node !== A),
      [{ group: CURSOR_DEDICATED_GROUP_NAME, from: B, to: D, reason: 'collision' }]
    )
  })

  it('breaks ties by group order when neither colliding group lists the shared node first', () => {
    const snapshots: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: D, all: [A, D, B, C] },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: D, all: [B, D, C, A] },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: C, all: [C, D, A, B] }
    ]

    assert.deepEqual(
      planCursorPoolPinDedup(snapshots, () => true),
      [{ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, from: D, to: B, reason: 'collision' }]
    )
  })

  it('fans out a 3-way collision onto distinct unoccupied seats without double-assigning', () => {
    const snapshots: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: A, all: [A, D, B, C] },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: A, all: [B, D, C, A] },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: A, all: [C, D, A, B] }
    ]

    assert.deepEqual(
      planCursorPoolPinDedup(snapshots, () => true),
      [
        { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, from: A, to: B, reason: 'collision' },
        { group: CURSOR_3_DEDICATED_GROUP_NAME, from: A, to: C, reason: 'collision' }
      ]
    )
  })

  it('keeps the oldest incumbent by sinceMs even when the colliding newcomer lists the node at all[0]', () => {
    const snapshots: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: D, all: [B, D, C, A], sinceMs: 1_000 },
      // Latest 刚因故障切到 C，尽管 all[0] === C，但 Cursor 3 早就在 C 上稳定在位（sinceMs 更早）
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: C, all: [C, A, D, B], sinceMs: 9_000 },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: C, all: [D, A, B, C], sinceMs: 2_000 }
    ]

    assert.deepEqual(
      planCursorPoolPinDedup(snapshots, () => true),
      [{ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, from: C, to: A, reason: 'collision' }]
    )
  })

  it('skips quarantined, dead, and non-pool nodes and avoids /proxies fetches when no free candidate remains', () => {
    const snapshots: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: A, all: [A, B, '手动备用'] },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: B, all: [B, A, '手动备用'] },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: A, all: [A, B, '手动备用'] }
    ]

    assert.equal(
      hasPotentialUnoccupiedTarget(snapshots, () => false),
      false
    )
    assert.deepEqual(
      planCursorPoolPinDedup(snapshots, () => true),
      []
    )

    const quarantinedOnly: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: B, all: [A, D, B, C] },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: B, all: [B, D, C, A] },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: C, all: [C, D, A, B] }
    ]
    assert.equal(
      hasPotentialUnoccupiedTarget(quarantinedOnly, (node) => node === A || node === D),
      false
    )
  })

  it('prefers higher-evidence idle seats over static all order when rebalancing collisions', () => {
    const KR_01 = poolNodeNameOf('🇰🇷 韩国 01')
    const KR_HY2 = poolNodeNameOf('韩国KR-HY2')
    const JP_V0 = poolNodeNameOf('🇯🇵 日本 V0 | 移动优化 | 2x')
    const snapshots: GroupPinSnapshot[] = [
      {
        group: CURSOR_DEDICATED_GROUP_NAME,
        fixed: JP_V0,
        all: [A, JP_V0, KR_01, KR_HY2],
        sinceMs: 9_000
      },
      {
        group: CURSOR_LATEST_DEDICATED_GROUP_NAME,
        fixed: JP_V0,
        all: [JP_V0, KR_01, KR_HY2, A],
        sinceMs: 1_000
      }
    ]
    const evidence = new Map<string, NodeEvidence>([
      [
        '🇰🇷 韩国 01',
        {
          tier: 'unknown',
          failureRate: 0.00462,
          upperBound: 0.00848,
          attempts: 2165.6,
          evictions24h: 1,
          evictions72h: 2
        }
      ],
      [
        '韩国KR-HY2',
        {
          tier: 'unknown',
          failureRate: 0.0008,
          upperBound: 0.00122,
          attempts: 26508.8,
          evictions24h: 0,
          evictions72h: 1
        }
      ]
    ])

    // Without evidence, static all order picks 🇰🇷 韩国 01; with evidence, picks solid 韩国KR-HY2.
    assert.deepEqual(
      planCursorPoolPinDedup(snapshots, (node) => node !== A),
      [{ group: CURSOR_DEDICATED_GROUP_NAME, from: JP_V0, to: KR_01, reason: 'collision' }]
    )
    assert.deepEqual(
      planCursorPoolPinDedup(snapshots, (node) => node !== A, evidence),
      [{ group: CURSOR_DEDICATED_GROUP_NAME, from: JP_V0, to: KR_HY2, reason: 'collision' }]
    )
  })

  it('losslessly evacuates solo and multi groups off degraded seats onto free healthy seats or least-crowded healthy fallback without oscillation', () => {
    const E = poolNodeNameOf('台湾 02')
    const F = poolNodeNameOf('新加坡 V2')
    const isAvoided = (node: string): boolean => node === B || node === C

    // 1) 单组（ordered.length === 1）停在劣化席位 B 上 → 立刻规划疏散到健康席位
    const solo: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: B, all: [B, E, C, F] }
    ]
    assert.equal(hasPotentialUnoccupiedTarget(solo, isAvoided), true)
    assert.deepEqual(
      planCursorPoolPinDedup(solo, (n) => !isAvoided(n), undefined, { isAvoided }),
      [{ group: CURSOR_DEDICATED_GROUP_NAME, from: B, to: E, reason: 'degraded' }]
    )

    // 2) 实盘复现：主组在 bad B、Cursor 3 在 bad C、Latest 在健康 F → 主与 Cursor 3 各自疏散到不同健康空闲席位，且次轮零震荡
    const liveScene: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: B, all: [B, C, E, F, A, D] },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: F, all: [F, E, A, D, B, C] },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: C, all: [C, E, A, D, B, F] }
    ]
    assert.equal(hasPotentialUnoccupiedTarget(liveScene, isAvoided), true)
    const moves = planCursorPoolPinDedup(liveScene, (n) => !isAvoided(n), undefined, { isAvoided })
    assert.deepEqual(moves, [
      { group: CURSOR_DEDICATED_GROUP_NAME, from: B, to: E, reason: 'degraded' },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, from: C, to: A, reason: 'degraded' }
    ])
    const afterEvac: GroupPinSnapshot[] = [
      { ...liveScene[0], fixed: E },
      liveScene[1],
      { ...liveScene[2], fixed: A }
    ]
    assert.equal(hasPotentialUnoccupiedTarget(afterEvac, isAvoided), false)
    assert.deepEqual(
      planCursorPoolPinDedup(afterEvac, (n) => !isAvoided(n), undefined, { isAvoided }),
      []
    )

    // 3) 仅剩 2 个健康席位（E/F 已被占用）且第 3 组在 bad C：兜底疏散到负载最轻的健康席位，次轮无空闲健康席位故零震荡
    const allBadExceptEF = (node: string): boolean => node !== E && node !== F
    const crowded: GroupPinSnapshot[] = [
      { group: CURSOR_DEDICATED_GROUP_NAME, fixed: E, all: [E, F, B, C] },
      { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, fixed: F, all: [F, E, B, C] },
      { group: CURSOR_3_DEDICATED_GROUP_NAME, fixed: C, all: [C, B, E, F] }
    ]
    assert.equal(hasPotentialUnoccupiedTarget(crowded, allBadExceptEF), true)
    const crowdedMoves = planCursorPoolPinDedup(crowded, (n) => !allBadExceptEF(n), undefined, {
      isAvoided: allBadExceptEF
    })
    assert.deepEqual(crowdedMoves, [
      { group: CURSOR_3_DEDICATED_GROUP_NAME, from: C, to: E, reason: 'degraded' }
    ])
    const afterCrowded: GroupPinSnapshot[] = [
      crowded[0],
      crowded[1],
      { ...crowded[2], fixed: E }
    ]
    assert.equal(hasPotentialUnoccupiedTarget(afterCrowded, allBadExceptEF), false)
    assert.deepEqual(
      planCursorPoolPinDedup(afterCrowded, (n) => !allBadExceptEF(n), undefined, {
        isAvoided: allBadExceptEF
      }),
      []
    )

    // 4) 全池皆劣化：原地不动零折腾
    assert.equal(
      hasPotentialUnoccupiedTarget(crowded, () => true),
      false
    )
    assert.deepEqual(
      planCursorPoolPinDedup(crowded, () => false, undefined, { isAvoided: () => true }),
      []
    )
  })
})
