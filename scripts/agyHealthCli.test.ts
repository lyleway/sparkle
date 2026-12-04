// [INPUT] agyHealthCli.mts（经 tsx 子进程真实运行）· testing/tempDirs::makeTempDir (POS: 脚本测试共用的临时目录) ·
//         agyHealthWorld（共用夹具）· src/main/core/sparkleAgyStallReplayWorld（真实卡死时间线与日志记录形状）
// [OUTPUT] （无导出，仅测试）
// [POS] 验收命令行的端到端契约：真实读日志目录、真实给出退出码——0 通过、1 未通过、2 无法判定。
//       日志目录与应用日志目录全部显式传入，不碰本机真实日志；卡死时间线用 2026-12-03 的真实形状。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { StallReplay } from '../src/main/core/sparkleAgyStallReplayWorld'
import { SECOND_MS, requestStart } from './agyHealthWorld'
import { makeTempDir } from './testing/tempDirs'

const requireSource = createRequire(import.meta.url)
const { TLS_STALL_15_06, generationAttemptRecord, replayTimes } = requireSource(
  '../src/main/core/sparkleAgyStallReplayWorld'
) as typeof import('../src/main/core/sparkleAgyStallReplayWorld')

const ROOT = path.resolve(import.meta.dirname, '..')
const TSX = path.join(ROOT, 'node_modules/.bin/tsx')
const CLI = path.join(ROOT, 'scripts/agyHealthCli.mts')
const MINUTE_MS = 60 * SECOND_MS

interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

interface Scenario {
  /** agy 会话日志的内容；undefined 表示不建这个目录。 */
  agyLog: string | undefined
  /** Sparkle 应用日志的内容；undefined 表示不建这个目录。 */
  appLog: string | undefined
  /** 回溯的小时数；默认 1。 */
  hours?: string
}

/** 把场景写进临时目录，用真实命令行跑一遍。 */
function runScenario({ agyLog, appLog, hours = '1' }: Scenario): Promise<CliResult> {
  const root = makeTempDir('agy-health-')
  const agyDir = path.join(root, 'agy')
  const appDir = path.join(root, 'app')
  if (agyLog !== undefined) {
    mkdirSync(agyDir)
    writeFileSync(path.join(agyDir, 'session-1.log'), agyLog)
  }
  if (appLog !== undefined) {
    mkdirSync(appDir)
    writeFileSync(path.join(appDir, 'app-today.log'), appLog)
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      TSX,
      [CLI, '--hours', hours, '--agy-log-dir', agyDir, '--sparkle-log-dir', appDir],
      { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } }
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

/**
 * 半小时前开始的一段卡死，加上足量的请求起始记录。真实时间线取到第 91 秒为止：
 * 出口一换，卡死就该停下（换出口之后还在失败，那是新出口自己卡死，会算成另一段）。
 */
const STALL_ONSET = Date.now() - 30 * MINUTE_MS
const STALL_UNTIL_SWITCH: StallReplay = {
  ...TLS_STALL_15_06,
  offsetsSec: TLS_STALL_15_06.offsetsSec.filter((offset) => offset <= 91)
}
const BUSY_AGY_LOG = [
  ...Array.from({ length: 12 }, (_, index) => requestStart(STALL_ONSET - (index + 1) * MINUTE_MS)),
  ...replayTimes(STALL_UNTIL_SWITCH, STALL_ONSET).map(generationAttemptRecord)
].join('\n')
const QUIET_AGY_LOG = Array.from({ length: 12 }, (_, index) =>
  requestStart(STALL_ONSET + index * MINUTE_MS)
).join('\n')
/** 第 30 秒判得出卡死，第 100 秒守卫换出口：70 秒，在预算之内。 */
const GUARD_SWITCH_LOG = `${new Date(STALL_ONSET + 100 * SECOND_MS).toISOString()} [SparkleAgyLiveness]: pin A stalling real requests, switched to B (tested 2, proven); real agy check next`

describe('agyHealthCli', { concurrency: true }, () => {
  it('exits 0 when the stall was handled within the budget', async () => {
    const result = await runScenario({ agyLog: BUSY_AGY_LOG, appLog: GUARD_SWITCH_LOG })

    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /\[handled\]/)
    assert.match(result.stdout, /验收：通过/)
  })

  it('exits 1 when a stall drew no reaction', async () => {
    const result = await runScenario({ agyLog: BUSY_AGY_LOG, appLog: 'nothing about the exit\n' })

    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /\[unhandled\]/)
    assert.match(result.stdout, /验收：未通过/)
  })

  it('exits 0 for a window in which agy was busy and nothing stalled', async () => {
    const result = await runScenario({ agyLog: QUIET_AGY_LOG, appLog: 'nothing about the exit\n' })

    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /窗口内没有出现卡死/)
  })

  it('exits 2 instead of passing when it saw too few requests to say anything', async () => {
    const result = await runScenario({
      agyLog: requestStart(STALL_ONSET),
      appLog: 'nothing about the exit\n'
    })

    assert.equal(result.code, 2, result.stdout + result.stderr)
    assert.match(result.stdout, /验收：无法判定/)
  })

  it('exits 2 and names the missing logs when there is nothing to read', async () => {
    const result = await runScenario({ agyLog: undefined, appLog: undefined })

    assert.equal(result.code, 2, result.stdout + result.stderr)
    assert.match(result.stdout, /无法验收：没有找到窗口内的 agy 会话日志/)
  })

  it('exits 2 for a window that is not a positive number of hours', async () => {
    const result = await runScenario({ agyLog: QUIET_AGY_LOG, appLog: 'x\n', hours: '-3' })

    assert.equal(result.code, 2, result.stdout + result.stderr)
    assert.match(result.stderr, /--hours 必须是正数/)
  })
})
