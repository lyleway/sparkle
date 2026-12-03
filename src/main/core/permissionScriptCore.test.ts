import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { makeTempDir } from '../../../scripts/testing/tempDirs'
import { buildElevationInvocation } from '../utils/elevationCommandCore'
import { buildCorePermissionScript } from './permissionScriptCore'

describe('buildCorePermissionScript', () => {
  it('chowns and sets the setuid bit when granting', () => {
    assert.equal(
      buildCorePermissionScript('grant', 'darwin'),
      'status=0; for path in "$@"; do chown root:admin "$path" && chmod +sx "$path" || status=1; done; exit $status'
    )
    assert.equal(
      buildCorePermissionScript('grant', 'linux'),
      'status=0; for path in "$@"; do chown root:root "$path" && chmod +sx "$path" || status=1; done; exit $status'
    )
  })

  it('only clears the setuid bit when revoking', () => {
    assert.equal(
      buildCorePermissionScript('revoke', 'darwin'),
      'status=0; for path in "$@"; do chmod a-s "$path" || status=1; done; exit $status'
    )
  })

  it(
    'survives the real AppleScript + sh chain on a path full of special characters (revoke, unprivileged)',
    { skip: process.platform !== 'darwin' },
    () => {
      const core = path.join(makeTempDir(`sparkle core 'dir' "q" $HOME `), 'mihomo')
      writeFileSync(core, '')
      chmodSync(core, 0o4755)
      assert.equal(statSync(core).mode & 0o4000, 0o4000)

      const { args } = buildElevationInvocation('darwin', 'sh', [
        '-c',
        buildCorePermissionScript('revoke', 'darwin'),
        'sh',
        core
      ])
      // 去掉授权后缀得到同一条脚本的非特权版本：对用户自己的文件，chmod a-s 无需特权即可真实执行
      execFileSync('osascript', ['-e', args[1].replace(' with administrator privileges', '')])

      assert.equal(statSync(core).mode & 0o4000, 0)
    }
  )

  describe('executed by a real sh with recording stand-ins for chown and chmod', () => {
    const binDir = makeTempDir('perm-bin-')
    const logFile = path.join(binDir, 'calls.log')
    for (const [name, exitWhenPathContains] of [
      ['chown', 'FAIL_CHOWN'],
      ['chmod', 'FAIL_CHMOD']
    ]) {
      const file = path.join(binDir, name)
      // 每次调用记一行 `命令<TAB>参数1<TAB>参数2…`；路径含失败标记时以非零退出
      writeFileSync(
        file,
        `#!/bin/sh\nprintf '%s' "${name}" >> "${logFile}"\nfor a in "$@"; do printf '\\t%s' "$a" >> "${logFile}"; done\nprintf '\\n' >> "${logFile}"\ncase "$*" in *${exitWhenPathContains}*) exit 1 ;; esac\nexit 0\n`
      )
      chmodSync(file, 0o755)
    }

    const run = (
      action: 'grant' | 'revoke',
      paths: string[]
    ): { status: number | null; calls: string[][] } => {
      writeFileSync(logFile, '')
      const result = spawnSync(
        'sh',
        ['-c', buildCorePermissionScript(action, 'darwin'), 'sh', ...paths],
        { env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` } }
      )
      const calls = existsSync(logFile)
        ? readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => line.split('\t'))
        : []
      return { status: result.status, calls }
    }

    it('passes every path as exactly one argument, whatever characters it contains', () => {
      const paths = [
        '/plain/mihomo',
        "/it's a/$(touch injected)/mihomo-alpha",
        '/用户/内核 "x"/core'
      ]

      const { status, calls } = run('grant', paths)

      assert.equal(status, 0)
      assert.deepEqual(
        calls,
        paths.flatMap((target) => [
          ['chown', 'root:admin', target],
          ['chmod', '+sx', target]
        ])
      )
    })

    it('handles each core independently and still reports the failure', () => {
      const { status, calls } = run('grant', ['/bad/FAIL_CHOWN/mihomo', '/good/mihomo-alpha'])

      assert.equal(status, 1)
      assert.deepEqual(calls, [
        ['chown', 'root:admin', '/bad/FAIL_CHOWN/mihomo'],
        ['chown', 'root:admin', '/good/mihomo-alpha'],
        ['chmod', '+sx', '/good/mihomo-alpha']
      ])
    })

    it('does not set the setuid bit on a core whose chown failed', () => {
      const { calls } = run('grant', ['/bad/FAIL_CHOWN/mihomo'])

      assert.equal(
        calls.some(([command]) => command === 'chmod'),
        false
      )
    })

    it('clears the setuid bit for every core when revoking and reports a failure', () => {
      const { status, calls } = run('revoke', ['/a/mihomo', '/b/FAIL_CHMOD/mihomo-alpha'])

      assert.equal(status, 1)
      assert.deepEqual(calls, [
        ['chmod', 'a-s', '/a/mihomo'],
        ['chmod', 'a-s', '/b/FAIL_CHMOD/mihomo-alpha']
      ])
    })
  })
})
