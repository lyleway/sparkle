// [INPUT] corporateDnsCore::parseDefaultInterface (POS: 公司 DNS 解析器的纯逻辑)
// [OUTPUT] readDefaultInterface: 读取当前默认路由网卡名（失败或超时返回 undefined）
// [POS] 默认网卡读取层：为公司内网直连规则与 DNS 策略提供当前默认网卡名。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseDefaultInterface } from './corporateDnsCore'

const execFileAsync = promisify(execFile)

export async function readDefaultInterface(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('route', ['-n', 'get', 'default'], { timeout: 3000 })
    return parseDefaultInterface(stdout)
  } catch {
    return undefined
  }
}
