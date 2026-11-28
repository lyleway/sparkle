// [INPUT] Node 内置 fs/promises（writeFile / rename）· 目标文件路径、完整文本内容与可选的文件权限
// [OUTPUT] writeFileAtomic: 原子写文本文件，同一路径的写入排队串行
// [POS] 持久化状态的落盘原语：先写同目录临时文件再 rename 覆盖，读者要么看到旧内容要么看到新内容，
//       进程中途退出不会留下写了一半的 JSON；同一路径的写入排成一队，重叠写入不会互相覆盖临时文件。

import { rename, writeFile } from 'fs/promises'

/** 每个路径一条写入队列；队尾吞掉失败，保证某一次写失败不会连累排在后面的写入。 */
const writeTails = new Map<string, Promise<void>>()

/**
 * 失败只通过返回的 promise 交给本次调用方，是否容忍由调用方决定。
 * `mode` 给凭据、可执行脚本这类需要特定权限的文件：权限随临时文件创建、再随 rename 落到目标，
 * 目标文件从来不会以更宽的权限出现。
 */
export function writeFileAtomic(filePath: string, content: string, mode?: number): Promise<void> {
  const previous = writeTails.get(filePath) ?? Promise.resolve()
  const current = previous.then(async () => {
    const tmpPath = `${filePath}.tmp`
    await writeFile(tmpPath, content, mode === undefined ? 'utf8' : { encoding: 'utf8', mode })
    await rename(tmpPath, filePath)
  })
  writeTails.set(
    filePath,
    current.catch(() => undefined)
  )
  return current
}
