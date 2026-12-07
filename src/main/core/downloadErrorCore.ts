// [INPUT] axios::isAxiosError (POS: HTTP 客户端) · textPreviewCore::previewText (POS: 不可信文本的脱敏单行摘要)
// [OUTPUT] redactUrl · HttpStatusError · toDownloadError
// [POS] 订阅与覆写远程下载失败时的错误文本：把 axios 的错误码翻成可读中文，且不把下载地址原样带进去——
// 订阅地址里的令牌可能在查询串、路径片段或 `用户:密码@` 里，而错误信息会写进 App 日志（落盘）并显示在界面上。
// 服务端回应了非 2xx 时抛带状态码的 HttpStatusError 并附响应开头：只看状态码分不清是令牌失效还是服务故障，
// 响应体事后又查不到；服务端常把请求地址回显进错误页，摘要因此先遮掉地址里的令牌片段。

import axios from 'axios'
import { previewText } from './textPreviewCore'

const UNPARSEABLE_URL = '（地址无法解析）'

/** 短于此的片段（`sub`、`api`、`1`）不可能是令牌，遮掉只会让摘要读不懂。 */
const MIN_TOKEN_CHARS = 6

/** 服务端回应了，但状态码不是 2xx：重试只会换来同一个回应，更新编排据此退避。 */
export class HttpStatusError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpStatusError'
    this.status = status
  }
}

/** 错误信息里的下载地址只留协议、主机与端口：路径、查询串、片段与账号密码都可能是令牌。 */
export function redactUrl(url: string): string {
  try {
    const { protocol, host } = new URL(url)
    return `${protocol}//${host}`
  } catch {
    return UNPARSEABLE_URL
  }
}

function decoded(fragment: string): string {
  try {
    return decodeURIComponent(fragment)
  } catch {
    return fragment
  }
}

/** 地址里可能是令牌的片段，百分号编码与解码后的写法各一份：回显成什么样由服务端决定。 */
function addressSecrets(url: string): string[] {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return [url]
  }
  const { username, password, pathname, search, hash } = parsed
  const fragments = [
    url,
    username,
    password,
    pathname,
    search,
    hash,
    ...pathname.split('/'),
    ...search.slice(1).split(/[&=]/)
  ]
  return fragments
    .flatMap((fragment) => [fragment, decoded(fragment)])
    .filter((fragment) => fragment.length >= MIN_TOKEN_CHARS)
}

/**
 * 把 axios 下载失败翻成可读错误，供调用方 `throw`；其它错误（证书指纹不匹配、代理失败等）原样返回。
 * 错误码先于消息文本判断，顺序即优先级；没有任何响应的失败（连接、证书、超时）都落不到 HttpStatusError。
 */
export function toDownloadError(error: unknown, url: string): unknown {
  if (!axios.isAxiosError(error)) {
    return error
  }

  const target = redactUrl(url)
  if (error.code === 'ECONNRESET' || error.code === 'ECONNABORTED') {
    return new Error(`网络连接被重置或超时：${target}`)
  }
  if (error.code === 'CERT_HAS_EXPIRED') {
    return new Error(`服务器证书已过期：${target}`)
  }
  if (error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return new Error(`无法验证服务器证书：${target}`)
  }
  if (error.message.includes('Certificate verification failed')) {
    return new Error(`证书验证失败：${target}`)
  }

  const reason = `请求失败：${error.message}`
  const { response } = error
  if (response === undefined) {
    return new Error(reason)
  }
  const excerpt =
    typeof response.data === 'string' ? previewText(response.data, addressSecrets(url)) : ''
  return new HttpStatusError(
    response.status,
    excerpt ? `${reason}；响应开头：「${excerpt}」` : reason
  )
}
