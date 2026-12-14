// [INPUT] dataDir()/cursor-stable-pool.json ·
//         cursorStablePoolState::parsePoolState/PoolState (POS: Cursor 稳定池的持久状态与纯转移)
// [OUTPUT] loadCursorStablePoolState · saveCursorStablePoolState
// [POS] 稳定池状态的落盘：内存为准、写穿到磁盘，重启后沿用成员与冷却记录，已建好的池不会因为一次重启被推倒重来。
// 落盘失败只丢失重启后的记忆，不影响本次运行；文件缺失或损坏按「没有状态」处理，由维护流程重新建池。

import { readFile, writeFile } from 'fs/promises'
import path from 'path'
import { dataDir } from '../utils/dirs'
import { parsePoolState, type PoolState } from './cursorStablePoolState'

const STATE_FILENAME = 'cursor-stable-pool.json'

/** 首次访问时从磁盘载入，之后以内存为准。 */
let current: Promise<PoolState | undefined> | undefined

/** 写盘串行化：重叠的 writeFile 会交错出损坏的 JSON；排队后最后一次快照即最终内容。 */
let persisting: Promise<void> = Promise.resolve()

function stateFilePath(): string {
  return path.join(dataDir(), STATE_FILENAME)
}

async function readState(): Promise<PoolState | undefined> {
  try {
    return parsePoolState(JSON.parse(await readFile(stateFilePath(), 'utf8')))
  } catch {
    return undefined
  }
}

export function loadCursorStablePoolState(): Promise<PoolState | undefined> {
  current ??= readState()
  return current
}

export async function saveCursorStablePoolState(state: PoolState): Promise<void> {
  current = Promise.resolve(state)
  const snapshot = JSON.stringify(state)
  persisting = persisting
    .then(() => writeFile(stateFilePath(), snapshot, 'utf8'))
    .catch(() => undefined)
  await persisting
}
