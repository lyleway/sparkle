// [INPUT] testing/tempDirs::makeTempDir (POS: 脚本测试共用的临时目录，退出时自动删除) ·
//         v8CoverageCli.mts（被测的命令行入口，经 tsx 子进程运行）· v8CoverageCore.ts（被它判定的规则）
// [OUTPUT] （无导出，仅测试）
// [POS] 函数级覆盖率命令行的出口测试，也是 v8CoverageCore 规则对真实 V8 输出的核对：在临时目录里写一个只调用了一个导出函数的小模块，
//       用 `NODE_V8_COVERAGE` 真实录一份覆盖率，再让命令行判它——导出 getter 与包装函数没有被算成函数（Node 或 esbuild 升级让
//       转译产物的形状变了，这里先红，而不是让噪声悄悄回来）；低于阈值、目标没被加载、目录里没有覆盖率文件、参数不对都以 1 退出。
import assert from 'node:assert/strict'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { before, describe, it } from 'node:test'
import { makeTempDir } from './testing/tempDirs'

const ROOT = path.resolve(import.meta.dirname, '..')
const TSX = path.join(ROOT, 'node_modules/.bin/tsx')
const CLI = path.join(ROOT, 'scripts/v8CoverageCli.mts')

const SAMPLE_MODULE = `export const unusedConst = 1
export function used(): number {
  return 1
}
export function unused(): number {
  return 2
}
export const arrow = (): number => 3
`
const ENTRY = `import { used } from './sample'
used()
`

function runCli(...args: string[]): SpawnSyncReturns<string> {
  return spawnSync(TSX, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' })
}

describe('v8CoverageCli.mts', () => {
  let coverageDir: string
  let target: string

  before(() => {
    const dir = makeTempDir('v8-coverage-cli-')
    writeFileSync(path.join(dir, 'sample.ts'), SAMPLE_MODULE)
    writeFileSync(path.join(dir, 'main.ts'), ENTRY)
    coverageDir = path.join(dir, 'coverage')
    const recorded = spawnSync(TSX, [path.join(dir, 'main.ts')], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, NODE_V8_COVERAGE: coverageDir }
    })
    assert.equal(recorded.status, 0, recorded.stderr)
    target = `${path.basename(dir)}/sample.ts`
  })

  it('只数真实函数：三个声明（一个被调用）各算一次，导出表 getter 与包装函数不计入', () => {
    const result = runCli(coverageDir, '--min=0.3', target)

    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /函数 1\/3 \(33\.3%\)/)
    assert.match(result.stdout, /ok +x1 +used\n/)
    assert.match(result.stdout, /NEVER +x0 +unused\n/)
    assert.match(result.stdout, /NEVER +x0 +\(anonymous\)\n/)
    assert.equal(result.stdout.match(/ used\n/g)?.length, 1)
    assert.doesNotMatch(result.stdout, /unusedConst/)
  })

  it('pnpm 转交过来的分隔符 `--` 不会被当成目录', () => {
    const result = runCli('--', coverageDir, '--min=0.3', target)

    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /函数 1\/3 \(33\.3%\)/)
  })

  it('低于默认阈值与没被任何测试加载的目标一起列出，并以 1 退出', () => {
    const result = runCli(coverageDir, target, 'src/never/loaded.ts')

    assert.equal(result.status, 1)
    assert.match(result.stdout, /没有任何测试加载过这个文件/)
    assert.match(
      result.stderr,
      /函数覆盖率低于 0\.9 或未被加载：.*sample\.ts、src\/never\/loaded\.ts/
    )
  })

  it('没有目标、阈值不合法、目录里没有覆盖率文件都不会静默通过', () => {
    const emptyDir = path.join(makeTempDir('v8-coverage-empty-'), 'none')
    mkdirSync(emptyDir)

    const noTarget = runCli(coverageDir)
    const badMin = runCli(coverageDir, '--min=2', target)
    const emptyCoverage = runCli(emptyDir, target)

    assert.equal(noTarget.status, 1)
    assert.match(noTarget.stderr, /用法/)
    assert.equal(badMin.status, 1)
    assert.match(badMin.stderr, /--min 必须是 0 到 1 之间的数/)
    assert.equal(emptyCoverage.status, 1)
    assert.match(emptyCoverage.stderr, /里没有覆盖率文件/)
  })
})
