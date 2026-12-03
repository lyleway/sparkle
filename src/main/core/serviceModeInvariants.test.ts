import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { makeTempDir } from '../../../scripts/testing/tempDirs'

// 两条设计约束靠「只有一处」成立：改回非服务模式只有执行者一个出口，管理员授权框只有一个构造入口。
// 约束写在测试里，以后有人新增旁路会立刻失败，而不是等到现场再出一次事故。

const mainRoot = path.join(__dirname, '..')

/** 测试与测试夹具不是生产代码，不受这些约束。 */
const testOnlySource = /(\.test|World|Fixtures|Harness|Rig)\.ts$/

const executorFile = 'core/serviceModeFallback.ts'

/** 把内核权限模式写成 elevated：对象字面量与属性赋值两种写法（解构默认值是读取，不算）。 */
const elevatedModeWrite = /(?:\bcorePermissionMode\s*:|\.corePermissionMode\s*=)\s*['"]elevated['"]/

/** macOS 管理员授权框的脚本片段。 */
const administratorPrompt = /with administrator privileges/

/** 授权框的唯一构造入口，与「用户主动更新时安装 pkg」这一处独立用法（一次性、装完即退出）。 */
const administratorPromptFiles = ['resolve/autoUpdater.ts', 'utils/elevationCommandCore.ts']

function productionSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      return productionSources(fullPath)
    }
    return entry.name.endsWith('.ts') && !testOnlySource.test(entry.name) ? [fullPath] : []
  })
}

/** 只看会执行的代码：注释里提到这些字眼不算旁路。 */
function hasCodeMatching(file: string, pattern: RegExp): boolean {
  return readFileSync(file, 'utf8')
    .split('\n')
    .some((line) => !/^\s*(\/\/|\/\*|\*)/.test(line) && pattern.test(line))
}

function filesWithCode(root: string, pattern: RegExp): string[] {
  return productionSources(root)
    .filter((file) => hasCodeMatching(file, pattern))
    .map((file) => path.relative(root, file))
    .sort()
}

describe('the source scanner', () => {
  it('reports code in production files, and ignores comments, tests and test fixtures', () => {
    const root = makeTempDir('mode-invariants-')
    mkdirSync(path.join(root, 'nested'))
    writeFileSync(path.join(root, 'a.ts'), "patch({ corePermissionMode: 'elevated' })\n")
    writeFileSync(path.join(root, 'nested', 'b.ts'), "config.corePermissionMode = 'elevated'\n")
    writeFileSync(
      path.join(root, 'c.ts'),
      "// corePermissionMode: 'elevated'\n * corePermissionMode: 'elevated'\n"
    )
    writeFileSync(path.join(root, 'd.ts'), "const { corePermissionMode = 'elevated' } = config\n")
    writeFileSync(path.join(root, 'e.test.ts'), "patch({ corePermissionMode: 'elevated' })\n")
    writeFileSync(path.join(root, 'fWorld.ts'), "patch({ corePermissionMode: 'elevated' })\n")
    writeFileSync(path.join(root, 'g.md'), "corePermissionMode: 'elevated'\n")

    assert.deepEqual(filesWithCode(root, elevatedModeWrite), ['a.ts', path.join('nested', 'b.ts')])
  })
})

describe('switching the core away from service mode', () => {
  it('is written in exactly one place: the service-unavailable executor', () => {
    assert.deepEqual(filesWithCode(mainRoot, elevatedModeWrite), [executorFile])
  })
})

describe('the macOS administrator prompt', () => {
  it('is only built by the elevation command core, plus the one-shot pkg installer', () => {
    assert.deepEqual(filesWithCode(mainRoot, administratorPrompt), administratorPromptFiles)
  })
})
