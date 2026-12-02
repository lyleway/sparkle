// [INPUT] 订阅节点记录（name / type / server / port|ports）
// [OUTPUT] ProxyNodeRecord · computeProxyNodeFingerprint · proxyNodeName
// [POS] 节点身份的两种口径：
//       指纹 `name|type|server|port` 认「具体入口」——按入口记的事实（邮件端口 / agy 可用性）都以它为 key，
//       订阅刷新后服务器或端口一变即视为新节点，缓存自动失效并重新实测；
//       节点名认「这条线路」——Google 对出口地区的判定跟着线路走，机场刷新订阅时会轮换「优化」线路的入口域名
//       （指纹随之改变），线路名与它背后的出口不变，这类记忆以节点名为 key。

export type ProxyNodeRecord = Record<string, unknown>

/** 节点名（去首尾空白）；mihomo 要求同一份配置内节点名唯一，同名即同一条线路。 */
export function proxyNodeName(proxy: ProxyNodeRecord): string {
  return String(proxy.name ?? '').trim()
}

export function computeProxyNodeFingerprint(proxy: ProxyNodeRecord): string {
  const type = String(proxy.type ?? '')
    .trim()
    .toLowerCase()
  const server = String(proxy.server ?? '').trim()
  const port = String(proxy.port ?? proxy.ports ?? '').trim()
  return `${proxyNodeName(proxy)}|${type}|${server}|${port}`
}
