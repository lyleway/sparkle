import assert from 'node:assert/strict'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import {
  emptyEvidenceLedger,
  type EvidenceLedger,
  type NodeEvidence
} from './cursorNodeEvidenceCore'
import {
  COLD_SESSION_RECHECK_INTERVAL_MS,
  discoverCursorClientLogs,
  type ColdSessionCacheEntry
} from './cursorClientLogDiscovery'
import { clearCursorH2CloseDiagCache } from './cursorH2CloseDiag'
import type * as Store from './cursorNodeEvidenceStore'
import { buildProxyEndpointIndex } from './proxyTransportOutageCore'

const GROUP = '🎯 Cursor 专用'
const NOW = Date.parse('2026-12-14T12:00:00Z')
const DAY_MS = 24 * 60 * 60_000
const STEP_MS = 100

const stamp = (ms: number): string => new Date(ms).toISOString().replace('Z', '000000+00:00')

const routeLine = (ms: number, leaf: string): string =>
  `time="${stamp(ms)}" level=info msg="[TCP] 198.18.0.1:1000(Cursor Helper) --> api2.cursor.sh:443 match ProcessPathRegex(^/Applications/Cursor\\\\.app/) using ${GROUP}[${leaf}]"`

const failureLine = (ms: number, port: number): string =>
  `time="${stamp(ms)}" level=warning msg="[TCP] dial ${GROUP} (match Match) 198.18.0.1:${port}(Cursor Helper) --> api2.cursor.sh:443 error: dial tcp: i/o timeout"`

/** `count` 条间隔 100ms 的成功路由，从 startMs 起；每 `failEvery` 条后跟一条失败（0 表示没有失败）。 */
function traffic(
  leaf: string,
  startMs: number,
  count: number,
  failEvery = 0
): { lines: string[]; endMs: number } {
  const lines: string[] = []
  let ms = startMs
  for (let i = 1; i <= count; i += 1) {
    lines.push(routeLine(ms, leaf))
    ms += STEP_MS
    if (failEvery > 0 && i % failEvery === 0) {
      // 每条失败用不同的来源端口，且彼此相隔很久，互不合并
      lines.push(failureLine(ms, 2000 + i))
      ms += 40_000
    }
  }
  return { lines, endMs: ms }
}

/** 某个文件句柄的第 `afterReads` 次读取返回之后执行一次：模拟日志服务恰在扫描途中裁剪文件。 */
let afterRead: { afterReads: number; run: () => void } | undefined

/** 只实现台账用到的 `read` 与 `close`，其余透传给真实句柄；读取次数按句柄各自计。 */
class WatchedHandle {
  private reads = 0

  constructor(private readonly inner: FileHandle) {}

  async read(buffer: Buffer, offset: number, length: number, position: number) {
    const result = await this.inner.read(buffer, offset, length, position)
    this.reads += 1
    if (afterRead?.afterReads === this.reads) {
      const { run } = afterRead
      afterRead = undefined
      run()
    }
    return result
  }

  close(): Promise<void> {
    return this.inner.close()
  }
}

describe('cursorNodeEvidenceStore', () => {
  let root = ''
  let dataDir = ''
  let logDir = ''
  let store: typeof Store

  const freshStore = (): typeof Store => {
    delete require.cache[require.resolve('./cursorNodeEvidenceStore')]
    return require('./cursorNodeEvidenceStore') as typeof Store
  }
  const ledgerFile = (): string => path.join(dataDir, 'cursor-node-evidence.json')
  const persisted = (): EvidenceLedger => JSON.parse(readFileSync(ledgerFile(), 'utf8'))
  const refresh = (): Promise<ReadonlyMap<string, NodeEvidence>> =>
    store.refreshCursorNodeEvidence(NOW)

  /** 写一份核心日志并指定修改时间：文件按修改时间排序，名字排序不可靠。 */
  const writeLog = (name: string, lines: string[], mtimeSeconds: number): string => {
    const file = path.join(logDir, name)
    writeFileSync(file, lines.map((line) => `${line}\n`).join(''), 'utf8')
    utimesSync(file, mtimeSeconds, mtimeSeconds)
    return file
  }

  before(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sparkle-node-evidence-'))
    mock.module('../utils/dirs', { exports: { dataDir: () => dataDir, logDir: () => logDir } })
    const realFs = require('node:fs/promises') as typeof import('node:fs/promises')
    mock.module('fs/promises', {
      exports: {
        ...realFs,
        open: async (...args: Parameters<typeof realFs.open>) =>
          new WatchedHandle(await realFs.open(...args))
      }
    })
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    afterRead = undefined
    clearCursorH2CloseDiagCache()
    rmSync(root, { recursive: true, force: true })
    dataDir = path.join(root, 'data')
    logDir = path.join(root, 'logs')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(logDir, { recursive: true })
    store = freshStore()
  })

  it('backfills every core log oldest first and reports per-node evidence', async () => {
    const first = traffic('稳', NOW - 3_000_000, 6000, 0)
    const second = traffic('坏', first.endMs + 5_000, 2500, 60)
    // 文件名按字符串排序是反的，只有按修改时间排才对：稳的日志更旧
    writeLog('core-2026-12-3.log', first.lines, 1000)
    // 新日志开头的失败，只有先读完旧日志才能知道它属于谁
    writeLog('core-2026-12-10.log', [failureLine(first.endMs + 1_000, 9), ...second.lines], 2000)
    writeLog('app-2026-12-10.log', traffic('无关', NOW, 5000, 0).lines, 3000)

    const evidence = await refresh()

    assert.equal(evidence.get('稳')?.tier, 'proven')
    assert.ok(
      (evidence.get('稳')?.failureRate ?? 0) > 0,
      'the failure opening the newer log belongs to the node that closed the older one'
    )
    assert.equal(evidence.get('坏')?.tier, 'bad')
    assert.equal(evidence.has('无关'), false, 'only core logs are read')
  })

  it('reads only what was appended and never counts a line twice', async () => {
    const file = writeLog('core-2026-12-8.log', traffic('甲', NOW - 400_000, 2200, 0).lines, 1000)
    const before = (await refresh()).get('甲')
    assert.equal(before?.tier, 'proven')

    assert.deepEqual(await refresh(), await refresh(), 'refreshing again changes nothing')
    assert.equal((await refresh()).get('甲')?.attempts, before?.attempts)

    // 一条写到一半的行：补全之前不能计入，补全之后只计一次
    const half = routeLine(NOW - 50_000, '甲')
    appendFileSync(file, `${routeLine(NOW - 60_000, '甲')}\n${half.slice(0, 40)}`)
    assert.equal(((await refresh()).get('甲')?.attempts ?? 0) - (before?.attempts ?? 0), 1)

    appendFileSync(file, `${half.slice(40)}\n`)
    assert.equal(((await refresh()).get('甲')?.attempts ?? 0) - (before?.attempts ?? 0), 2)
  })

  it('carries on from the saved position after a restart', async () => {
    const file = writeLog('core-2026-12-8.log', traffic('甲', NOW - 400_000, 2200, 0).lines, 1000)
    const first = (await refresh()).get('甲')

    store = freshStore()
    assert.equal((await refresh()).get('甲')?.attempts, first?.attempts, 'nothing is re-read')

    appendFileSync(file, `${routeLine(NOW - 1000, '甲')}\n`)
    assert.equal(((await refresh()).get('甲')?.attempts ?? 0) - (first?.attempts ?? 0), 1)
    const position = persisted().scanned['core-2026-12-8.log']
    assert.equal(position.offset, readFileSync(file).length)
    assert.equal(position.head.length, 128, 'the first 64 bytes, as hex')
  })

  it('rebuilds the ledger from the logs when the saved copy is corrupt', async () => {
    writeLog('core-2026-12-8.log', traffic('甲', NOW - 400_000, 2200, 0).lines, 1000)
    const expected = (await refresh()).get('甲')
    writeFileSync(ledgerFile(), '{"version":4,"days":', 'utf8')

    store = freshStore()

    assert.deepEqual((await refresh()).get('甲'), expected)
  })

  it('re-reads a log that was replaced by a new run under the same name', async () => {
    writeLog('core-2026-12-8.log', traffic('甲', NOW - 400_000, 3000, 0).lines, 1000)
    await refresh()

    writeLog('core-2026-12-8.log', traffic('乙', NOW - 90_000, 5, 0).lines, 2000)
    const evidence = await refresh()

    assert.equal(evidence.get('乙')?.attempts, 5)
    assert.equal(evidence.get('甲')?.attempts, 3000, 'the earlier run is not counted again')
  })

  it('forgets the read position of logs that were cleaned up', async () => {
    const file = writeLog('core-2026-12-8.log', traffic('甲', NOW - 100_000, 10, 0).lines, 1000)
    await refresh()
    assert.deepEqual(Object.keys(persisted().scanned), ['core-2026-12-8.log'])

    rmSync(file)
    await refresh()

    assert.deepEqual(persisted().scanned, {})
  })

  it('gives no evidence, and does not throw, when the log directory is gone', async () => {
    rmSync(logDir, { recursive: true, force: true })

    assert.equal((await refresh()).size, 0)
  })

  it(
    'skips a log it is not allowed to read and still reads the rest',
    { skip: process.getuid?.() === 0 },
    async () => {
      const locked = writeLog('core-2026-12-1.log', traffic('锁', NOW - 300_000, 50, 0).lines, 1000)
      writeLog('core-2026-12-2.log', traffic('开', NOW - 200_000, 50, 0).lines, 2000)
      chmodSync(locked, 0o000)

      try {
        const evidence = await refresh()

        assert.equal(evidence.get('开')?.attempts, 50)
        assert.equal(evidence.has('锁'), false)
      } finally {
        chmodSync(locked, 0o644)
      }
    }
  )

  it('reads a log larger than one read chunk without losing or splitting a line', async () => {
    // 多字节的节点名让块边界落在字符中间的概率很高：按字节切分才不会把它劈开
    const file = writeLog(
      'core-2026-12-8.log',
      traffic('跨块节点', NOW - 3_000_000, 13_000).lines,
      1000
    )
    assert.ok(statSync(file).size > 2 * 1024 * 1024, 'the fixture must span several read chunks')

    const evidence = await refresh()

    assert.equal(evidence.get('跨块节点')?.attempts, 13_000)
    assert.equal(evidence.size, 1)
  })

  it('shares one scan between concurrent refreshes', async () => {
    writeLog('core-2026-12-8.log', traffic('甲', NOW - 400_000, 2200, 0).lines, 1000)

    const [one, two] = await Promise.all([refresh(), refresh()])

    assert.deepEqual(one, two)
    assert.equal(one.get('甲')?.attempts, 2200)
  })

  it('ignores traffic that is not Cursor and failures it cannot place', async () => {
    writeLog(
      'core-2026-12-8.log',
      [
        failureLine(NOW - 100_000, 1),
        `time="${stamp(NOW - 90_000)}" level=info msg="[TCP] 198.18.0.1:1(Chrome) --> www.google.com:443 match Match using ${GROUP}[谷歌节点]"`
      ],
      1000
    )

    assert.equal((await refresh()).size, 0)
    assert.deepEqual(persisted().days, {})
  })

  describe('a log the service trims from its head while the core keeps writing', () => {
    const attemptsOf = async (node: string): Promise<number | undefined> =>
      (await refresh()).get(node)?.attempts
    const append = (file: string, lines: string[]): void =>
      appendFileSync(file, lines.map((line) => `${line}\n`).join(''))
    const lineCount = (file: string): number => readFileSync(file, 'utf8').split('\n').length - 1
    /** 日志服务的裁剪：去掉开头的 `drop` 行，其余原样保留；文件还是那一个，内核继续往后追加。 */
    const trimHead = (file: string, drop: number): void => {
      writeFileSync(file, readFileSync(file, 'utf8').split('\n').slice(drop).join('\n'), 'utf8')
    }

    it('counts the lines it kept only once while the file is still shorter than before', async () => {
      const file = writeLog('core-2026-12-8.log', traffic('甲', NOW - 600_000, 2000).lines, 1000)
      assert.equal(await attemptsOf('甲'), 2000)

      trimHead(file, 1200)
      append(file, traffic('甲', NOW - 300_000, 300).lines)

      assert.equal(await attemptsOf('甲'), 2300)
    })

    it('does not skip what was written after the trim once the file is longer than before', async () => {
      const file = writeLog('core-2026-12-8.log', traffic('甲', NOW - 600_000, 2000).lines, 1000)
      const sizeBefore = statSync(file).size
      assert.equal(await attemptsOf('甲'), 2000)

      trimHead(file, 1200)
      append(file, traffic('甲', NOW - 300_000, 1500).lines)
      assert.ok(statSync(file).size > sizeBefore, 'the fixture must regrow past the saved position')

      assert.equal(await attemptsOf('甲'), 3500)
    })

    it('stays exact through repeated trimming and refreshing', async () => {
      const file = writeLog('core-2026-12-8.log', [], 1000)
      let nextMs = NOW - 3_000_000
      let booked = 0
      for (let round = 0; round < 12; round += 1) {
        const burst = traffic('甲', nextMs, 150 + round * 90)
        append(file, burst.lines)
        nextMs = burst.endMs + 1000
        booked += burst.lines.length
        assert.equal(await attemptsOf('甲'), booked, `after appending in round ${round}`)

        trimHead(file, Math.floor((lineCount(file) * (((round * 37) % 90) + 5)) / 100))
        assert.equal(await attemptsOf('甲'), booked, `after trimming in round ${round}`)
      }
    })

    it('notices a trim that lands right after the last read of a scan and retries atomically', async () => {
      const file = writeLog('core-2026-12-8.log', traffic('甲', NOW - 900_000, 2000).lines, 1000)
      assert.equal(await attemptsOf('甲'), 2000)

      append(file, traffic('甲', NOW - 600_000, 500).lines)
      // 这个文件的第 1 次读取是开头指纹，第 2 次读完新增的 500 行；服务紧接着就裁掉开头，
      // 读后复核会发现开头变化并放弃本轮未提交结果、按新开头重读一次
      afterRead = { afterReads: 2, run: () => trimHead(file, 1500) }
      assert.equal(await attemptsOf('甲'), 2500)

      append(file, traffic('甲', NOW - 300_000, 2000).lines)
      assert.equal(await attemptsOf('甲'), 4500)
    })

    it('drops a torn mid-chunk read when a trim lands between chunks and recovers cleanly', async () => {
      const file = writeLog(
        'core-2026-12-8.log',
        traffic('跨块节点', NOW - 3_000_000, 13_000).lines,
        1000
      )
      // 第 1 次读开头指纹，第 2 次读完第一个 1MB 块后文件被原地裁掉前 5000 行
      afterRead = { afterReads: 2, run: () => trimHead(file, 5000) }

      const attempts = await attemptsOf('跨块节点')
      assert.equal(
        attempts,
        8000,
        'retries cleanly on the trimmed file without mixing old/new chunks'
      )
    })

    it('starts over when a log was cut short at its end and then grew again', async () => {
      const file = writeLog('core-2026-12-8.log', traffic('甲', NOW - 600_000, 1000).lines, 1000)
      assert.equal(await attemptsOf('甲'), 1000)

      const kept = readFileSync(file, 'utf8').split('\n').slice(0, 400).join('\n')
      writeFileSync(file, `${kept}\n`, 'utf8')
      assert.equal(await attemptsOf('甲'), 1000, 'cutting a log short books nothing')

      append(file, traffic('甲', NOW - 300_000, 800).lines)

      assert.equal(await attemptsOf('甲'), 1800)
    })

    it('counts nothing twice when the saved read positions are lost', async () => {
      writeLog('core-2026-12-8.log', traffic('甲', NOW - 600_000, 2000).lines, 1000)
      const first = await refresh()

      const saved = persisted()
      saved.scanned = {}
      writeFileSync(ledgerFile(), JSON.stringify(saved), 'utf8')
      store = freshStore()

      assert.deepEqual(await refresh(), first)
    })

    it('copes with a log that is still shorter than the fingerprint', async () => {
      const file = path.join(logDir, 'core-2026-12-8.log')
      const line = routeLine(NOW - 1000, '甲')
      writeFileSync(file, line.slice(0, 20))
      assert.equal((await refresh()).size, 0)

      appendFileSync(file, `${line.slice(20)}\n`)

      assert.equal(await attemptsOf('甲'), 1)
    })
  })

  describe('a clock that disagrees with the log', () => {
    it('ignores a line dated far in the future and goes on booking what follows', async () => {
      const file = writeLog(
        'core-2026-12-8.log',
        [...traffic('甲', NOW - 600_000, 100).lines, routeLine(NOW + 30 * DAY_MS, '甲')],
        1000
      )
      assert.equal((await refresh()).get('甲')?.attempts, 100)
      assert.ok(persisted().watermarkMs <= NOW + 5 * 60_000, 'the watermark must stay believable')

      appendFileSync(file, `${routeLine(NOW - 1000, '甲')}\n`)

      assert.equal((await refresh()).get('甲')?.attempts, 101)
    })

    it('is not frozen by a watermark that a wrong clock left in the future', async () => {
      const poisoned = emptyEvidenceLedger()
      poisoned.watermarkMs = NOW + 7 * DAY_MS
      writeFileSync(ledgerFile(), JSON.stringify(poisoned), 'utf8')
      store = freshStore()
      writeLog('core-2026-12-8.log', traffic('甲', NOW - 600_000, 100).lines, 1000)

      assert.equal((await refresh()).get('甲')?.attempts, 100)
    })
  })

  describe('Cursor client Agent Host logs', () => {
    const formatLocal = (ms: number): string => {
      const d = new Date(ms)
      const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
    }

    it('merges Cursor Agent Host socket_reset events chronologically with core logs to catch silent disconnects', async () => {
      const start = NOW - 300_000
      writeLog(
        'core-2026-12-14.log',
        [routeLine(start, '台湾 02'), routeLine(start + 1000, '台湾 02')],
        1000
      )

      const hostDir = path.join(
        root,
        'Cursor-Latest-data',
        'logs',
        '20261214T120000',
        'window1',
        'exthost',
        'anysphere.cursor-agent-host'
      )
      mkdirSync(hostDir, { recursive: true })
      const clientLog = path.join(hostDir, 'Cursor Agent Host.workspaceId-1.log')
      const reset1 = `${formatLocal(start + 5_000)} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=RETRY (countAsServerError=false, countAsTransportError=true) {"transportFailureKind":"socket_reset","stallAborted":false}`
      const quota = `${formatLocal(start + 45_000)} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=RETRY (countAsServerError=false, countAsTransportError=true) {"transportFailureKind":"other","stallAborted":false,"connectCode":"ResourceExhausted"}`
      writeFileSync(clientLog, `${reset1}\n${quota}\n`, 'utf8')
      utimesSync(clientLog, NOW / 1000, NOW / 1000)

      const first = await refresh()
      // 2 条成功路由 + 1 条真实 socket_reset（ResourceExhausted 被忽略）
      assert.equal(first.get('台湾 02')?.attempts, 3)
      assert.ok(Math.abs((first.get('台湾 02')?.failureRate ?? 0) - 1 / 3) < 1e-6)

      // 再次刷新幂等，不重复记账
      assert.equal((await refresh()).get('台湾 02')?.attempts, 3)

      // 30 秒后追加新的 stall 断连，增量记第 2 次失败
      const stall2 = `${formatLocal(start + 60_000)} [warning] [AGENT_ERROR_DIAGNOSTICS] decision=RETRY (countAsServerError=false, countAsTransportError=true) {"transportFailureKind":"stall","stallAborted":true}`
      appendFileSync(clientLog, `${stall2}\n`, 'utf8')
      const second = await refresh()
      assert.equal(second.get('台湾 02')?.attempts, 4)
      assert.ok(Math.abs((second.get('台湾 02')?.failureRate ?? 0) - 2 / 4) < 1e-6)
    })

    it('scans Cursor3 Molten timeout/reset logs and drops post-switch disconnects within the 60s settle window', async () => {
      const start = NOW - 300_000
      writeLog(
        'core-2026-12-14.log',
        [
          routeLine(start, '稳定池·日本 02'),
          routeLine(start + 10_000, '稳定池·新加坡SG-HY2'),
          routeLine(start + 80_000, '稳定池·新加坡SG-HY2')
        ],
        1000
      )
      const moltenDir = path.join(root, 'Cursor3-data', 'molten', 'logs')
      mkdirSync(moltenDir, { recursive: true })
      const moltenLog = path.join(moltenDir, 'molten.log')
      // 切叶后 11s 到达的滞后超时落在 60s 站稳期 → 静默丢弃不误伤新节点
      const postSwitchTimeout = `${new Date(start + 21_000).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"unavailable","transport_error":"timeout"}`
      // 站稳 60s 后发生的真实 reset 断连 → 记到新节点头上；同窗口的 http2 单流 RST 被排除
      const settledReset = `${new Date(start + 85_000).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"aborted","transport_error":"reset"}`
      const h2Line = `${new Date(start + 125_000).toISOString()} [engine] info [composer] agent.turn.outcome {"outcome":"error","error_code":"internal","transport_error":"http2"}`
      writeFileSync(moltenLog, `${postSwitchTimeout}\n${settledReset}\n${h2Line}\n`, 'utf8')
      utimesSync(moltenLog, NOW / 1000, NOW / 1000)

      const evidence = await refresh()
      assert.equal(evidence.get('日本 02')?.attempts, 1)
      assert.equal(evidence.get('日本 02')?.failureRate, 0)
      assert.equal(evidence.get('新加坡SG-HY2')?.attempts, 3)
      assert.ok(Math.abs((evidence.get('新加坡SG-HY2')?.failureRate ?? 0) - 1 / 3) < 1e-6)
    })

    it('discovers and parses Cursor3 agent-host-daemon daemon.log referenced by molten.log for resumeAction disconnects', async () => {
      const start = NOW - 300_000
      const cursor3Route = (ms: number, leaf: string): string =>
        `time="${stamp(ms)}" level=info msg="[TCP] 198.18.0.1:2000(Cursor Helper) --> api2.cursor.sh:443 match ProcessPathRegex(^/Applications/Cursor3\\\\.app/) using 🎯 Cursor 3 专用[${leaf}]"`
      writeLog(
        'core-2026-12-14.log',
        [
          cursor3Route(start, '稳定池·荷兰 JMS-s5'),
          cursor3Route(start + 70_000, '稳定池·荷兰 JMS-s5')
        ],
        NOW / 1000
      )
      const daemonDir = path.join(root, 'external-cursor3-daemon')
      mkdirSync(daemonDir, { recursive: true })
      const daemonLog = path.join(daemonDir, 'daemon.log')
      const daemonDisconnect = `${new Date(start + 80_000).toISOString()} WARN @anysphere/agent-client:turn-runner: [AGENT_ERROR_DIAGNOSTICS] requestId=r1 decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Unavailable"}`
      const daemonCanceled = `${new Date(start + 130_000).toISOString()} WARN @anysphere/agent-client:turn-runner: [AGENT_ERROR_DIAGNOSTICS] requestId=r2 decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Canceled"}`
      const daemonPrematureClose = `${new Date(start + 180_000).toISOString()} WARN @anysphere/agent-client:turn-runner: [AGENT_ERROR_DIAGNOSTICS] requestId=r3 decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCause":{"code":"ERR_STREAM_PREMATURE_CLOSE","name":"Error"},"connectCode":"Unknown"}`
      writeFileSync(
        daemonLog,
        `${daemonDisconnect}\n${daemonCanceled}\n${daemonPrematureClose}\n`,
        'utf8'
      )
      utimesSync(daemonLog, NOW / 1000, NOW / 1000)

      const moltenDir = path.join(root, 'Cursor3-data', 'molten', 'logs')
      mkdirSync(moltenDir, { recursive: true })
      const moltenLog = path.join(moltenDir, 'molten.log')
      writeFileSync(
        moltenLog,
        `${new Date(start).toISOString()} [engine] info spawned agent-host-daemon pid=99 log=${daemonLog}\n`,
        'utf8'
      )
      utimesSync(moltenLog, NOW / 1000, NOW / 1000)

      const evidence = await refresh()
      // 2 条成功路由 + 1 条来自 daemon.log 的真实 Unavailable 断连（Canceled 与 ERR_STREAM_PREMATURE_CLOSE 均已排除）
      assert.equal(evidence.get('荷兰 JMS-s5')?.attempts, 3)
      assert.ok(Math.abs((evidence.get('荷兰 JMS-s5')?.failureRate ?? 0) - 1 / 3) < 1e-6)

      // 增量追加第二个 daemon.log 路径时仅读新增字节即可发现（无需整文件重读）
      const secondDaemon = path.join(daemonDir, 'daemon-2.log')
      const secondDisconnect = `${new Date(start + 190_000).toISOString()} WARN @anysphere/agent-client:turn-runner: [AGENT_ERROR_DIAGNOSTICS] requestId=a1b2c3d4 decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Unavailable"}`
      writeFileSync(secondDaemon, `${secondDisconnect}\n`, 'utf8')
      utimesSync(secondDaemon, NOW / 1000, NOW / 1000)
      appendFileSync(
        moltenLog,
        `${new Date(start + 185_000).toISOString()} [engine] info spawned agent-host-daemon pid=100 log=${secondDaemon}\n`,
        'utf8'
      )
      const afterSecond = await refresh()
      assert.equal(afterSecond.get('荷兰 JMS-s5')?.attempts, 4)
      assert.ok(Math.abs((afterSecond.get('荷兰 JMS-s5')?.failureRate ?? 0) - 2 / 4) < 1e-6)
    })

    it('records Canceled abrupt TCP FIN corroborated by h2-close-diag.jsonl while ignoring GOAWAY, DarkWake, and missing diag file', async () => {
      const start = NOW - 300_000
      const latestRoute = (ms: number, leaf: string): string =>
        `time="${stamp(ms)}" level=info msg="[TCP] 198.18.0.1:2100(Cursor Helper) --> api2.cursor.sh:443 match ProcessPathRegex(^/Applications/Cursor-Latest\\\\.app/) using 🎯 Cursor Latest 专用[${leaf}]"`
      writeLog(
        'core-2026-12-14.log',
        [
          latestRoute(start, '稳定池·日本-优化2'),
          latestRoute(start + 70_000, '稳定池·日本-优化2')
        ],
        NOW / 1000
      )
      const hostDir = path.join(
        root,
        'Cursor-Latest-data',
        'logs',
        '20261214T120000',
        'window1',
        'exthost',
        'anysphere.cursor-agent-host'
      )
      mkdirSync(hostDir, { recursive: true })
      const clientLog = path.join(hostDir, 'Cursor Agent Host.wb3.log')
      const canceledLine = (atMs: number, reqId: string): string =>
        `${formatLocal(atMs)} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=${reqId} decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Canceled"}`

      const abruptMs = start + 80_000
      const goawayMs = start + 140_000
      const darkwakeMs = start + 200_000
      writeFileSync(
        clientLog,
        [
          canceledLine(abruptMs, 'aaaa1111-0001'),
          canceledLine(goawayMs, 'bbbb2222-0002'),
          canceledLine(darkwakeMs, 'cccc3333-0003')
        ].join('\n') + '\n',
        'utf8'
      )
      utimesSync(clientLog, NOW / 1000, NOW / 1000)

      const h2DiagFile = path.join(root, 'h2-close-diag.jsonl')
      writeFileSync(
        h2DiagFile,
        [
          JSON.stringify({
            ts: abruptMs - 10,
            pid: 76424,
            home: '.cursor-latest',
            event: 'socket_end',
            openStreams: 1,
            sawGoaway: false
          }),
          JSON.stringify({
            ts: abruptMs - 9,
            pid: 76424,
            home: '.cursor-latest',
            event: 'stream_rst',
            rstCode: 8,
            gotResponse: true
          }),
          JSON.stringify({
            ts: goawayMs - 10,
            pid: 76425,
            home: '.cursor-latest',
            event: 'socket_end',
            openStreams: 1,
            sawGoaway: true
          }),
          JSON.stringify({
            ts: darkwakeMs - 10,
            pid: 76426,
            home: '.cursor-latest',
            event: 'socket_end',
            openStreams: 2,
            sawGoaway: false
          }),
          JSON.stringify({
            ts: darkwakeMs - 9,
            pid: 76426,
            home: '.cursor-latest',
            event: 'stream_rst',
            rstCode: 8,
            gotResponse: false
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const evidence = await store.refreshCursorNodeEvidence(NOW, h2DiagFile)
      // 2 条成功路由 + 仅 1 条经 abrupt_fin(gotResponse=true) 佐证的 Canceled 断连（GOAWAY 与 DarkWake 均忽略）
      assert.equal(evidence.get('日本-优化2')?.attempts, 3)
      assert.equal(evidence.get('日本-优化2')?.clientDisconnects72h, 1)
      assert.ok(Math.abs((evidence.get('日本-优化2')?.failureRate ?? 0) - 1 / 3) < 1e-6)
      assert.equal(store.getCachedCursorNodeEvidence(NOW).get('日本-优化2')?.attempts, 3)

      // 诊断文件缺失时自动安全降级，新追加的 Canceled 不会被误记
      const missingDiag = path.join(root, 'no-such-h2-diag.jsonl')
      appendFileSync(clientLog, `${canceledLine(start + 250_000, 'dddd4444-0004')}\n`, 'utf8')
      const degraded = await store.refreshCursorNodeEvidence(NOW, missingDiag)
      assert.equal(degraded.get('日本-优化2')?.attempts, 3)
      assert.equal(degraded.get('日本-优化2')?.clientDisconnects72h, 1)
    })

    it('replays 17:33:59 end-to-end: credits pre-switch abrupt FIN back to 日本-优化2 instead of successor 韩国KR-HY2 and exposes getCachedGroupLastSwitchAtMs', async () => {
      const start = NOW - 25 * 60_000
      const switchAt = NOW - 16 * 60_000
      const failAt = NOW - 5_000
      const latestRoute = (ms: number, leaf: string): string =>
        `time="${stamp(ms)}" level=info msg="[TCP] 198.18.0.1:2100(Cursor Helper) --> api2.cursor.sh:443 match ProcessPathRegex(^/Applications/Cursor-Latest\\\\.app/) using 🎯 Cursor Latest 专用[${leaf}]"`
      writeLog(
        'core-2026-12-14.log',
        [
          latestRoute(start, '稳定池·日本-优化2'),
          latestRoute(switchAt + 2_000, '稳定池·韩国KR-HY2'),
          latestRoute(failAt - 5_000, '稳定池·韩国KR-HY2')
        ],
        NOW / 1000
      )
      writeLog(
        'app-2026-12-14.log',
        [
          `${new Date(switchAt).toISOString()} [CursorStablePool]: [🎯 Cursor Latest 专用] pin lost on 日本-优化2, confirmed dead; switched to 韩国KR-HY2`
        ],
        NOW / 1000
      )
      const hostDir = path.join(
        root,
        'Cursor-Latest-data',
        'logs',
        '20261214T120000',
        'window1',
        'exthost',
        'anysphere.cursor-agent-host'
      )
      mkdirSync(hostDir, { recursive: true })
      const clientLog = path.join(hostDir, 'Cursor Agent Host.wb3.log')
      writeFileSync(
        clientLog,
        [
          `${formatLocal(switchAt - 2_000)} [info] Selected Agent Host turn runtime {"generationUUID":"fe3b2ee6-9388-467d-840a-38e568b64fb9"}`,
          `${formatLocal(failAt)} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=fe3b2ee6-9388-467d-840a-38e568b64fb9 decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Canceled"}`
        ].join('\n') + '\n',
        'utf8'
      )
      utimesSync(clientLog, NOW / 1000, NOW / 1000)

      const h2DiagFile = path.join(root, 'h2-173359.jsonl')
      writeFileSync(
        h2DiagFile,
        [
          JSON.stringify({
            ts: failAt - 6,
            pid: 76424,
            home: '.cursor-latest',
            event: 'socket_end',
            openStreams: 1,
            sawGoaway: false,
            ageMs: failAt - 6 - (switchAt + 307)
          }),
          JSON.stringify({
            ts: failAt - 5,
            pid: 76424,
            home: '.cursor-latest',
            event: 'stream_rst',
            rstCode: 8,
            gotResponse: true
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const evidence = await store.refreshCursorNodeEvidence(NOW, h2DiagFile)
      // 17:33:59 滞留老连接必须归回原建连节点 日本-优化2，接盘新节点 韩国KR-HY2 零故障
      assert.equal(evidence.get('日本-优化2')?.clientDisconnects72h, 1)
      assert.equal(evidence.get('韩国KR-HY2')?.clientDisconnects72h, 0)
      assert.equal(evidence.get('韩国KR-HY2')?.failureRate, 0)
      assert.equal(
        store.getCachedGroupLastSwitchAtMs('🎯 Cursor Latest 专用', '韩国KR-HY2'),
        switchAt
      )
      assert.equal(store.getCachedGroupLastSwitchAtMs('🎯 Cursor Latest 专用', '日本-优化2'), 0)
    })
  })

  describe('Sparkle app-*.log pool evictions', () => {
    it('reads [CursorStablePool] pin & eviction history from app logs: bans corroborated short-lived (<45m) deaths while sparing uncorroborated probe-only evictions and local-network-down recovery storms', async () => {
      const start = NOW - 600_000
      const usEv1Ms = NOW - 30 * 60_000
      const usEv2Ms = NOW - 10 * 60_000
      const netDownMs = NOW - 5 * 60_000
      const formatCoreTs = (ms: number): string => new Date(ms).toISOString()
      writeLog(
        'core-2026-12-14.log',
        [
          ...traffic('美国 02', start, 3500, 0).lines,
          ...traffic('日本JP-HY2', start + 1000, 12_000, 0).lines,
          ...traffic('韩国 01', start + 2000, 4000, 0).lines,
          // 美国 02 两次短命死亡均有真实拨号失败佐证
          `time="${formatCoreTs(usEv1Ms - 10_000)}" level=info msg="[TCP] 198.18.0.1:41001(Cursor) --> api2.cursor.sh:443 match ProcessPathRegex(/Applications/Cursor主\\\\.app/) using 🎯 Cursor 主专用[稳定池·美国 02]"`,
          `time="${formatCoreTs(usEv1Ms - 5_000)}" level=warning msg="[TCP] dial 🎯 Cursor 主专用 (match ProcessPathRegex) 198.18.0.1:41002(Cursor) --> api2.cursor.sh:443 error: dial tcp: connection reset by peer"`,
          `time="${formatCoreTs(usEv2Ms - 10_000)}" level=info msg="[TCP] 198.18.0.1:41003(Cursor) --> api2.cursor.sh:443 match ProcessPathRegex(/Applications/Cursor主\\\\.app/) using 🎯 Cursor 主专用[稳定池·美国 02]"`,
          `time="${formatCoreTs(usEv2Ms - 5_000)}" level=warning msg="[TCP] dial 🎯 Cursor 主专用 (match ProcessPathRegex) 198.18.0.1:41004(Cursor) --> api2.cursor.sh:443 error: dial tcp: connection reset by peer"`,
          // 韩国 01 遭遇本机 IPv4 断网后 4 秒的滞后 i/o timeout，必须被 30s 宽限窗完全免疫
          `time="${formatCoreTs(netDownMs - 5_000)}" level=info msg="[TCP] 198.18.0.1:42001(Cursor) --> api2.cursor.sh:443 match ProcessPathRegex(/Applications/Cursor主\\\\.app/) using 🎯 Cursor 主专用[稳定池·韩国 01]"`,
          `time="${formatCoreTs(netDownMs)}" level=warning msg="[TCP] dial grok 专用 (match DomainSuffix/grok.com) 127.0.0.1:49748(Sparkle) --> grok.com:443 error: dial tcp 1.2.3.4:443: connect: network is unreachable"`,
          `time="${formatCoreTs(netDownMs + 4_000)}" level=warning msg="[TCP] dial 🎯 Cursor 主专用 (match ProcessPathRegex) 198.18.0.1:42002(Cursor) --> api2.cursor.sh:443 error: dial tcp 5.6.7.8:443: i/o timeout"`
        ],
        NOW / 1000
      )
      const vetPin1 = new Date(NOW - 5 * 60 * 60_000).toISOString()
      const vetEv1 = new Date(NOW - 3 * 60 * 60_000).toISOString()
      const vetPin2 = new Date(NOW - 2 * 60 * 60_000).toISOString()
      const vetEv2 = new Date(NOW - 60 * 60_000).toISOString()
      const krPin1 = new Date(NOW - 95 * 60_000).toISOString()
      const krEv1 = new Date(NOW - 85 * 60_000).toISOString()
      const krPin2 = new Date(NOW - 75 * 60_000).toISOString()
      const krEv2 = new Date(NOW - 65 * 60_000).toISOString()
      const usPin1 = new Date(NOW - 45 * 60_000).toISOString()
      const ev1 = new Date(usEv1Ms).toISOString()
      const ev1Dup = new Date(usEv1Ms + 1000).toISOString()
      const usPin2 = new Date(NOW - 20 * 60_000).toISOString()
      const ev2 = new Date(usEv2Ms).toISOString()
      const netDownEv = new Date(netDownMs + 12_000).toISOString()
      writeLog(
        'app-2026-12-14.log',
        [
          `${vetPin1} [CursorStablePool]: pinned 日本JP-HY2`,
          `${vetEv1} [CursorStablePool]: pin lost on 日本JP-HY2, confirmed dead; following the pool's fallback`,
          `${vetPin2} [CursorStablePool]: pinned 日本JP-HY2`,
          `${vetEv2} [CursorStablePool]: pin lost on 日本JP-HY2, confirmed dead; following the pool's fallback`,
          `${krPin1} [CursorStablePool]: [🎯 Cursor Latest 专用] pinned 韩国 01`,
          `${krEv1} [CursorStablePool]: [🎯 Cursor Latest 专用] pin lost on 韩国 01, confirmed dead; switched to 日本JP-HY2`,
          `${krPin2} [CursorStablePool]: [🎯 Cursor Latest 专用] pinned 韩国 01`,
          `${krEv2} [CursorStablePool]: [🎯 Cursor Latest 专用] pin lost on 韩国 01, confirmed dead; switched to 日本JP-HY2`,
          `${usPin1} [CursorStablePool]: [🎯 Cursor 主专用] pinned 美国 02`,
          `${ev1} [CursorStablePool]: [🎯 Cursor 主专用] pin lost on 美国 02, confirmed dead; following the pool's fallback`,
          `${ev1Dup} [CursorStablePool]: [🎯 Cursor 主专用] pinned 日本 01 (left 美国 02)`,
          `${usPin2} [CursorStablePool]: [🎯 Cursor 主专用] pinned 美国 02`,
          `${ev2} [CursorStablePool]: [🎯 Cursor 主专用] pinned 日本 01 (left 美国 02)`,
          `${netDownEv} [CursorStablePool]: [🎯 Cursor 主专用] pin lost on 韩国 01, confirmed dead; switched to 日本JP-HY2`
        ],
        NOW / 1000
      )

      const evidence = await refresh()
      assert.equal(evidence.get('美国 02')?.tier, 'bad')
      assert.equal(evidence.get('美国 02')?.evictions24h, 2)
      assert.equal(persisted().poolEvictions['美国 02']?.length, 2)
      // 无真实故障佐证的纯探针强换与断网宽限期内事件均零污蔑
      assert.equal(evidence.get('日本JP-HY2')?.tier, 'proven')
      assert.equal(evidence.get('日本JP-HY2')?.evictions24h, 0)
      assert.equal(evidence.get('日本JP-HY2')?.evictions72h, 0)
      assert.equal(evidence.get('日本JP-HY2')?.failureRate, 0)
      assert.equal(evidence.get('韩国 01')?.tier, 'proven')
      assert.equal(evidence.get('韩国 01')?.evictions24h, 0)
      assert.equal(evidence.get('韩国 01')?.failureRate, 0)
      assert.equal(persisted().poolEvictions['日本JP-HY2'], undefined)
      assert.equal(persisted().poolEvictions['韩国 01'], undefined)
    })

    it('drops pre-trim historical disconnects during cold rebuild instead of blaming stale pre-trim app pins', async () => {
      const coreHeadMs = NOW - 60 * 60_000
      const stalePinMs = NOW - 24 * 60 * 60_000
      const preTrimDiscMs = NOW - 4 * 60 * 60_000
      const postTrimDiscMs = NOW - 10 * 60_000
      const formatLocalTs = (ms: number): string => {
        const d = new Date(ms)
        const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
      }

      writeLog(
        'core-2026-12-12.log',
        [
          `time="${stamp(NOW - 30 * 60 * 60_000)}" level=info msg="[TCP] 198.18.0.1:44001(Cursor Helper) --> api2.cursor.sh:443 match ProcessPathRegex(^/Applications/Cursor主\\\\.app/) using 🎯 Cursor 主专用[稳定池·🇯🇵 日本 02]"`
        ],
        (NOW - 28 * 60 * 60_000) / 1000
      )
      writeLog(
        'app-2026-12-13.log',
        [
          `${new Date(stalePinMs).toISOString()} [CursorStablePool]: [🎯 Cursor 主专用] pinned 韩国KR-HY2`
        ],
        NOW / 1000
      )
      writeLog(
        'core-2026-12-14.log',
        [
          `time="${stamp(coreHeadMs)}" level=info msg="[TCP] 198.18.0.1:45001(Cursor Helper) --> api2.cursor.sh:443 match ProcessPathRegex(^/Applications/Cursor主\\\\.app/) using 🎯 Cursor 主专用[稳定池·🇯🇵 日本 V1]"`
        ],
        NOW / 1000
      )
      const hostDir = path.join(
        root,
        'Cursor-Zhu-data',
        'logs',
        '20261214T080000',
        'window1',
        'exthost',
        'anysphere.cursor-agent-host'
      )
      mkdirSync(hostDir, { recursive: true })
      const clientLog = path.join(hostDir, 'Cursor Agent Host.trim.log')
      writeFileSync(
        clientLog,
        [
          `${formatLocalTs(preTrimDiscMs - 300_000)} [info] Selected Agent Host turn runtime {"generationUUID":"11111111-1111-4111-8111-111111111111"}`,
          `${formatLocalTs(preTrimDiscMs)} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=11111111-1111-4111-8111-111111111111 decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Unavailable"}`,
          `${formatLocalTs(postTrimDiscMs - 300_000)} [info] Selected Agent Host turn runtime {"generationUUID":"22222222-2222-4222-8222-222222222222"}`,
          `${formatLocalTs(postTrimDiscMs)} [warning] [AGENT_ERROR_DIAGNOSTICS] requestId=22222222-2222-4222-8222-222222222222 decision=THROW RetriableError {"decision":"THROW RetriableError","transportFailureKind":"socket_reset","stallAborted":false,"abortOrigin":"none","connectCode":"Unavailable"}`
        ].join('\n') + '\n',
        'utf8'
      )
      utimesSync(clientLog, NOW / 1000, NOW / 1000)

      const evidence = await refresh()
      // 裁剪盲区内的 12-21 10:26 型历史断连绝不跨日嫁祸 韩国KR-HY2
      assert.equal(evidence.get('韩国KR-HY2'), undefined)
      // core 覆盖区间内的真实断连依然精准归属 🇯🇵 日本 V1
      assert.equal(evidence.get('🇯🇵 日本 V1')?.clientDisconnects24h, 1)
    })

    it('exposes cached 72h real-loss summaries from memory without disk IO', async () => {
      // 未载入台账前纯内存读取恒返回空对象
      assert.deepEqual(store.getCachedCursorNodeLosses(NOW), {})

      const evMs = NOW - 30 * 60_000
      const pinMs = NOW - 50 * 60_000
      const formatCoreTs = (ms: number): string => new Date(ms).toISOString()
      writeLog(
        'core-2026-12-14.log',
        [
          ...traffic('稳健节点', NOW - 3_000_000, 3000, 0).lines,
          `time="${formatCoreTs(evMs - 10_000)}" level=info msg="[TCP] 198.18.0.1:46001(Cursor) --> api2.cursor.sh:443 match ProcessPathRegex(/Applications/Cursor主\\\\.app/) using 🎯 Cursor 主专用[稳定池·短命节点]"`,
          `time="${formatCoreTs(evMs - 5_000)}" level=warning msg="[TCP] dial 🎯 Cursor 主专用 (match ProcessPathRegex) 198.18.0.1:46002(Cursor) --> api2.cursor.sh:443 error: dial tcp: connection reset by peer"`
        ],
        NOW / 1000
      )
      writeLog(
        'app-2026-12-14.log',
        [
          `${new Date(pinMs).toISOString()} [CursorStablePool]: [🎯 Cursor 主专用] pinned 短命节点`,
          `${new Date(evMs).toISOString()} [CursorStablePool]: [🎯 Cursor 主专用] pin lost on 短命节点, confirmed dead; switched to 稳健节点`
        ],
        NOW / 1000
      )

      const evidence = await refresh()
      const fromDefault = store.getCachedCursorNodeLosses(NOW)
      const fromExplicit = store.getCachedCursorNodeLosses(NOW, evidence)

      assert.deepEqual(fromDefault, fromExplicit)
      assert.equal(fromDefault['稳健节点']?.tier, 'proven')
      assert.equal(fromDefault['稳健节点']?.count72h, 0)
      assert.deepEqual(fromDefault['稳健节点']?.recentLosses, [])
      assert.equal(fromDefault['短命节点']?.count24h, 1)
      assert.equal(fromDefault['短命节点']?.count72h, 1)
      assert.deepEqual(fromDefault['短命节点']?.recentLosses, [{ atMs: evMs, kind: 'eviction' }])

      // warmCursorNodeEvidenceCache 预热磁盘既有台账 JSON（零日志扫描），幂等不抛错
      await store.warmCursorNodeEvidenceCache()
      assert.equal(store.getCachedCursorNodeEvidence(NOW).get('稳健节点')?.tier, 'proven')
    })

    it('merges live outage episodes with offline core-*.log transport-dial-failure replay idempotently without double counting', async () => {
      const index = buildProxyEndpointIndex([
        { name: '🇯🇵 日本 02', server: 'jp.tls.yytls.top', port: 27004 }
      ])
      store.setCursorEvidenceEndpointIndex(index)
      assert.equal(store.getCursorEvidenceEndpointIndex(), index)

      const wave1Start = NOW - 4 * 60 * 60_000
      const wave2Start = NOW - 1 * 60 * 60_000
      const lines: string[] = [...traffic('🇯🇵 日本 02', wave1Start - 10 * 60_000, 3000, 0).lines]
      for (const base of [wave1Start, wave2Start]) {
        for (let m = 0; m < 3; m += 1) {
          for (let c = 0; c < 2; c += 1) {
            const t = base + m * 60_000 + c * 1000
            lines.push(
              `time="${stamp(t)}" level=warning msg="[TCP] dial 🔍 Google (match Match) 198.18.0.1:${50000 + m * 10 + c}(Chrome) --> www.google.com:443 error: jp.tls.yytls.top:27004 connect error: context deadline exceeded"`
            )
          }
        }
      }
      writeLog('core-2026-12-14.log', lines, NOW / 1000)

      // 实时总线先在内存里记录第 2 波宕机，随后离线日志全量回放同一波 -> 双向 60m 幂等合并，严格计 2 次而非 3 次
      await refresh()
      const firstEv = store.getCachedCursorNodeEvidence(NOW).get('🇯🇵 日本 02')
      assert.equal(firstEv?.outages24h, 2)
      assert.equal(firstEv?.tier, 'bad')

      // 实时重复写入同一波（+10 分钟内）返回 false，不重复计数
      let dupCallbackCalled = false
      assert.equal(
        store.recordLiveProxyOutageEpisode('🇯🇵 日本 02', wave2Start + 5 * 60_000, () => {
          dupCallbackCalled = true
        }),
        false
      )
      assert.equal(dupCallbackCalled, false)
      assert.equal(store.getCachedCursorNodeEvidence(NOW).get('🇯🇵 日本 02')?.outages24h, 2)
      store.setCursorEvidenceEndpointIndex(undefined)
    })

    it('lazy-loads endpoint index before cold rebuild, persists offline outageTracker across incremental scans, and waits for cache warm before firing live callback', async () => {
      // 1) 未显式注入索引时通过 registerCursorEvidenceEndpointIndexLoader 按需加载，避免冷重建永久漏扫历史宕机
      const index = buildProxyEndpointIndex([
        { name: '🇯🇵 日本 02', server: 'jp.tls.yytls.top', port: 27004 }
      ])
      let loaderCalls = 0
      store.registerCursorEvidenceEndpointIndexLoader(async () => {
        loaderCalls += 1
        return index
      })
      const base = NOW - 10 * 60_000
      const makeFail = (atMs: number, port: number): string =>
        `time="${stamp(atMs)}" level=warning msg="[TCP] dial 🔍 Google (match Match) 198.18.0.1:${port}(Chrome) --> www.google.com:443 error: jp.tls.yytls.top:27004 connect error: context deadline exceeded"`

      // 第 1 批写入前 2 分钟（4 条连接，跨 2 分钟 < 3 分钟，尚未触发）
      const coreFile = writeLog(
        'core-2026-12-14.log',
        [
          makeFail(base, 51001),
          makeFail(base + 1000, 51002),
          makeFail(base + 60_000, 51003),
          makeFail(base + 61_000, 51004)
        ],
        NOW / 1000
      )
      const first = await refresh()
      assert.equal(loaderCalls, 1)
      assert.equal(first.get('🇯🇵 日本 02')?.outages24h ?? 0, 0)

      // 第 2 批增量追加第 3 分钟的 2 条连接 -> 持久化 offlineOutageTracker 跨增量扫描准确合成为 1 波宕机
      appendFileSync(
        coreFile,
        `${makeFail(base + 120_000, 51005)}\n${makeFail(base + 121_000, 51006)}\n`,
        'utf8'
      )
      const second = await refresh()
      assert.equal(second.get('🇯🇵 日本 02')?.outages24h, 1)

      // 2) 冷态（cachedLedger 未加载）调用 recordLiveProxyOutageEpisode：
      //    - 同一节点 60m 内跨重启重报被幂等去重，不双记、不误触发 onRecorded；
      //    - 新节点冷态写入先完成磁盘预热再落账，随后触发 onRecorded 且缓存立即可见 outages24h === 1。
      const coldStore = freshStore()
      let dupCallbackFired = false
      let newCallbackOutages = 0
      assert.equal(
        coldStore.recordLiveProxyOutageEpisode('🇯🇵 日本 02', NOW - 1000, () => {
          dupCallbackFired = true
        }),
        false
      )
      assert.equal(
        coldStore.recordLiveProxyOutageEpisode('🇹🇼 台湾 02', NOW - 1000, () => {
          newCallbackOutages =
            coldStore.getCachedCursorNodeEvidence(NOW).get('🇹🇼 台湾 02')?.outages24h ?? 0
        }),
        false
      )
      await coldStore.warmCursorNodeEvidenceCache()
      // 等待冷态异步落盘（writeFile + rename）完成，既验证持久化又避免下个用例 beforeEach 的 rmSync 撞上在途写盘
      const ledgerFile = path.join(dataDir, 'cursor-node-evidence.json')
      let persisted = false
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (existsSync(ledgerFile) && readFileSync(ledgerFile, 'utf8').includes('🇹🇼 台湾 02')) {
          persisted = true
          break
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10)
        })
      }
      assert.equal(persisted, true)
      assert.equal(dupCallbackFired, false)
      assert.equal(coldStore.getCachedCursorNodeEvidence(NOW).get('🇯🇵 日本 02')?.outages24h, 1)
      assert.equal(newCallbackOutages, 1)
      store.registerCursorEvidenceEndpointIndexLoader(undefined)
      store.setCursorEvidenceEndpointIndex(undefined)
    })

    it('caches historical exited Cursor session dirs (>24h old) for 30m while NEVER caching the latest active session dir (zero re-awakening blindness)', async () => {
      const exitedSessionDir = path.join(
        root,
        'Cursor-Latest-data',
        'logs',
        '20261210T010000',
        'window1',
        'exthost',
        'anysphere.cursor-agent-host'
      )
      const latestSessionDir = path.join(
        root,
        'Cursor-Latest-data',
        'logs',
        '20261212T010000',
        'window1',
        'exthost',
        'anysphere.cursor-agent-host'
      )
      mkdirSync(exitedSessionDir, { recursive: true })
      mkdirSync(latestSessionDir, { recursive: true })
      const exitedLog = path.join(exitedSessionDir, 'Cursor Agent Host.workspaceId-old.log')
      const latestLog = path.join(latestSessionDir, 'Cursor Agent Host.workspaceId-live.log')
      writeFileSync(exitedLog, '2026-12-10 01:00:00.000 [info] exited\n', 'utf8')
      writeFileSync(latestLog, '2026-12-12 01:00:00.000 [info] idle\n', 'utf8')
      const coldMtimeSec = (NOW - 48 * 60 * 60_000) / 1000
      utimesSync(exitedLog, coldMtimeSec, coldMtimeSec)
      utimesSync(latestLog, coldMtimeSec, coldMtimeSec)

      const cache = new Map<string, ColdSessionCacheEntry>()
      const first = await discoverCursorClientLogs(
        root,
        NOW,
        21 * DAY_MS,
        new Map(),
        undefined,
        undefined,
        cache
      )
      assert.equal(first.length, 2)
      // 仅历史退出目录入冷缓存，最新常驻会话目录即使闲置 48h 也永不入冷缓存
      assert.equal(cache.size, 1)

      // 闲置 48h 的常驻最新窗口突然恢复聊天（10m 实时热窗查询）-> 0ms 盲窗，立即被发现！
      appendFileSync(latestLog, '2026-12-14 12:01:00.000 [info] resumed\n', 'utf8')
      utimesSync(latestLog, (NOW + 60_000) / 1000, (NOW + 60_000) / 1000)
      const hotDiscovery = await discoverCursorClientLogs(
        root,
        NOW + 60_000,
        10 * 60_000,
        new Map(),
        undefined,
        undefined,
        cache
      )
      assert.equal(hotDiscovery.length, 1)
      assert.equal(hotDiscovery[0].filePath, latestLog)

      // 历史退出目录在 30 分钟冷缓存期内直接命中缓存；超过 30 分钟复查后自动重扫
      const extraExited = path.join(exitedSessionDir, 'Cursor Agent Host.workspaceId-extra.log')
      writeFileSync(extraExited, '2026-12-14 11:59:00.000 [info] extra\n', 'utf8')
      utimesSync(extraExited, (NOW + 60_000) / 1000, (NOW + 60_000) / 1000)
      const duringCache = await discoverCursorClientLogs(
        root,
        NOW + 60_000,
        21 * DAY_MS,
        new Map(),
        undefined,
        undefined,
        cache
      )
      assert.equal(duringCache.length, 2)

      const rechecked = await discoverCursorClientLogs(
        root,
        NOW + COLD_SESSION_RECHECK_INTERVAL_MS + 1000,
        21 * DAY_MS,
        new Map(),
        undefined,
        undefined,
        cache
      )
      assert.equal(rechecked.length, 3)
    })
  })
})
