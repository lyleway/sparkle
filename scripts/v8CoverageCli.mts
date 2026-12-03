// [INPUT] v8CoverageCore::summarizeFunctionCoverage/formatFunctionCoverage/isBelowThreshold (POS: 按函数判定测试有没有真的执行过某个文件) ·
//         node:fs · `NODE_V8_COVERAGE` 目录里的 `coverage-*.json`
// [OUTPUT] （无导出，仅命令行入口）：每个目标文件打印函数级汇总与未调用的函数；任一目标没被加载或函数覆盖率低于阈值时以 1 退出，否则 0
// [POS] 函数级覆盖率的命令行入口：`pnpm run check:fn-coverage -- <覆盖率目录> [--min=0.9] <源码路径…>`。
//       覆盖率目录由 `NODE_V8_COVERAGE=<目录> pnpm exec tsx --test <测试文件…>` 生成；源码路径写仓库相对路径，按目录边界后缀匹配。
//       阈值默认 0.9。用法不对（缺目录、缺目标、目录里没有覆盖率文件、阈值不是 0 到 1 的数）同样以 1 退出，不会静默通过。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  formatFunctionCoverage,
  isBelowThreshold,
  summarizeFunctionCoverage,
  type V8CoverageDump
} from './v8CoverageCore'

const DEFAULT_MIN_RATIO = 0.9
const MIN_FLAG = '--min='

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

// `pnpm run check:fn-coverage -- …` 会把分隔符 `--` 原样转交过来，它既不是目录也不是目标。
const args = process.argv.slice(2).filter((arg) => arg !== '--')
const minFlag = args.find((arg) => arg.startsWith(MIN_FLAG))
const [directory, ...targets] = args.filter((arg) => arg !== minFlag)
const minRatio = minFlag ? Number(minFlag.slice(MIN_FLAG.length)) : DEFAULT_MIN_RATIO

if (!directory || targets.length === 0) {
  fail('用法：check:fn-coverage <覆盖率目录> [--min=0.9] <源码路径…>')
}
if (!Number.isFinite(minRatio) || minRatio < 0 || minRatio > 1) {
  fail(`--min 必须是 0 到 1 之间的数，收到 ${minFlag}`)
}

const dumps: V8CoverageDump[] = readdirSync(directory)
  .filter((name) => name.endsWith('.json'))
  .map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')) as V8CoverageDump)
if (dumps.length === 0) {
  fail(`${directory} 里没有覆盖率文件：先用 NODE_V8_COVERAGE 跑测试`)
}

const reports = summarizeFunctionCoverage(dumps, targets)
console.log(formatFunctionCoverage(reports))

const below = reports.filter((report) => isBelowThreshold(report, minRatio))
if (below.length > 0) {
  fail(
    `\n函数覆盖率低于 ${minRatio} 或未被加载：${below.map((report) => report.target).join('、')}`
  )
}
