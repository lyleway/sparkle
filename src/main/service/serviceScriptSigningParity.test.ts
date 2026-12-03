import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { before, describe, it } from 'node:test'
import axios from 'axios'
import { computeKeyId, generateKeyPair, KeyManager } from './key'

/**
 * 升级脚本（scripts/lib/serviceSignedRequest.ts）与 App（./serviceAuth.ts）各有一份 SPARKLE-AUTH-V2 签名实现。
 * 脚本侧改动或 App 侧改动任何一边，都会让脚本被服务拒绝——这里用 App 自己产出的签名反向校验。
 * App 里签名有两条出口：WebSocket 握手用的 getServiceAuthHeaders，和所有 REST 请求走的 axios 请求拦截器，两条都要验。
 */

type ScriptSigner = typeof import('../../../scripts/lib/serviceSignedRequest')
type ServiceAuthModule = typeof import('./serviceAuth')

let scriptSigner: ScriptSigner
let serviceAuth: ServiceAuthModule
const keyPair = generateKeyPair()

function verifyWithPublicKey(canonical: string, signature: string): boolean {
  const publicKey = crypto.createPublicKey({
    key: Buffer.from(keyPair.publicKey, 'base64'),
    format: 'der',
    type: 'spki'
  })
  return crypto.verify(null, Buffer.from(canonical), publicKey, Buffer.from(signature, 'base64'))
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function createKeyManager(): KeyManager {
  const keyManager = new KeyManager()
  keyManager.setKeyPair(keyPair.publicKey, keyPair.privateKey, keyPair.keyId)
  return keyManager
}

const SIGNATURE_HEADERS = [
  'X-Auth-Version',
  'X-Key-Id',
  'X-Nonce',
  'X-Content-SHA256',
  'X-Timestamp',
  'X-Signature'
]

/** 经 attachServiceAuth 的请求拦截器发一个请求（适配器不联网，只截取最终带上的签名头）。 */
async function captureInterceptorHeaders(request: {
  method: string
  url: string
  data?: unknown
}): Promise<Record<string, string>> {
  const captured: Record<string, string> = {}
  const instance = axios.create({
    baseURL: 'http://localhost',
    adapter: async (config) => {
      for (const name of SIGNATURE_HEADERS) {
        const value = config.headers.get(name)
        if (value != null) captured[name] = String(value)
      }
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config }
    }
  })
  serviceAuth.attachServiceAuth(instance)
  await instance.request(request)
  return captured
}

before(async () => {
  serviceAuth = await import('./serviceAuth')
  scriptSigner = await import('../../../scripts/lib/serviceSignedRequest')
  serviceAuth.setServiceKeyManager(createKeyManager())
})

describe('script signer / app signer parity', () => {
  const requests: Array<[string, string, string]> = [
    ['GET', '/core/controller/connections', ''],
    ['POST', '/core/stop', ''],
    ['PUT', '/core/controller/configs?z=1&force=true&force=false', '{"path":"","payload":""}'],
    ['DELETE', '/core/controller/connections/a%20b%2Fc?q=x%20y&q=a', '']
  ]

  for (const [method, pathWithQuery, body] of requests) {
    it(`script canonical request verifies the app signature: ${method} ${pathWithQuery}`, () => {
      const appHeaders = serviceAuth.getServiceAuthHeaders(
        method,
        pathWithQuery,
        Buffer.from(body)
      )
      const canonical = scriptSigner.buildCanonicalRequest({
        timestamp: appHeaders['X-Timestamp'],
        nonce: appHeaders['X-Nonce'],
        keyId: appHeaders['X-Key-Id'],
        method,
        pathWithQuery,
        bodyHash: appHeaders['X-Content-SHA256']
      })
      assert.equal(verifyWithPublicKey(canonical, appHeaders['X-Signature']), true)
    })

    it(`script and app emit the same header set and body hash: ${method} ${pathWithQuery}`, () => {
      const payload = Buffer.from(body)
      const appHeaders = serviceAuth.getServiceAuthHeaders(method, pathWithQuery, payload)
      const scriptHeaders = scriptSigner.signServiceRequest(method, pathWithQuery, payload, keyPair)
      assert.deepEqual(Object.keys(scriptHeaders).sort(), Object.keys(appHeaders).sort())
      assert.equal(scriptHeaders['X-Content-SHA256'], appHeaders['X-Content-SHA256'])
      assert.equal(scriptHeaders['X-Key-Id'], appHeaders['X-Key-Id'])
      assert.equal(scriptHeaders['X-Auth-Version'], appHeaders['X-Auth-Version'])
    })
  }

  it('derives the same key id, including for padded input', () => {
    assert.equal(scriptSigner.computeKeyId(keyPair.publicKey), computeKeyId(keyPair.publicKey))
    assert.equal(
      scriptSigner.computeKeyId(`  ${keyPair.publicKey}\n`),
      computeKeyId(keyPair.publicKey)
    )
  })
})

describe('axios request interceptor signing (the path every REST call takes)', () => {
  const calls: Array<{ method: string; url: string; data?: unknown; body: string }> = [
    { method: 'get', url: '/core/controller/connections?z=1&a=2&z=0', body: '' },
    {
      method: 'post',
      url: '/core/start',
      data: { core_path: '/x', args: ['-d', 'y'] },
      body: '{"core_path":"/x","args":["-d","y"]}'
    },
    { method: 'delete', url: '/core/controller/connections/a%20b%2Fc?q=x%20y&q=a', body: '' }
  ]

  for (const call of calls) {
    it(`script canonical request verifies the interceptor signature: ${call.method} ${call.url}`, async () => {
      const headers = await captureInterceptorHeaders(call)

      assert.deepEqual(Object.keys(headers).sort(), [...SIGNATURE_HEADERS].sort())
      assert.equal(headers['X-Auth-Version'], '2')
      assert.equal(headers['X-Key-Id'], keyPair.keyId)
      assert.equal(headers['X-Content-SHA256'], sha256Hex(call.body))
      const canonical = scriptSigner.buildCanonicalRequest({
        timestamp: headers['X-Timestamp'],
        nonce: headers['X-Nonce'],
        keyId: headers['X-Key-Id'],
        method: call.method,
        pathWithQuery: call.url,
        bodyHash: headers['X-Content-SHA256']
      })
      assert.equal(verifyWithPublicKey(canonical, headers['X-Signature']), true)
    })
  }
})

describe('before a key is installed', () => {
  it('reports no key, refuses to sign handshakes, and sends REST requests unsigned', async () => {
    serviceAuth.setServiceKeyManager(new KeyManager())
    try {
      assert.equal(serviceAuth.hasServiceAuthKey(), false)
      assert.throws(() => serviceAuth.getServiceAuthHeaders('GET', '/test'), /服务 API 未初始化/)
      assert.deepEqual(await captureInterceptorHeaders({ method: 'get', url: '/test' }), {})
    } finally {
      serviceAuth.setServiceKeyManager(createKeyManager())
    }

    assert.equal(serviceAuth.hasServiceAuthKey(), true)
  })
})
