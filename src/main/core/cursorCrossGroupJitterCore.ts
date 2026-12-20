// [INPUT] cursorProxyGroup::isCursorDedicatedGroupName (POS: Sparkle 分组命名的唯一出处) ·
//         cursorStablePoolCore::originalNodeNameOf (POS: Cursor 稳定池的纯逻辑)
// [OUTPUT] CURSOR_CROSS_GROUP_JITTER_WINDOW_MS · CURSOR_CROSS_GROUP_MIN_DISTINCT · CursorCrossGroupJitterGuard · parseExternalDialTimeoutGroup · createCursorCrossGroupJitterGuard
// [POS] Cursor 稳定池跨物理节点/跨外部代理组共享链路抖动检测纯逻辑（零 IO、零时钟、有界内存）：
//       1) 记录 Cursor 专用组的实质性故障（突发复测/持续劣化/双轮探活失败），按剥离池前缀的物理节点去重，≥2 个不同物理节点在 30s 内同时失败即视为共享抖动；
//       2) 记录非 Cursor 专用、非直连、非后台探针的外部代理组真实拨号超时（剔除 DNS/本机无路由/EOF/RST/refused），≥2 个不同外部代理组在 30s 内超时即视为共享抖动；
//       供 runtime 在真正切走与隔离前插入一次轻量 3s 平复 + 原节点复活复核（零死锁：复核仍挂且替补存活时照常切换）。

import { isCursorDedicatedGroupName } from './cursorProxyGroup'
import { originalNodeNameOf } from './cursorStablePoolCore'

/** 跨节点/跨外部代理组并发故障观察窗口（30 秒）：覆盖典型 10–25 秒共享链路抖动波次。 */
export const CURSOR_CROSS_GROUP_JITTER_WINDOW_MS = 30_000

/** 触发共享链路抖动保护所需的最少不同物理节点或不同外部代理组数量。 */
export const CURSOR_CROSS_GROUP_MIN_DISTINCT = 2

const MAX_TRACKED_KEYS = 32
const DIRECT_GROUP = '🎯 全球直连'
const MATCH_CLAUSE = ' (match '
const SPARKLE_PROBE_GROUP = /^__sparkle.*__$/
const DIAL_BODY = /^\[TCP\] dial (.+?) --> \S+? error: (.*)$/
const SOURCE_TAIL = /\s(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]):\d+(?:\(.*\))?$/
const REAL_TIMEOUT_ERROR = /(?:context deadline exceeded|i\/o timeout)/i
const NON_TIMEOUT_ERROR =
  /dns resolve failed|couldn't find ip|no such host|network is unreachable|no route to host|network is down|connection refused|connection reset by peer|\bEOF\b/i

export interface CursorCrossGroupJitterGuard {
  /** 记录一个 Cursor 池节点的实质性故障（按归一化物理节点名去重）。 */
  recordNodeFailure: (node: string, nowMs: number) => void
  /** 记录一个外部代理组的真实拨号超时（调用方应已排除直连、后台探针与非超时错误）。 */
  recordExternalDialTimeout: (group: string, nowMs: number) => void
  /** 当前 30s 窗口内是否观测到 ≥2 个不同物理节点或 ≥2 个不同外部代理组并发故障。 */
  isActive: (nowMs: number) => boolean
  /** 诊断辅助：当前窗口内活跃的不同物理节点数与外部代理组数。 */
  counts: (nowMs: number) => { readonly nodes: number; readonly externalGroups: number }
  /** 内核重启或测试重置时清空全部跨组状态。 */
  reset: () => void
}

/**
 * 解析 mihomo 告警中的外部代理组真实拨号超时组名；
 * 严格排除 Cursor 专用组、DIRECT / 全球直连、Sparkle 定时探针，以及 DNS / 无路由 / EOF / RST / refused。
 */
export function parseExternalDialTimeoutGroup(payload: string | undefined): string | undefined {
  if (!payload || !payload.startsWith('[TCP] dial ')) {
    return undefined
  }
  const dial = DIAL_BODY.exec(payload)
  if (!dial) {
    return undefined
  }
  const source = SOURCE_TAIL.exec(dial[1])
  if (!source) {
    return undefined
  }
  const routed = dial[1].slice(0, source.index)
  const clause = routed.indexOf(MATCH_CLAUSE)
  const group = (clause >= 0 ? routed.slice(0, clause) : routed).trim()
  const error = dial[2]
  if (
    !group ||
    group === 'DIRECT' ||
    group === DIRECT_GROUP ||
    SPARKLE_PROBE_GROUP.test(group) ||
    isCursorDedicatedGroupName(group)
  ) {
    return undefined
  }
  if (!REAL_TIMEOUT_ERROR.test(error) || NON_TIMEOUT_ERROR.test(error)) {
    return undefined
  }
  return group
}

function pruneMap(map: Map<string, number>, nowMs: number): void {
  const cutoff = nowMs - CURSOR_CROSS_GROUP_JITTER_WINDOW_MS
  for (const [key, atMs] of map) {
    // 过期或时钟回拨（atMs 处于未来）一律剔除，避免锁死跨组保护状态
    if (atMs < cutoff || atMs > nowMs) {
      map.delete(key)
    }
  }
}

function touchBounded(map: Map<string, number>, key: string, nowMs: number): void {
  pruneMap(map, nowMs)
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= MAX_TRACKED_KEYS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }
  map.set(key, nowMs)
}

export function createCursorCrossGroupJitterGuard(): CursorCrossGroupJitterGuard {
  const nodeFailures = new Map<string, number>()
  const externalGroups = new Map<string, number>()

  function recordNodeFailure(node: string, nowMs: number): void {
    const canonical = (originalNodeNameOf(node) ?? node).trim()
    if (!canonical) {
      return
    }
    touchBounded(nodeFailures, canonical, nowMs)
  }

  function recordExternalDialTimeout(group: string, nowMs: number): void {
    const clean = group.trim()
    if (!clean) {
      return
    }
    touchBounded(externalGroups, clean, nowMs)
  }

  function counts(nowMs: number): { readonly nodes: number; readonly externalGroups: number } {
    pruneMap(nodeFailures, nowMs)
    pruneMap(externalGroups, nowMs)
    return { nodes: nodeFailures.size, externalGroups: externalGroups.size }
  }

  function isActive(nowMs: number): boolean {
    const current = counts(nowMs)
    return (
      current.nodes >= CURSOR_CROSS_GROUP_MIN_DISTINCT ||
      current.externalGroups >= CURSOR_CROSS_GROUP_MIN_DISTINCT
    )
  }

  function reset(): void {
    nodeFailures.clear()
    externalGroups.clear()
  }

  return {
    recordNodeFailure,
    recordExternalDialTimeout,
    isActive,
    counts,
    reset
  }
}
