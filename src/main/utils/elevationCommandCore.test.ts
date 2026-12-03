import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { buildElevationInvocation } from './elevationCommandCore'

const adminSuffix = ' with administrator privileges'

describe('buildElevationInvocation', () => {
  it('asks osascript for an administrator shell on macOS', () => {
    assert.deepEqual(
      buildElevationInvocation('darwin', '/Applications/Sparkle.app/sparkle-service', [
        'service',
        'install'
      ]),
      {
        file: 'osascript',
        args: [
          '-e',
          `do shell script "'/Applications/Sparkle.app/sparkle-service' 'service' 'install'"${adminSuffix}`
        ]
      }
    )
  })

  it('escapes quotes and backslashes for both AppleScript and sh on macOS', () => {
    const { args } = buildElevationInvocation('darwin', 'sh', ['-c', `echo "it's" \\n`])

    assert.equal(args[1], `do shell script "'sh' '-c' 'echo \\"it'\\\\''s\\" \\\\n'"${adminSuffix}`)
  })

  it('passes the command and arguments straight to pkexec on Linux', () => {
    assert.deepEqual(buildElevationInvocation('linux', '/usr/bin/sparkle-service', ['service']), {
      file: 'pkexec',
      args: ['/usr/bin/sparkle-service', 'service']
    })
  })

  it(
    'delivers hostile arguments to the target command byte for byte (real AppleScript + sh, no privileges)',
    { skip: process.platform !== 'darwin' },
    () => {
      const hostile = [
        'plain',
        'with space',
        `it's`,
        '"double"',
        'back\\slash',
        '$(echo injected)',
        'line\nbreak',
        '用户 名',
        ''
      ]
      // 逐个参数打印十六进制并以 | 分隔，一次 osascript 调用就能核对全部参数
      const printEachArgumentAsHex = `for a in "$@"; do printf %s "$a" | od -An -v -tx1 | tr -d ' \\n'; printf '|'; done`
      const { args } = buildElevationInvocation('darwin', 'sh', [
        '-c',
        printEachArgumentAsHex,
        'sh',
        ...hostile
      ])
      // 去掉授权后缀即得到同一条脚本的非特权版本，其余转义链路完全一致
      const script = args[1].replace(adminSuffix, '')
      const output = execFileSync('osascript', ['-e', script], { encoding: 'utf8' })

      const delivered = output
        .replace(/\s+/g, '')
        .split('|')
        .slice(0, -1)
        .map((hex) => Buffer.from(hex, 'hex').toString('utf8'))
      assert.deepEqual(delivered, hostile)
    }
  )
})
