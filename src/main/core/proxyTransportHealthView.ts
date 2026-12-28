// [INPUT] 无本地依赖
// [OUTPUT] registerDegradedTransportNodeNamesReader · getDegradedTransportNodeNamesSnapshot · setUdpProxyNodeNames · isUdpProxyNodeName · getUdpProxyNodeNamesSnapshot · registerUdpProxyNodeNamesListener
// [POS] 全系统代理传输层劣化节点集与 UDP/QUIC 节点原名集的零依赖只读内存桥接：
//       由 `proxyTransportHealthBus` / `factory` 同步，供 `sparkleFastProviderExclusions`、`autoSelectQualityGuard`、
//       `sparkleAgyLiveness`、`sparkleAgyScan` 及 Cursor 稳定池排序/防撞/自愈模块 O(1) 读取，避免循环与配置耦合；
//       未注册时默认返回空集，零 I/O、零副作用。

const EMPTY_NODE_NAMES: ReadonlySet<string> = new Set()

type DegradedTransportNodesReader = (nowMs?: number) => ReadonlySet<string>

let degradedNodesReader: DegradedTransportNodesReader | undefined
let udpProxyNodeNames: ReadonlySet<string> = EMPTY_NODE_NAMES
let udpNamesListener: (() => void) | undefined

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) {
    return false
  }
  for (const item of a) {
    if (!b.has(item)) {
      return false
    }
  }
  return true
}

export function registerDegradedTransportNodeNamesReader(
  reader: DegradedTransportNodesReader | undefined
): void {
  degradedNodesReader = reader
}

export function getDegradedTransportNodeNamesSnapshot(
  nowMs: number = Date.now()
): ReadonlySet<string> {
  return degradedNodesReader ? degradedNodesReader(nowMs) : EMPTY_NODE_NAMES
}

/** 注册 UDP 节点集合变更通知（仅在非空集合真实变化时触发，消除 service 模式附着冷启动 60s 迁移盲窗）。 */
export function registerUdpProxyNodeNamesListener(listener: (() => void) | undefined): void {
  udpNamesListener = listener
}

/** 同步当前活跃订阅中底层传输为 UDP/QUIC 的节点原名集合，供稳定池 O(1) 实现 TCP 严优先于 UDP。 */
export function setUdpProxyNodeNames(names: ReadonlySet<string> | undefined): void {
  const next: ReadonlySet<string> = names && names.size > 0 ? new Set(names) : EMPTY_NODE_NAMES
  if (sameStringSet(udpProxyNodeNames, next)) {
    return
  }
  udpProxyNodeNames = next
  if (next.size > 0) {
    udpNamesListener?.()
  }
}

export function isUdpProxyNodeName(originalName: string): boolean {
  return originalName.length > 0 && udpProxyNodeNames.has(originalName)
}

export function getUdpProxyNodeNamesSnapshot(): ReadonlySet<string> {
  return udpProxyNodeNames
}
