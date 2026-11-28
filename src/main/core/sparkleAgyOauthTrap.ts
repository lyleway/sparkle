// [INPUT] utils/atomicFile::writeFileAtomic (POS: 持久化状态的落盘原语) · Node 内置 fs/promises
// [OUTPUT] OAUTH_MARKER_ENV · installOauthTrap
// [POS] 探测进程的「授权页拦截」：官方 agy CLI 没登录上时会 `open` 一个 Google 授权页，然后干等最长一分钟。
// 在 PATH 最前放一个冒名的 `open`：不真的打开浏览器，只在环境变量指定的标记文件里留一笔，
// 探测据此立刻知道没登录，不必干等，也不会在用户桌面上弹出一个永远无人处理的授权页。仅 macOS（`open` 是它的命令）。

import { mkdir, readFile } from 'fs/promises'
import path from 'path'
import { writeFileAtomic } from '../utils/atomicFile'

/** 交给探测进程的环境变量名，值是本次运行专用的标记文件路径。 */
export const OAUTH_MARKER_ENV = 'SPARKLE_AGY_OAUTH_MARKER'
const STUB_FILE_MODE = 0o755

const MARKER_REF = `"$${OAUTH_MARKER_ENV}"`
/** 只认 Google 授权页；没给标记路径就什么也不做，保证这个脚本在任何环境下都不会失败。 */
const OPEN_STUB = [
  '#!/bin/sh',
  'case "$*" in',
  `  *accounts.google.com*) [ -z ${MARKER_REF} ] || : > ${MARKER_REF} ;;`,
  'esac',
  'exit 0',
  ''
].join('\n')

/**
 * 把拦截脚本放进 `dir`，返回这个目录（调用方把它放到探测进程 PATH 的最前面）；
 * 放不了（非 macOS、磁盘问题）返回 undefined：探测照常进行，只是没了快速识别。
 */
export async function installOauthTrap(dir: string): Promise<string | undefined> {
  if (process.platform !== 'darwin') {
    return undefined
  }
  try {
    await mkdir(dir, { recursive: true })
    const script = path.join(dir, 'open')
    const current = await readFile(script, 'utf8').catch(() => undefined)
    if (current !== OPEN_STUB) {
      await writeFileAtomic(script, OPEN_STUB, STUB_FILE_MODE)
    }
    return dir
  } catch {
    return undefined
  }
}
