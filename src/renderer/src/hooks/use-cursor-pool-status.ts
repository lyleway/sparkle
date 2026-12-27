// [INPUT] renderer ipc::getCursorPoolStatus (POS: 主进程 Cursor 稳定池连续时长与台账内存快照)
// [OUTPUT] useCursorPoolStatus
// [POS] 代理页各 Cursor 专用组的连续运行时长数据源：30s 低频轮询主进程快照（纯内存缓存，不触发任何网络或磁盘 I/O）。

import { useEffect, useState } from 'react'
import { getCursorPoolStatus } from '@renderer/utils/ipc'

const REFRESH_INTERVAL_MS = 30_000

const EMPTY_STATUS_MAP: CursorPoolStatusMap = {}

export function useCursorPoolStatus(activeNodeKey: string): CursorPoolStatusMap {
  const [status, setStatus] = useState<CursorPoolStatusMap>(EMPTY_STATUS_MAP)

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const next = await getCursorPoolStatus()
        if (!cancelled) {
          setStatus(next)
        }
      } catch {
        // 展示层：读取失败保留上一次快照，不打断代理页其它功能。
      }
    }
    void load()
    const timer = setInterval(() => void load(), REFRESH_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [activeNodeKey])

  return status
}
