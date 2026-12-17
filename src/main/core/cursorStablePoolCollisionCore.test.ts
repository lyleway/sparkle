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
      [{ group: CURSOR_DEDICATED_GROUP_NAME, from: B, to: D }]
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
      [{ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, from: D, to: B }]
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
        { group: CURSOR_LATEST_DEDICATED_GROUP_NAME, from: A, to: B },
        { group: CURSOR_3_DEDICATED_GROUP_NAME, from: A, to: C }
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
      [{ group: CURSOR_LATEST_DEDICATED_GROUP_NAME, from: C, to: A }]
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
})
