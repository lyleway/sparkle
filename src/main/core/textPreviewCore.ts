// [INPUT] 不可信的文本（服务端响应、订阅内容）· 调用方已知必须遮掉的片段
// [OUTPUT] PREVIEW_MAX_CHARS · previewText
// [POS] 把不可信文本压成能写进日志与错误信息的单行摘要：控制字符与折行抹平、已知敏感片段和凭证值遮掉、
// 长度封顶——服务端返回了什么事后查不到，摘要是诊断的唯一线索，却不能成为凭证的泄漏通道。

/**
 * 够把一行 JSON 错误体（`{"ErrorCode":…,"ErrorMessage":…}` 这类约 90 字）连原因一并带出，
 * 再短就会把原因截在半句里；又不会把整份内容抄进日志。
 */
export const PREVIEW_MAX_CHARS = 120

const MASK = '***'

/** 开头里碰巧带着节点定义或回显的令牌时，凭证的值不能原样落进日志。 */
const CREDENTIAL_VALUE =
  /\b(password|passwd|psk|uuid|private-key|auth-str|token|secret)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}\]]+)/gi

/** 控制字符（含 ESC）会改写终端里的日志行，和空白一并抹平成一个空格。 */
const WHITESPACE_AND_CONTROL = /[\p{Cc}\s]+/gu

/**
 * `secrets` 是调用方已知的敏感片段（如订阅地址里的令牌），逐字遮掉；
 * 长的先遮，免得短片段先被换掉后，包含它的长片段再也匹配不上。
 */
export function previewText(text: string, secrets: readonly string[] = []): string {
  const masked = [...secrets]
    .filter((secret) => secret !== '')
    .sort((a, b) => b.length - a.length)
    .reduce((rest, secret) => rest.replaceAll(secret, MASK), text)
  const flattened = masked
    .replace(WHITESPACE_AND_CONTROL, ' ')
    .trim()
    .replace(CREDENTIAL_VALUE, `$1$2${MASK}`)
  return flattened.length > PREVIEW_MAX_CHARS
    ? `${flattened.slice(0, PREVIEW_MAX_CHARS)}…`
    : flattened
}
