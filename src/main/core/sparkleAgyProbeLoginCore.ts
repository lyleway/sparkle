// [INPUT] 官方 agy CLI 的登录文件形状 · Agy 管家写进钥匙串的备份文本 · CLI 日志里刷新令牌失败的文案
// [OUTPUT] AGY_PROBE_ACCOUNT_FILENAME · AGY_TOKEN_SLOT_FILENAME · MANAGER_BACKUP_SERVICE · StoredLogin · SignInFailure · parseProbeAccounts · decodeStoredLogin · toSlotText · slotNeedsSync · classifySignInFailure · describeSignInFailure · describeAccountIneligible
// [POS] 探测登录的纯逻辑（无 I/O）：探测账号文件解析（首选 + 备选）、Agy 管家备份与 CLI 登录文件互转、「槽位要不要同步」的判定，
// CLI 没登录上时按日志区分三种原因（没有登录 / 被 Google 拒绝 / 刷新时出错，后者与登录本身无关），
// 以及账号被 Google 拒绝使用时写进日志的原因。

/** Sparkle 数据目录里指定探测账号的文件，每行一个邮箱：第一个是首选，其余是备选；没有这个文件就沿用 CLI 自己的登录。 */
export const AGY_PROBE_ACCOUNT_FILENAME = 'agy-probe-account.txt'
/** 官方 CLI 在 `<--gemini_dir>/antigravity-cli/` 里存放登录的文件；强制文件存储时登录只读写这一处。 */
export const AGY_TOKEN_SLOT_FILENAME = 'antigravity-oauth-token'
/** Agy 管家把每个账号的登录备份进钥匙串用的服务名，条目的账号名就是邮箱。 */
export const MANAGER_BACKUP_SERVICE = 'gemini-agy-backup'

/** 钥匙串里备份文本的 base64 编码前缀（go-keyring 的写法）。 */
const KEYRING_BASE64_PREFIX = 'go-keyring-base64:'
/** 邮箱会作为钥匙串账号名与日志内容：不含空白与路径分隔符即可，是否真的存在由钥匙串回答。 */
const ACCOUNT_EMAIL = /^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/

/**
 * CLI 登录文件里可以直接使用的登录：只要求有刷新令牌；
 * 其余字段（账号邮箱、访问令牌、writer_id 等）原样透传，不替官方 CLI 猜测它的格式。
 */
export interface StoredLogin extends Record<string, unknown> {
  token: Record<string, unknown> & { refresh_token: string }
}

/**
 * 探测账号文件逐行列出账号（保序去重）：第一个是首选，其余是备选，首选用不了时才轮到它们。
 * 有任何一行不是邮箱就整份无效，空文件同样无效：写错的备选不能悄悄跳过，否则以为有后备其实没有。
 */
export function parseProbeAccounts(text: string): readonly string[] | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
  return lines.length > 0 && lines.every((line) => ACCOUNT_EMAIL.test(line))
    ? [...new Set(lines)]
    : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStoredLogin(value: unknown): value is StoredLogin {
  return (
    isRecord(value) &&
    isRecord(value.token) &&
    typeof value.token.refresh_token === 'string' &&
    value.token.refresh_token.trim() !== ''
  )
}

/**
 * 读出登录文本：CLI 登录文件是裸 JSON，钥匙串备份是（带前缀的）base64 编码的同一份 JSON；
 * 不是 JSON 或没有刷新令牌（这份登录什么也登不上）返回 undefined。
 */
export function decodeStoredLogin(raw: string): StoredLogin | undefined {
  const text = raw.trim()
  const encoded = text.startsWith(KEYRING_BASE64_PREFIX)
    ? text.slice(KEYRING_BASE64_PREFIX.length)
    : text
  const json = text.startsWith('{') ? text : Buffer.from(encoded, 'base64').toString('utf8')
  try {
    const parsed: unknown = JSON.parse(json)
    return isStoredLogin(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * 写进 CLI 登录文件的文本：除登录方式外全部透传。
 * 备份里的登录方式去掉首尾空白后为空或是 `oauth` 时统一写成 `consumer`
 * （Agy 管家写文件槽位也是这样处理，这样的文件官方 CLI 能直接读取）。
 */
export function toSlotText(login: StoredLogin): string {
  const method = login.auth_method
  const specific = typeof method === 'string' && !['', 'oauth'].includes(method.trim())
  return JSON.stringify({ ...login, auth_method: specific ? method : 'consumer' })
}

/**
 * 槽位是否要用备份覆盖：槽位缺失、读不懂，或刷新令牌与备份不同（备份被重新登录换过）。
 * 只比刷新令牌：CLI 会把刷新后的新访问令牌写回槽位，刷新令牌不变就还是同一份登录，
 * 不能拿备份里更旧的访问令牌把它覆盖掉。
 */
export function slotNeedsSync(slotText: string | undefined, backup: StoredLogin): boolean {
  const slot = slotText === undefined ? undefined : decodeStoredLogin(slotText)
  return slot?.token.refresh_token !== backup.token.refresh_token
}

/**
 * CLI 没登录上的原因：
 * - `rejected`：Google 明确拒绝了保存的登录（刷新令牌失效 / 被吊销 / 客户端不被接受），重试没有意义，必须重新登录；
 * - `transient`：CLI 试过刷新令牌但出错了，登录本身没被否定：出口连不上令牌端点，或 Google 瞬时故障；
 * - `missing`：根本没有可用的登录。
 */
export type SignInFailure = 'rejected' | 'transient' | 'missing'

/** 两处日志都会写：刷新时被拒（`token refresh failed`），以及读到保存的令牌后校验失败（`saved token invalid`）。 */
const LOGIN_REJECTED =
  /(?:token refresh failed|saved token invalid): oauth2: "(?:invalid_grant|invalid_client|unauthorized_client)"/
/** 只认令牌刷新这条：`Singleflight refresh failed` 之类的缓存刷新失败是另一回事，没登录时也会出现。 */
const LOGIN_REFRESH_FAILED = /token refresh failed/

export function classifySignInFailure(log: string): SignInFailure {
  if (LOGIN_REJECTED.test(log)) {
    return 'rejected'
  }
  return LOGIN_REFRESH_FAILED.test(log) ? 'transient' : 'missing'
}

/** 写进 WARN 日志的原因；探测账号由 Agy 管家管理，被拒时要告诉用户去哪里重新登录。 */
export function describeSignInFailure(
  failure: Exclude<SignInFailure, 'transient'>,
  account: string | undefined
): string {
  if (account === undefined) {
    return failure === 'rejected' ? 'Google rejected the saved login' : 'no saved login'
  }
  return failure === 'rejected'
    ? `probe account ${account}: Google rejected the saved login, sign in to it again in Agy 管家`
    : `probe account ${account}: no saved login`
}

/** 账号被 Google 拒绝使用时写进 WARN 日志的原因；探测账号由 Agy 管家管理，要告诉用户去哪里处理。 */
export function describeAccountIneligible(account: string | undefined): string {
  return account === undefined
    ? 'the signed-in account needs Google verification or is refused'
    : `probe account ${account}: needs Google verification or is refused, check it in Agy 管家`
}
