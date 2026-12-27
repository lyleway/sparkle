import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'
import {
  clearCursorH2CloseDiagCache,
  defaultCursorH2CloseDiagPath,
  groupFromCursorH2Home,
  H2_DIAG_AFTER_MS,
  H2_DIAG_BEFORE_MS,
  H2_DIAG_FAR_MS,
  H2_DIAG_GOAWAY_CLOSE_MAX_MS,
  H2_DIAG_MAX_AGE_MS,
  H2_DIAG_MAX_READ_BYTES,
  H2_DIAG_TIGHT_MS,
  parseCursorH2CloseDiag,
  readCursorH2CloseDiag
} from './cursorH2CloseDiag'
import {
  CURSOR_3_DEDICATED_GROUP_NAME,
  CURSOR_DEDICATED_GROUP_NAME,
  CURSOR_LATEST_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'

const T0 = Date.parse('2026-12-21T09:33:59.000Z')

const jsonl = (records: readonly Record<string, unknown>[]): string =>
  records.map((record) => JSON.stringify(record)).join('\n') + '\n'

describe('cursorH2CloseDiag', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sparkle-h2-diag-'))

  after(() => {
    clearCursorH2CloseDiagCache()
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    clearCursorH2CloseDiagCache()
  })

  it('maps launcher HOME basenames and real user home basename to dedicated Cursor groups', () => {
    assert.equal(H2_DIAG_TIGHT_MS, 150)
    assert.equal(H2_DIAG_FAR_MS, 500)
    assert.equal(H2_DIAG_MAX_AGE_MS, 7 * 24 * 60 * 60_000)
    assert.equal(H2_DIAG_GOAWAY_CLOSE_MAX_MS, 5_000)
    assert.equal(groupFromCursorH2Home('.cursor-zhu', 'alice'), CURSOR_DEDICATED_GROUP_NAME)
    assert.equal(
      groupFromCursorH2Home('.cursor-latest', 'alice'),
      CURSOR_LATEST_DEDICATED_GROUP_NAME
    )
    assert.equal(groupFromCursorH2Home('.cursor3', 'alice'), CURSOR_3_DEDICATED_GROUP_NAME)
    assert.equal(groupFromCursorH2Home('alice', 'alice'), CURSOR_DEDICATED_GROUP_NAME)
    assert.equal(groupFromCursorH2Home(' .cursor3 ', 'alice'), CURSOR_3_DEDICATED_GROUP_NAME)
    assert.equal(groupFromCursorH2Home('', 'alice'), undefined)
    assert.equal(groupFromCursorH2Home('other-user', 'alice'), undefined)
  })

  it('distinguishes real abrupt TCP FIN (17:33:59) from server GOAWAY drain (16:24:47) and DarkWake unanswered closes', () => {
    const text = jsonl([
      // 16:24:47 服务端 GOAWAY 正常排水（提前 10m 软预告 + 关流前 30ms 终结 GOAWAY）：必须返回 false
      { ts: T0 - 600_000, pid: 1001, home: '.cursor-latest', event: 'goaway', goaway: { code: 0 } },
      { ts: T0 - 500_030, pid: 1001, home: '.cursor-latest', event: 'goaway', goaway: { code: 0 } },
      {
        ts: T0 - 500_000,
        pid: 1001,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: true
      },
      {
        ts: T0 - 499_998,
        pid: 1001,
        home: '.cursor-latest',
        event: 'session_close',
        sawGoaway: true,
        socketEnd: true
      },
      // 仅 session_close(sawGoaway=true, socketEnd=true) 无前导 goaway（如 2 MiB 截断边界）：保守阻断
      {
        ts: T0 - 400_000,
        pid: 1002,
        home: '.cursor-latest',
        event: 'session_close',
        sawGoaway: true,
        socketEnd: true
      },
      // 17:48:15 实证场景：早期软 GOAWAY 6 分钟后无终结 GOAWAY 即被代理节点中途强断（sawGoaway=true + 伴随 session_close）：必须识别为 abrupt_fin 且还原 bornAtMs
      { ts: T0 - 300_000 - 360_000, pid: 41639, home: '.cursor-latest', event: 'goaway', goaway: { code: 0 } },
      {
        ts: T0 - 300_000,
        pid: 41639,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 2,
        sawGoaway: true,
        ageMs: 5_064_000
      },
      {
        ts: T0 - 299_998,
        pid: 41639,
        home: '.cursor-latest',
        event: 'stream_rst',
        rstCode: 8,
        gotResponse: true
      },
      {
        ts: T0 - 299_998,
        pid: 41639,
        home: '.cursor-latest',
        event: 'session_close',
        sawGoaway: true,
        socketEnd: true,
        ageMs: 5_064_002
      },
      // 早期软 GOAWAY 中途强断但无服务端响应（DarkWake gotResponse=false）：仍须过滤返回 false
      { ts: T0 - 200_000 - 120_000, pid: 41640, home: '.cursor-latest', event: 'goaway', goaway: { code: 0 } },
      {
        ts: T0 - 200_000,
        pid: 41640,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: true,
        ageMs: 300_000
      },
      {
        ts: T0 - 199_999,
        pid: 41640,
        home: '.cursor-latest',
        event: 'stream_rst',
        rstCode: 8,
        gotResponse: false
      },
      {
        ts: T0 - 199_999,
        pid: 41640,
        home: '.cursor-latest',
        event: 'session_close',
        sawGoaway: true,
        socketEnd: true
      },
      // 提前 10 分钟的单独 goaway 预告帧：绝不应误伤后续活跃强拆
      { ts: T0 - 500, pid: 2001, home: '.cursor-latest', event: 'goaway', goaway: { code: 0 } },
      // 17:33:59 代理节点未发 GOAWAY 直接 TCP FIN 强拆（gotResponse=true）：必须命中
      {
        ts: T0,
        pid: 76424,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: false,
        ageMs: 1_001_133
      },
      {
        ts: T0 + 1,
        pid: 76424,
        home: '.cursor-latest',
        event: 'stream_rst',
        rstCode: 8,
        gotResponse: true
      },
      // 夜间 DarkWake 无响应后台断流（gotResponse=false）：必须返回 false
      {
        ts: T0 + 60_000,
        pid: 33001,
        home: '.cursor3',
        event: 'socket_end',
        openStreams: 2,
        sawGoaway: false
      },
      {
        ts: T0 + 60_002,
        pid: 33001,
        home: '.cursor3',
        event: 'stream_rst',
        rstCode: 8,
        gotResponse: false
      },
      {
        ts: T0 + 60_003,
        pid: 33001,
        home: '.cursor3',
        event: 'stream_rst',
        rstCode: 8,
        gotResponse: false
      },
      // 同一进程同时有一条无响应流与一条已响应流：按有效业务流放行
      {
        ts: T0 + 120_000,
        pid: 33002,
        home: '.cursor3',
        event: 'socket_end',
        openStreams: 2,
        sawGoaway: false
      },
      {
        ts: T0 + 120_001,
        pid: 33002,
        home: '.cursor3',
        event: 'stream_rst',
        rstCode: 8,
        gotResponse: false
      },
      {
        ts: T0 + 120_002,
        pid: 33002,
        home: '.cursor3',
        event: 'stream_rst',
        rstCode: 8,
        gotResponse: true
      },
      // 空闲连接关闭（openStreams=0）与 session_error：全部忽略
      {
        ts: T0 + 180_000,
        pid: 44001,
        home: '.cursor-zhu',
        event: 'socket_end',
        openStreams: 0,
        sawGoaway: false
      },
      {
        ts: T0 + 180_000,
        pid: 44001,
        home: '.cursor-zhu',
        event: 'session_error',
        openStreams: 1,
        sawGoaway: false
      }
    ])

    const index = parseCursorH2CloseDiag(text)
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 - 499_990), false)
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 - 399_990), false)
    // 早期软 GOAWAY 后 6 分钟无终结帧中途强断：识别为 abrupt_fin 并保留 bornAtMs；无响应 DarkWake 仍过滤
    assert.deepEqual(index.matchAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 - 299_990), {
      bornAtMs: T0 - 300_000 - 5_064_000
    })
    assert.equal(
      index.findConnectionBornAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 - 299_990),
      T0 - 300_000 - 5_064_000
    )
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 - 199_990), false)
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 10), true)
    assert.equal(index.isAbruptFinAt(CURSOR_DEDICATED_GROUP_NAME, T0 + 10), false)
    assert.equal(index.isAbruptFinAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 60_010), false)
    assert.equal(index.isAbruptFinAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 120_010), true)
    assert.equal(index.isAbruptFinAt(CURSOR_DEDICATED_GROUP_NAME, T0 + 180_010), false)
    // 17:33:59 代理节点未发 GOAWAY 直接 TCP FIN 强拆（gotResponse=true，含 ageMs）：必须命中并还原连接出生时刻
    assert.deepEqual(index.matchAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 10), {
      bornAtMs: T0 - 1_001_133
    })
    assert.equal(index.findConnectionBornAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 10), T0 - 1_001_133)
    // 夜间 DarkWake（gotResponse=false）在 matchAbruptFinAt 与 findConnectionBornAt 中均被过滤
    assert.equal(index.findConnectionBornAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 60_010), undefined)
    // session_error 与非 goaway session_close（均不触发 abrupt_fin 放行，但供已放行断连溯源 bornAtMs）
    const ageIndex = parseCursorH2CloseDiag(
      jsonl([
        {
          ts: T0,
          pid: 73516,
          home: '.cursor3',
          event: 'session_error',
          sawGoaway: false,
          ageMs: 517_906
        },
        {
          ts: T0 + 10_000,
          pid: 73517,
          home: '.cursor3',
          event: 'session_close',
          sawGoaway: false,
          socketEnd: false,
          ageMs: 3_031_228
        },
        // 异常负数 / 超 7 天 ageMs 必须丢弃
        {
          ts: T0 + 20_000,
          pid: 73518,
          home: '.cursor3',
          event: 'session_error',
          sawGoaway: false,
          ageMs: -100
        },
        {
          ts: T0 + 30_000,
          pid: 73519,
          home: '.cursor3',
          event: 'session_error',
          sawGoaway: false,
          ageMs: 99 * 24 * 60 * 60_000
        },
        // 同距平局优先取更早 bornAtMs（保守不嫁祸新节点）
        {
          ts: T0 + 40_000,
          pid: 73520,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false,
          ageMs: 10_000
        },
        {
          ts: T0 + 40_000,
          pid: 73521,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false,
          ageMs: 600_000
        }
      ])
    )
    assert.equal(ageIndex.isAbruptFinAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 10), false)
    assert.equal(ageIndex.findConnectionBornAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 10), T0 - 517_906)
    assert.equal(
      ageIndex.findConnectionBornAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 10_020),
      T0 + 10_000 - 3_031_228
    )
    assert.equal(ageIndex.findConnectionBornAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 20_010), undefined)
    assert.equal(ageIndex.findConnectionBornAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 30_010), undefined)
    assert.equal(
      ageIndex.findConnectionBornAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 40_000),
      T0 + 40_000 - 600_000
    )
    assert.deepEqual(ageIndex.matchAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 40_000), {
      bornAtMs: T0 + 40_000 - 600_000
    })
  })

  it('enforces [-3500ms, +250ms] matching bounds and fail-closed same-group conflict disambiguation', () => {
    const text = jsonl([
      // 边界测试事件
      {
        ts: T0,
        pid: 1,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: false
      },
      // 同组冲突 1：abrupt 紧贴 (10ms <= 150ms) 且 goaway 远离 (1200ms > 500ms) -> 放行
      {
        ts: T0 + 20_000 - 1_200,
        pid: 2,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: true
      },
      {
        ts: T0 + 20_000 - 10,
        pid: 3,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: false
      },
      // 同组冲突 2：goaway 距离 400ms (<= 500ms)，即使 abrupt 紧贴也保守拒放
      {
        ts: T0 + 40_000 - 400,
        pid: 4,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: true
      },
      {
        ts: T0 + 40_000 - 10,
        pid: 5,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: false
      },
      // 同组冲突 3：goaway 紧贴、abrupt 远离 -> 拒放
      {
        ts: T0 + 60_000 - 10,
        pid: 6,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: true
      },
      {
        ts: T0 + 60_000 - 1_200,
        pid: 7,
        home: '.cursor-latest',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: false
      }
    ])

    const index = parseCursorH2CloseDiag(text)
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + H2_DIAG_BEFORE_MS), true)
    assert.equal(
      index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + H2_DIAG_BEFORE_MS + 1),
      false
    )
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 - H2_DIAG_AFTER_MS), true)
    assert.equal(
      index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 - H2_DIAG_AFTER_MS - 1),
      false
    )
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 20_000), true)
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 40_000), false)
    assert.equal(index.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 60_000), false)
  })

  it('ignores malformed lines, handles missing/empty files fail-softly, caches by (mtime, size), and tail-reads >2MB files cleanly', async () => {
    const missing = path.join(root, 'does-not-exist.jsonl')
    assert.equal(await readCursorH2CloseDiag(missing), undefined)

    const empty = path.join(root, 'empty.jsonl')
    writeFileSync(empty, '', 'utf8')
    assert.equal(await readCursorH2CloseDiag(empty), undefined)

    const diagFile = path.join(root, 'h2-close-diag.jsonl')
    writeFileSync(
      diagFile,
      [
        'not json at all',
        '12345',
        '{"ts":"bad","home":".cursor-latest","event":"socket_end"}',
        '{"ts":1,"home":"unknown","event":"socket_end","openStreams":1,"sawGoaway":false}',
        JSON.stringify({
          ts: T0,
          pid: 10,
          home: '.cursor-latest',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const first = await readCursorH2CloseDiag(diagFile)
    const second = await readCursorH2CloseDiag(diagFile)
    assert.ok(first)
    assert.equal(first, second, 'cache hit returns exact index instance')
    assert.equal(first.isAbruptFinAt(CURSOR_LATEST_DEDICATED_GROUP_NAME, T0 + 10), true)

    // 文件追加后自动刷新缓存
    appendFileSync(
      diagFile,
      JSON.stringify({
        ts: T0 + 5_000,
        pid: 11,
        home: '.cursor-zhu',
        event: 'socket_end',
        openStreams: 1,
        sawGoaway: false
      }) + '\n',
      'utf8'
    )
    utimesSync(diagFile, (T0 + 10_000) / 1000, (T0 + 10_000) / 1000)
    const third = await readCursorH2CloseDiag(diagFile)
    assert.ok(third && third !== first)
    assert.equal(third.isAbruptFinAt(CURSOR_DEDICATED_GROUP_NAME, T0 + 5_010), true)

    // > 2 MiB 文件有界尾读并丢弃开头被截断的残行
    const hugeFile = path.join(root, 'huge.jsonl')
    const fillerLine = `${JSON.stringify({ ts: T0 - 9_999_000, home: '.cursor-latest', event: 'goaway' })}\n`
    const repeats = Math.ceil((H2_DIAG_MAX_READ_BYTES + 200_000) / fillerLine.length)
    writeFileSync(
      hugeFile,
      fillerLine.repeat(repeats) +
        JSON.stringify({
          ts: T0 + 99_000,
          pid: 99,
          home: '.cursor3',
          event: 'socket_end',
          openStreams: 1,
          sawGoaway: false
        }) +
        '\n',
      'utf8'
    )
    const hugeIndex = await readCursorH2CloseDiag(hugeFile)
    assert.ok(hugeIndex)
    assert.equal(hugeIndex.isAbruptFinAt(CURSOR_3_DEDICATED_GROUP_NAME, T0 + 99_010), true)

    // CURSOR_H2_DIAG_LOG 环境变量覆盖
    const prevEnv = process.env.CURSOR_H2_DIAG_LOG
    try {
      process.env.CURSOR_H2_DIAG_LOG = diagFile
      assert.equal(defaultCursorH2CloseDiagPath(), diagFile)
      delete process.env.CURSOR_H2_DIAG_LOG
      assert.ok(defaultCursorH2CloseDiagPath().endsWith(path.join('.cursor-dashboard-watch', 'h2-close-diag.jsonl')))
    } finally {
      if (prevEnv === undefined) {
        delete process.env.CURSOR_H2_DIAG_LOG
      } else {
        process.env.CURSOR_H2_DIAG_LOG = prevEnv
      }
    }
  })
})
