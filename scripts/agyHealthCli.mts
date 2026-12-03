// [INPUT] agyHealthCore::assessEpisodes/collectStalls/countExitRequests/findStallEpisodes/formatHealthReport/parseSparkleAgyLog (POS: agy 出口卡死的事后验收) ·
//         本机文件系统（只读：agy 会话日志目录、Sparkle 应用日志目录）· 命令行参数 --hours / --agy-log-dir / --sparkle-log-dir
// [OUTPUT] （无导出，仅命令行入口）：在 stdout 打印验收报告；退出码 0 通过 / 1 未通过 / 2 无法判定（没有可读的日志、窗口内请求记录太少）
// [POS] agy 出口卡死的验收入口：`pnpm run verify:agy-health [--hours 24]`。只读：不连内核、不碰配置、不发任何请求，
//       读 agy 会话日志找出每一段卡死，读 Sparkle 应用日志核对它是否在预算内被换掉出口（判定与预算见 agyHealthCore）。
//       默认读 agy 官方 CLI 的日志目录与 Agy 管家的启动日志目录；`--agy-log-dir`（可重复）换掉它们，`--sparkle-log-dir` 换掉应用日志目录。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assessEpisodes,
  collectStalls,
  countExitRequests,
  findStallEpisodes,
  formatHealthReport,
  parseSparkleAgyLog
} from './agyHealthCore'

const HOUR_MS = 3_600_000
const DEFAULT_HOURS = 24
/** 日志文件的修改时间可能比里面最后一条记录晚一点：多留一点余量，免得刚好在窗口边缘的记录被漏掉。 */
const MTIME_SLACK_MS = 10 * 60_000

function option(args: readonly string[], name: string): string[] {
  const values: string[] = []
  args.forEach((arg, index) => {
    if (arg === name && args[index + 1] !== undefined) {
      values.push(args[index + 1])
    }
  })
  return values
}

/** 窗口内写过的日志文件；目录不存在、读不了就当没有。 */
function recentLogs(dir: string, sinceMs: number): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.log'))
      .map((name) => path.join(dir, name))
      .filter((file) => statSync(file).mtimeMs >= sinceMs - MTIME_SLACK_MS)
  } catch {
    return []
  }
}

const args = process.argv.slice(2)
const hours = Number(option(args, '--hours')[0] ?? DEFAULT_HOURS)
if (!Number.isFinite(hours) || hours <= 0) {
  console.error('--hours 必须是正数')
  process.exit(2)
}
const home = os.homedir()
const agyLogDirs = option(args, '--agy-log-dir')
const agyDirs =
  agyLogDirs.length > 0
    ? agyLogDirs
    : [
        path.join(home, '.gemini', 'antigravity-cli', 'log'),
        path.join(home, '.cache', 'agy-tools', 'launch-logs')
      ]
const sparkleDir =
  option(args, '--sparkle-log-dir')[0] ??
  path.join(home, 'Library', 'Application Support', 'sparkle', 'logs')

const untilMs = Date.now()
const sinceMs = untilMs - hours * HOUR_MS
const agyFiles = agyDirs.flatMap((dir) => recentLogs(dir, sinceMs))
const sparkleFiles = recentLogs(sparkleDir, sinceMs)
if (agyFiles.length === 0 || sparkleFiles.length === 0) {
  console.log(
    `无法验收：${agyFiles.length === 0 ? `没有找到窗口内的 agy 会话日志（${agyDirs.join('、')}）` : `没有找到窗口内的 Sparkle 应用日志（${sparkleDir}）`}`
  )
  process.exit(2)
}

const window = { sinceMs, untilMs }
const agyTexts = agyFiles.map((file) => readFileSync(file, 'utf8'))
const stalls = collectStalls(agyTexts, window)
const { changes, warnings } = parseSparkleAgyLog(
  sparkleFiles.map((file) => readFileSync(file, 'utf8')).join('\n')
)
const report = formatHealthReport(
  assessEpisodes(findStallEpisodes(stalls, changes), changes, warnings),
  window,
  (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false }),
  countExitRequests(agyTexts, window)
)
console.log(report.lines.join('\n'))
process.exit({ pass: 0, fail: 1, inconclusive: 2 }[report.verdict])
