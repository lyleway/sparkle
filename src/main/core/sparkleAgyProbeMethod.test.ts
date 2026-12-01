// [INPUT] sparkleAgyProbeMethod（被测）· 本机官方 agy CLI（没有就跳过金丝雀）
// [OUTPUT] 探测命令行的装配断言；官方 CLI 的契约金丝雀：探测用到的每个参数仍被 CLI 认得、`--effort` 仍接受探测取值
// [POS] 探测手段是外部契约：CLI 改了参数名或取值域，探测会在请求发出之前被拒（`blind`），所有出口都测不出结论。
// 金丝雀拿探测的真实命令行去问真实 CLI，在升级 CLI 之后的第一次测试里就暴露，不必等线上每个候选都「测不出」。

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  agyBinPath,
  AGY_PROBE_ARGS,
  AGY_PROBE_EFFORT,
  AGY_PROBE_METHOD,
  buildAgyProbeArgs
} from './sparkleAgyProbeMethod'

const AGY = agyBinPath()

describe('探测命令行', () => {
  const invocation = { geminiDir: '/probe', logFile: '/probe/log/run.log', printTimeoutSec: 25 }

  it('只指定推理强度、不指定模型', () => {
    const args = buildAgyProbeArgs(invocation)

    assert.deepEqual(AGY_PROBE_ARGS, ['--effort', AGY_PROBE_EFFORT])
    assert.equal(args.includes('--model'), false)
    assert.equal(args[args.indexOf('--effort') + 1], AGY_PROBE_EFFORT)
  })

  it('带上干净目录、独立日志、打印模式的提示词与超时、纯文本输出', () => {
    const args = buildAgyProbeArgs(invocation)
    const valueOf = (flag: string): string => args[args.indexOf(flag) + 1]

    assert.equal(valueOf('--gemini_dir'), '/probe')
    assert.equal(valueOf('--log-file'), '/probe/log/run.log')
    assert.equal(valueOf('--print'), 'Reply with exactly: OK')
    assert.equal(valueOf('--print-timeout'), '25s')
    assert.equal(valueOf('--output-format'), 'text')
  })

  it('手段标识由手段参数派生：参数一变，旧手段的探测衍生状态随之作废', () => {
    assert.equal(AGY_PROBE_METHOD, `--effort ${AGY_PROBE_EFFORT}`)
  })
})

describe(
  '官方 agy CLI 的契约金丝雀',
  { skip: existsSync(AGY) ? false : `本机没有 agy CLI（${AGY}）` },
  () => {
    /** 不存在的参数：CLI 按顺序解析参数，遇到它就拒绝并退出，前面的参数全部被认得才会走到这里；报错里参数名只留一个短横线。 */
    const SENTINEL_FLAG = '--canary-not-a-flag'

    it('探测用到的每个参数都被认得，--effort 的取值域仍含探测取值', () => {
      const workDir = mkdtempSync(path.join(tmpdir(), 'agy-canary-'))
      try {
        const run = spawnSync(
          AGY,
          [
            ...buildAgyProbeArgs({
              geminiDir: workDir,
              logFile: path.join(workDir, 'canary.log'),
              printTimeoutSec: 15
            }),
            SENTINEL_FLAG,
            '1'
          ],
          {
            encoding: 'utf8',
            timeout: 60_000,
            cwd: workDir,
            // 参数解析在联网之前就拒绝了；代理指向不可达地址只是双保险：万一走到网络，也不会碰真实服务。
            env: {
              ...process.env,
              HTTPS_PROXY: 'http://127.0.0.1:9',
              HTTP_PROXY: 'http://127.0.0.1:9'
            }
          }
        )
        const output = `${run.stdout}\n${run.stderr}`

        assert.match(
          output,
          new RegExp(`flags? provided but not defined: ${SENTINEL_FLAG.slice(1)}\\b`),
          `CLI 应只拒绝哨兵参数：\n${output.slice(0, 600)}`
        )
        assert.doesNotMatch(
          output,
          /flags? provided but not defined: [^\n]*-(gemini_dir|log-file|print|effort|print-timeout|output-format)\b/,
          `探测用到的参数被 CLI 拒绝：\n${output.slice(0, 600)}`
        )
        const effortValues = /--effort[^\n]*\(([\w|]+)\)/.exec(output)?.[1]?.split('|') ?? []
        assert.ok(
          effortValues.includes(AGY_PROBE_EFFORT),
          `--effort 的取值域应含 ${AGY_PROBE_EFFORT}，帮助里是：${effortValues.join('|') || '（没找到）'}`
        )
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    })
  }
)
