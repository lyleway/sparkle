// [INPUT] v8CoverageCore::summarizeFunctionCoverage/formatFunctionCoverage/isBelowThreshold (POS: 按函数判定测试有没有真的执行过某个文件)
// [OUTPUT] （无导出，仅测试）
// [POS] 函数级覆盖率判定的规则测试：夹具的形状照搬真实 V8 输出（脚本包装函数、用户代码包装函数、辅助函数、导出 getter、
//       真实函数各占一条），逐条验证哪些不计入、多进程怎么合并、分支块怎么数、没加载的文件怎么判。真实 V8 输出是否仍是这个形状，
//       由 v8CoverageCli.test.ts 在真实进程上核对。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  formatFunctionCoverage,
  isBelowThreshold,
  summarizeFunctionCoverage,
  type FileFunctionCoverage,
  type V8CoverageDump,
  type V8FunctionCoverage
} from './v8CoverageCore'

const TARGET = 'src/main/service/sample.ts'
const URL_OF_TARGET = `file:///repo/${TARGET}`

function fn(
  name: string,
  start: number,
  end: number,
  count: number,
  nested: Array<[number, number, number]> = []
): V8FunctionCoverage {
  return {
    functionName: name,
    isBlockCoverage: true,
    ranges: [
      { startOffset: start, endOffset: end, count },
      ...nested.map(([s, e, c]) => ({ startOffset: s, endOffset: e, count: c }))
    ]
  }
}

/** 导出表里 `名字: () => 名字` 的 getter：V8 报告的范围比名字多 4 个字符。 */
function exportGetter(name: string, start: number, count: number): V8FunctionCoverage {
  return fn(name, start, start + name.length + 4, count)
}

function dump(url: string, functions: V8FunctionCoverage[]): V8CoverageDump {
  return { result: [{ url, functions }] }
}

describe('summarizeFunctionCoverage', () => {
  it('转译产物（脚本包装、用户代码包装、辅助函数、转发与导出 getter）不计入，真实函数与匿名回调计入', () => {
    const [report] = summarizeFunctionCoverage(
      [
        dump(URL_OF_TARGET, [
          fn('', 0, 5000, 1),
          fn('', 57, 1500, 1, [[1400, 1490, 0]]),
          fn('__name', 261, 327, 40),
          fn('__export', 341, 431, 1),
          fn('get', 636, 649, 3),
          exportGetter('probe', 700, 0),
          exportGetter('unusedConst', 720, 0),
          fn('probe', 900, 1100, 2),
          fn('', 1120, 1200, 0),
          fn('get', 1210, 1400, 1)
        ])
      ],
      [TARGET]
    )

    assert.deepEqual(
      report.functions.map((item) => [item.name, item.calls]),
      [
        ['probe', 2],
        ['(anonymous)', 0],
        ['get', 1]
      ]
    )
    assert.equal(report.called, 2)
    assert.equal(report.total, 3)
    assert.equal(report.ratio, 2 / 3)
  })

  it('匿名回调只要没包住文件里全部函数就是真实函数，不会被当成用户代码包装', () => {
    const [report] = summarizeFunctionCoverage(
      [
        dump(URL_OF_TARGET, [
          fn('', 57, 1500, 1),
          fn('', 200, 400, 1),
          fn('inner', 250, 300, 1),
          fn('probe', 500, 600, 0)
        ])
      ],
      [TARGET]
    )

    assert.deepEqual(
      report.functions.map((item) => item.name),
      ['(anonymous)', 'inner', 'probe']
    )
  })

  it('有函数体的短函数不会被当成导出 getter', () => {
    const [report] = summarizeFunctionCoverage(
      [dump(URL_OF_TARGET, [fn('ab', 100, 140, 1), fn('ab', 200, 206, 0, [[202, 204, 0]])])],
      [TARGET]
    )

    assert.deepEqual(
      report.functions.map((item) => [item.name, item.offset]),
      [
        ['ab', 100],
        ['ab', 200]
      ]
    )
  })

  it('多个进程的覆盖率按函数合并：任一进程调用过就算调用过，调用次数相加', () => {
    const [report] = summarizeFunctionCoverage(
      [
        dump(URL_OF_TARGET, [fn('alpha', 100, 200, 0), fn('beta', 300, 400, 2)]),
        dump(URL_OF_TARGET, [fn('alpha', 100, 200, 5), fn('beta', 300, 400, 0)])
      ],
      [TARGET]
    )

    assert.deepEqual(
      report.functions.map((item) => [item.name, item.calls]),
      [
        ['alpha', 5],
        ['beta', 2]
      ]
    )
    assert.equal(report.ratio, 1)
  })

  it('函数里从未执行的分支块单独统计，另一个进程走到的分支块不算未执行', () => {
    const [report] = summarizeFunctionCoverage(
      [
        dump(URL_OF_TARGET, [
          fn('decide', 100, 400, 4, [
            [120, 160, 0],
            [200, 260, 0],
            [300, 350, 4]
          ])
        ]),
        dump(URL_OF_TARGET, [
          fn('decide', 100, 400, 1, [
            [120, 160, 1],
            [200, 260, 0],
            [300, 350, 1]
          ])
        ])
      ],
      [TARGET]
    )

    assert.equal(report.functions[0].uncoveredBlocks, 1)
    assert.equal(report.uncoveredBlocks, 1)
  })

  it('目标文件没被任何测试加载时按未加载处理，而不是当作没有函数而通过', () => {
    const [report] = summarizeFunctionCoverage(
      [dump('file:///repo/src/main/service/other.ts', [fn('alpha', 100, 200, 3)])],
      [TARGET]
    )

    assert.equal(report.loaded, false)
    assert.equal(report.total, 0)
    assert.equal(report.ratio, 0)
    assert.equal(isBelowThreshold(report, 0), true)
    assert.match(formatFunctionCoverage([report]), /没有任何测试加载过这个文件/)
  })

  it('路径按目录边界后缀匹配，带查询串的 URL 也能匹配，文件名相似的不误中', () => {
    const [matched, shortTarget] = summarizeFunctionCoverage(
      [
        dump(`${URL_OF_TARGET}?tsx-namespace=1`, [fn('alpha', 100, 200, 1)]),
        dump('file:///repo/src/main/service/notsample.ts', [fn('beta', 100, 200, 1)])
      ],
      [TARGET, 'sample.ts']
    )

    assert.equal(matched.loaded, true)
    assert.deepEqual(
      matched.functions.map((item) => item.name),
      ['alpha']
    )
    assert.equal(shortTarget.loaded, true)
    assert.deepEqual(
      shortTarget.functions.map((item) => item.name),
      ['alpha']
    )
  })
})

describe('isBelowThreshold', () => {
  const report = (called: number, total: number): FileFunctionCoverage => ({
    target: TARGET,
    loaded: true,
    functions: [],
    called,
    total,
    ratio: total === 0 ? 0 : called / total,
    uncoveredBlocks: 0
  })

  it('正好等于阈值不算低于，略低于才算', () => {
    assert.equal(isBelowThreshold(report(9, 10), 0.9), false)
    assert.equal(isBelowThreshold(report(89, 100), 0.9), true)
  })

  it('已加载但没有任何可统计的函数时按低于阈值处理', () => {
    assert.equal(isBelowThreshold(report(0, 0), 0.9), true)
  })
})

describe('formatFunctionCoverage', () => {
  it('列出每个函数的调用次数，从未调用的标 NEVER，并带上函数级汇总', () => {
    const reports = summarizeFunctionCoverage(
      [dump(URL_OF_TARGET, [fn('alpha', 100, 200, 3, [[120, 150, 0]]), fn('beta', 300, 400, 0)])],
      [TARGET]
    )

    const text = formatFunctionCoverage(reports)

    assert.match(text, /函数 1\/2 \(50\.0%\) · 未执行的分支块 1/)
    assert.match(text, /ok +x3 +alpha · 分支块未执行 1/)
    assert.match(text, /NEVER +x0 +beta/)
  })
})
