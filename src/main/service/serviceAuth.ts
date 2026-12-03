// [INPUT] key::KeyManager (POS: service 通信的密钥对与签名) · axios（只用类型）· node:crypto
// [OUTPUT] setServiceKeyManager · hasServiceAuthKey · getServiceAuthHeaders · attachServiceAuth
// [POS] 与 sparkle-service 通信的 SPARKLE-AUTH-V2 请求签名：持有当前密钥管理器，为 axios 请求（请求拦截器）
//       与 WebSocket 握手生成同一套签名头；规范串与升级脚本的签名实现逐字一致，由 serviceScriptSigningParity.test.ts 锁定。
import type { AxiosInstance, AxiosRequestConfig, InternalAxiosRequestConfig } from 'axios'
import crypto from 'crypto'
import { KeyManager } from './key'

let keyManager: KeyManager | null = null

export const setServiceKeyManager = (km: KeyManager): void => {
  keyManager = km
}

export const hasServiceAuthKey = (): boolean => keyManager?.isInitialized() === true

function getHeaderValue(config: AxiosRequestConfig, name: string): string {
  const headers = config.headers as
    | Record<string, unknown>
    | { get?: (headerName: string) => string | undefined | null }
    | undefined

  if (!headers) {
    return ''
  }

  if ('get' in headers && typeof headers.get === 'function') {
    return String(headers.get(name) || headers.get(name.toLowerCase()) || '')
  }

  return String(headers[name] || headers[name.toLowerCase()] || headers[name.toUpperCase()] || '')
}

function shouldUseJsonEncoding(config: AxiosRequestConfig): boolean {
  const contentType = getHeaderValue(config, 'Content-Type').toLowerCase()
  return contentType === '' || contentType.includes('application/json')
}

function getRequestBodyBytes(config: AxiosRequestConfig): Buffer {
  const data = config.data

  if (data == null) {
    return Buffer.alloc(0)
  }

  if (Buffer.isBuffer(data)) {
    return data
  }

  if (data instanceof Uint8Array) {
    return Buffer.from(data)
  }

  if (data instanceof ArrayBuffer) {
    return Buffer.from(data)
  }

  if (typeof data === 'string') {
    return Buffer.from(shouldUseJsonEncoding(config) ? JSON.stringify(data) : data)
  }

  if (data instanceof URLSearchParams) {
    return Buffer.from(data.toString())
  }

  if (typeof data === 'object') {
    return Buffer.from(JSON.stringify(data))
  }

  return Buffer.from(String(data))
}

function canonicalizeQuery(urlObj: URL): string {
  const source = new URLSearchParams(urlObj.search)
  const keys = Array.from(new Set(source.keys())).sort()
  const target = new URLSearchParams()

  for (const key of keys) {
    const values = source.getAll(key).sort()
    for (const value of values) {
      target.append(key, value)
    }
  }

  return target.toString()
}

function resolveRequestUrl(instance: AxiosInstance, config: AxiosRequestConfig): URL {
  return new URL(instance.getUri(config))
}

function buildCanonicalRequest(
  instance: AxiosInstance,
  config: AxiosRequestConfig,
  timestamp: string,
  nonce: string,
  keyId: string,
  bodyHash: string
): string {
  const resolvedUrl = resolveRequestUrl(instance, config)
  const path = resolvedUrl.pathname || '/'
  const query = canonicalizeQuery(resolvedUrl)

  return [
    'SPARKLE-AUTH-V2',
    timestamp,
    nonce,
    keyId,
    (config.method || 'GET').toUpperCase(),
    path,
    query,
    bodyHash
  ].join('\n')
}

function signServiceRequest(
  instance: AxiosInstance,
  config: InternalAxiosRequestConfig
): InternalAxiosRequestConfig {
  if (keyManager?.isInitialized()) {
    const bodyBytes = getRequestBodyBytes(config)
    const bodyHash = crypto.createHash('sha256').update(bodyBytes).digest('hex')
    const timestamp = Date.now().toString()
    const nonce = crypto.randomBytes(16).toString('base64url')
    const keyId = keyManager.getKeyID()
    const canonical = buildCanonicalRequest(instance, config, timestamp, nonce, keyId, bodyHash)
    const signature = keyManager.signData(canonical)

    config.headers['X-Auth-Version'] = '2'
    config.headers['X-Key-Id'] = keyId
    config.headers['X-Nonce'] = nonce
    config.headers['X-Content-SHA256'] = bodyHash
    config.headers['X-Timestamp'] = timestamp
    config.headers['X-Signature'] = signature
  }

  return config
}

export function attachServiceAuth(instance: AxiosInstance): void {
  instance.interceptors.request.use((config) => signServiceRequest(instance, config))
}

export const getServiceAuthHeaders = (
  method: string,
  pathWithQuery: string,
  body: Buffer = Buffer.alloc(0)
): Record<string, string> => {
  if (!keyManager?.isInitialized()) {
    throw new Error('服务 API 未初始化')
  }

  const bodyHash = crypto.createHash('sha256').update(body).digest('hex')
  const timestamp = Date.now().toString()
  const nonce = crypto.randomBytes(16).toString('base64url')
  const keyId = keyManager.getKeyID()
  const urlObj = new URL(pathWithQuery, 'http://localhost')
  const canonical = [
    'SPARKLE-AUTH-V2',
    timestamp,
    nonce,
    keyId,
    method.toUpperCase(),
    urlObj.pathname || '/',
    canonicalizeQuery(urlObj),
    bodyHash
  ].join('\n')
  const signature = keyManager.signData(canonical)

  return {
    'X-Auth-Version': '2',
    'X-Key-Id': keyId,
    'X-Nonce': nonce,
    'X-Content-SHA256': bodyHash,
    'X-Timestamp': timestamp,
    'X-Signature': signature
  }
}
