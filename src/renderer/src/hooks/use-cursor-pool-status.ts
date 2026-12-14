// [INPUT] renderer ipc::getCursorPoolStatus (POS: 主进程 Cursor 稳定池连续时长与台账内存快照)
// [OUTPUT] useCursorPoolStatus
// [POS] 代理页 `🎯 Cursor 专用` 的连续运行时长数据源：60s 低频轮询主进程纯内存快照，不触发任何网络或磁盘 I/O。

import { useEffect, useState } from 'react'
import { getCursorPoolStatus } from '@renderer/utils/ipc'

const REFRESH_INTERVAL_MS = 60_000

const EMPTY_STATUS: CursorPoolStatus = { activeNode: '', originalName: '', sinceMs: 0 }

export function useCursorPoolStatus(activeNodeKey: string): CursorPoolStatus {
  const [status, setStatus] = useState<CursorPoolStatus>(EMPTY_STATUS)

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
