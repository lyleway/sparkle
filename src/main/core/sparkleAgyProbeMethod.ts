// [INPUT] node:os::homedir · node:path
// [OUTPUT] agyBinPath · AGY_PROBE_EFFORT · AGY_PROBE_ARGS · AGY_PROBE_METHOD · buildAgyProbeArgs
// [POS] 探测手段的唯一定义（纯常量与参数装配）：官方 agy CLI 的位置，以及探测时带哪些命令行参数。
// 只指定推理强度、不指定模型：模型目录由服务端更替，写死的模型名一旦下线，CLI 会在请求发出之前就以
// `invalid model selection` 拒掉每一次探测；默认模型始终有效，`--effort low` 让它用最低推理强度，请求仍然很小。
// `AGY_PROBE_METHOD` 由参数派生，是巡检状态的「手段标识」：手段一变，旧手段得出的退避与超时累计随之作废（见 sparkleAgyState）。
// 整条命令行由 `buildAgyProbeArgs` 一处装配，契约金丝雀（sparkleAgyProbeMethod.test.ts）拿同一份参数去问真实 CLI。

import { homedir } from 'node:os'
import path from 'node:path'

/** 官方 agy CLI 的位置：按调用时刻的 HOME 解析，不在模块加载时固化环境（测试会逐个用例改写 HOME）。 */
export const agyBinPath = (): string => path.join(homedir(), '.local/bin/agy')

export const AGY_PROBE_EFFORT = 'low'

export const AGY_PROBE_ARGS = ['--effort', AGY_PROBE_EFFORT] as const

export const AGY_PROBE_METHOD: string = AGY_PROBE_ARGS.join(' ')

/** 探测的提示词：回复内容无关紧要，只要请求走完整条链路；越短 input 越小。 */
const AGY_PROBE_PROMPT = 'Reply with exactly: OK'

export interface AgyProbeInvocation {
  /** 探测专用的数据目录（不加载用户的 skills / MCP / 全局规则）。 */
  geminiDir: string
  /** 本次运行独立的 CLI 日志文件。 */
  logFile: string
  printTimeoutSec: number
}

export function buildAgyProbeArgs({
  geminiDir,
  logFile,
  printTimeoutSec
}: AgyProbeInvocation): string[] {
  return [
    '--gemini_dir',
    geminiDir,
    '--log-file',
    logFile,
    '--print',
    AGY_PROBE_PROMPT,
    ...AGY_PROBE_ARGS,
    '--print-timeout',
    `${printTimeoutSec}s`,
    '--output-format',
    'text'
  ]
}
