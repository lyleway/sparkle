// [INPUT] 调用方读入的 V8 覆盖率 JSON（`NODE_V8_COVERAGE` 目录里每个进程一份，本模块自己不碰文件系统与进程）
// [OUTPUT] V8CoverageDump · FunctionStat · FileFunctionCoverage · summarizeFunctionCoverage · formatFunctionCoverage · isBelowThreshold
// [POS] 「这个文件里的函数到底有没有被测试真的执行过」的判定：按函数而不是按行统计，因为 tsx 转译产生的运行时辅助函数、
//       导出表 getter 与模块包装函数会让从未被调用的模块显示出很高的行覆盖率。目标文件根本没被任何测试加载时按 0% 判，
//       不会因为「没扫到」而通过；函数级之外附带每个函数里从未执行的分支块数（if / else 臂、短路右操作数、catch 等），
//       用来看出「函数被调用了但关键分支没走到」。
export interface V8Range {
  startOffset: number
  endOffset: number
  count: number
}

export interface V8FunctionCoverage {
  functionName: string
  ranges: V8Range[]
  isBlockCoverage: boolean
}

export interface V8ScriptCoverage {
  url: string
  functions: V8FunctionCoverage[]
}

export interface V8CoverageDump {
  result: V8ScriptCoverage[]
}

export interface FunctionStat {
  name: string
  offset: number
  calls: number
  uncoveredBlocks: number
}

export interface FileFunctionCoverage {
  target: string
  /** 目标文件是否出现在任何一份覆盖率里；没出现说明没有测试加载过它。 */
  loaded: boolean
  functions: FunctionStat[]
  called: number
  total: number
  /** 被调用过的函数占比；没有可统计的函数（或没加载）时为 0。 */
  ratio: number
  uncoveredBlocks: number
}

interface MergedFunction {
  name: string
  start: number
  end: number
  ranges: Map<string, V8Range>
}

/** esbuild 的运行时辅助函数（`__name`、`__export`、`__toESM` 等）不是仓库代码。 */
const TRANSPILE_HELPER = /^__/
/** `__copyProps` 里按属性转发的 getter，名字是 `get`，体积很小；真实代码里的 `get` 方法远大于这个长度。 */
const FORWARDING_GETTER_NAME = 'get'
const FORWARDING_GETTER_MAX_LENGTH = 40
/** 导出表里每个导出对应一个 `名字: () => 名字` 的 getter，V8 报告的范围恰好比名字多 4 个字符；真实函数都有函数体，不会命中。 */
const EXPORT_GETTER_OVERHEAD = 4

/** 去掉 `file://` 前缀与查询串，只留文件路径，便于按路径后缀匹配。 */
function toFilePath(url: string): string {
  const withoutQuery = url.split(/[?#]/, 1)[0]
  return withoutQuery.startsWith('file://') ? withoutQuery.slice('file://'.length) : withoutQuery
}

function matchesTarget(url: string, target: string): boolean {
  return toFilePath(url).endsWith(`/${target}`)
}

/** 转译产物里不属于仓库代码、又能凭名字与范围单独认出来的函数：脚本包装函数、辅助函数、转发 getter 与导出 getter。 */
function isTranspileArtifact(fn: V8FunctionCoverage): boolean {
  const own = fn.ranges[0]
  if (!own) return true
  const length = own.endOffset - own.startOffset
  const name = fn.functionName
  if (name === '') return own.startOffset === 0
  if (TRANSPILE_HELPER.test(name)) return true
  if (name === FORWARDING_GETTER_NAME && length <= FORWARDING_GETTER_MAX_LENGTH) return true
  return fn.ranges.length === 1 && length === name.length + EXPORT_GETTER_OVERHEAD
}

/** 同一份源码在各进程里转译结果一致，偏移量就是稳定的身份；各进程的计数相加。 */
function mergeFunctions(scripts: readonly V8ScriptCoverage[]): MergedFunction[] {
  const merged = new Map<string, MergedFunction>()
  for (const script of scripts) {
    for (const fn of script.functions) {
      if (isTranspileArtifact(fn)) continue
      const own = fn.ranges[0]
      const key = `${fn.functionName}@${own.startOffset}`
      const entry = merged.get(key) ?? {
        name: fn.functionName,
        start: own.startOffset,
        end: own.endOffset,
        ranges: new Map<string, V8Range>()
      }
      for (const range of fn.ranges) {
        const rangeKey = `${range.startOffset}-${range.endOffset}`
        const seen = entry.ranges.get(rangeKey)
        entry.ranges.set(rangeKey, { ...range, count: (seen?.count ?? 0) + range.count })
      }
      merged.set(key, entry)
    }
  }
  return [...merged.values()]
}

/** 转译后的用户代码被包在一个匿名函数里，它包住文件里其余所有函数；真实的匿名回调不会包住全部其他函数。 */
function dropBodyWrapper(functions: MergedFunction[]): MergedFunction[] {
  const wrappers = functions.filter(
    (candidate) =>
      candidate.name === '' &&
      functions.every(
        (other) =>
          other === candidate || (candidate.start <= other.start && other.end <= candidate.end)
      )
  )
  const outermost = wrappers.reduce<MergedFunction | undefined>(
    (best, candidate) =>
      !best || candidate.end - candidate.start > best.end - best.start ? candidate : best,
    undefined
  )
  return functions.filter((candidate) => candidate !== outermost)
}

function toStat(entry: MergedFunction): FunctionStat {
  const [own, ...nested] = [...entry.ranges.values()].sort(
    (a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset
  )
  return {
    name: entry.name || '(anonymous)',
    offset: entry.start,
    calls: own.count,
    uncoveredBlocks: nested.filter((range) => range.count === 0).length
  }
}

function summarizeTarget(target: string, dumps: readonly V8CoverageDump[]): FileFunctionCoverage {
  const scripts = dumps.flatMap((dump) =>
    dump.result.filter((script) => matchesTarget(script.url, target))
  )
  const functions = dropBodyWrapper(mergeFunctions(scripts))
    .map(toStat)
    .sort((a, b) => a.offset - b.offset)
  const called = functions.filter((fn) => fn.calls > 0).length
  return {
    target,
    loaded: scripts.length > 0,
    functions,
    called,
    total: functions.length,
    ratio: functions.length === 0 ? 0 : called / functions.length,
    uncoveredBlocks: functions.reduce((sum, fn) => sum + fn.uncoveredBlocks, 0)
  }
}

export function summarizeFunctionCoverage(
  dumps: readonly V8CoverageDump[],
  targets: readonly string[]
): FileFunctionCoverage[] {
  return targets.map((target) => summarizeTarget(target, dumps))
}

export function isBelowThreshold(report: FileFunctionCoverage, minRatio: number): boolean {
  return !report.loaded || report.ratio < minRatio
}

export function formatFunctionCoverage(reports: readonly FileFunctionCoverage[]): string {
  const lines: string[] = []
  for (const report of reports) {
    if (!report.loaded) {
      lines.push(`${report.target}: 没有任何测试加载过这个文件（按 0% 计）`)
      continue
    }
    const percent = (report.ratio * 100).toFixed(1)
    lines.push(
      `${report.target}: 函数 ${report.called}/${report.total} (${percent}%) · 未执行的分支块 ${report.uncoveredBlocks}`
    )
    for (const fn of report.functions) {
      const mark = fn.calls > 0 ? '  ok   ' : '  NEVER'
      const blocks = fn.uncoveredBlocks > 0 ? ` · 分支块未执行 ${fn.uncoveredBlocks}` : ''
      lines.push(`${mark} x${fn.calls}  ${fn.name}${blocks}`)
    }
  }
  return lines.join('\n')
}
