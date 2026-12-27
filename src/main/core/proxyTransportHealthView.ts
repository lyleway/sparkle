// [INPUT] 无本地依赖
// [OUTPUT] registerDegradedTransportNodeNamesReader · getDegradedTransportNodeNamesSnapshot
// [POS] 全系统代理传输层劣化节点集的零依赖只读内存桥接：
//       由 `proxyTransportHealthBus` 注册实时查询函数，供 `sparkleFastProviderExclusions`、`autoSelectQualityGuard`、
//       `sparkleAgyLiveness`、`sparkleAgyScan` 等需避免循环/Electron/配置耦合的模块 O(1) 读取「传输层宕机 `outageBad` ∪ 5 分钟物理入口熔断」节点集合；
//       未注册时默认返回空集，零 I/O、零副作用。

const EMPTY_DEGRADED_NODES: ReadonlySet<string> = new Set()

type DegradedTransportNodesReader = (nowMs?: number) => ReadonlySet<string>

let degradedNodesReader: DegradedTransportNodesReader | undefined

export function registerDegradedTransportNodeNamesReader(
  reader: DegradedTransportNodesReader | undefined
): void {
  degradedNodesReader = reader
}

export function getDegradedTransportNodeNamesSnapshot(
  nowMs: number = Date.now()
): ReadonlySet<string> {
  return degradedNodesReader ? degradedNodesReader(nowMs) : EMPTY_DEGRADED_NODES
}
