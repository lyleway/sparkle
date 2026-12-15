// [INPUT] cursorStablePoolDnsCore::extractPublicIpsFromDnsResponse/resolvePoolServerDomainsWithQuery (POS: 真实 IP 解析与并发缓存调度纯逻辑) ·
//         mihomoApi::getAxios (POS: mihomo 控制器访问层)
// [OUTPUT] resolvePoolServerDomains
// [POS] Cursor 稳定池候选服务器真实 IP 故障域解析的运行时接线：通过 mihomo 控制器 `GET /dns/query`（原生绕过 TUN fake-ip）
//       查询少量入围域名的 A/AAAA 记录并换算为 `/24` 或 `/48` 故障域，绝不向日志输出任何域名或 IP。

import {
  extractPublicIpsFromDnsResponse,
  resolvePoolServerDomainsWithQuery
} from './cursorStablePoolDnsCore'
import { getAxios } from './mihomoApi'

const DNS_QUERY_TIMEOUT_MS = 2500

async function queryMihomoDns(host: string, recordType: 'A' | 'AAAA'): Promise<string[]> {
  try {
    const instance = await getAxios()
    const data: unknown = await instance.get('/dns/query', {
      params: { name: host, type: recordType },
      timeout: DNS_QUERY_TIMEOUT_MS
    })
    return extractPublicIpsFromDnsResponse(data)
  } catch {
    return []
  }
}

/** 批量经 mihomo `/dns/query` 解析真实公网 IP 故障域（绕过 TUN fake-ip），失败静默降级不抛出。 */
export function resolvePoolServerDomains(
  servers: readonly string[]
): Promise<ReadonlyMap<string, readonly string[]>> {
  return resolvePoolServerDomainsWithQuery(servers, queryMihomoDns)
}
