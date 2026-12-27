// [INPUT] renderer ipc::getCursorPoolStatus (POS: 主进程 Cursor 稳定池连续时长、台账实绩与近 72h 节点实损内存快照)
// [OUTPUT] useCursorPoolStatus
// [POS] 代理页各 Cursor 专用组的连续在位时长、池内连续判死轮次与节点 72h 实损数据源：30s 低频轮询主进程快照（纯内存缓存，不触发任何网络或磁盘 I/O）。

import { useEffect, useState } from 'react'
import { getCursorPoolStatus } from '@renderer/utils/ipc'

const REFRESH_INTERVAL_MS = 30_000

const EMPTY_SNAPSHOT: CursorPoolSnapshot = { groups: {}, nodes: {} }

export function useCursorPoolStatus(activeNodeKey: string): CursorPoolSnapshot {
  const [snapshot, setSnapshot] = useState<CursorPoolSnapshot>(EMPTY_SNAPSHOT)

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const next = await getCursorPoolStatus()
        if (!cancelled) {
          setSnapshot(next)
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

  return snapshot
}
