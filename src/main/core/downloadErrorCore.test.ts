import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import axios, { AxiosError, type AxiosRequestConfig, type AxiosResponse } from 'axios'
import { HttpStatusError, redactUrl, toDownloadError } from './downloadErrorCore'

// 令牌可能在路径、查询串或 `用户:密码@` 里，三处都放进来，错误信息里一个都不能出现。
const PATH_SECRET = 'PATHSECRET0123456789'
const QUERY_SECRET = 'QUERYSECRET'
const USER_SECRET = 'USERSECRET'
const URL_WITH_SECRETS = `https://${USER_SECRET}:p%40ss@sub.example.com:8443/link/${PATH_SECRET}?token=${QUERY_SECRET}&flag=clash#frag`
const REDACTED = 'https://sub.example.com:8443'

function download(code: string | undefined, message: string): AxiosError {
  return new AxiosError(message, code)
}

function messageOf(result: unknown): string {
  assert.ok(result instanceof Error, String(result))
  return result.message
}

/** 服务端回应了非 2xx：axios 的错误带着 `response`，与「没有任何回应」的失败区分开。 */
function rejected(status: number, data: unknown): AxiosError {
  return new AxiosError(
    `Request failed with status code ${status}`,
    'ERR_BAD_REQUEST',
    undefined,
    undefined,
    { status, data } as AxiosResponse
  )
}

function statusErrorOf(result: unknown): HttpStatusError {
  assert.ok(result instanceof HttpStatusError, String(result))
  return result
}

describe('redactUrl', () => {
  it('keeps the scheme, host and port only', () => {
    assert.equal(redactUrl(URL_WITH_SECRETS), REDACTED)
  })

  it('leaves no trace of the path, query, fragment or credentials', () => {
    const redacted = redactUrl(URL_WITH_SECRETS)
    for (const secret of [PATH_SECRET, QUERY_SECRET, USER_SECRET, 'frag', 'flag']) {
      assert.ok(!redacted.includes(secret), `${secret} survived in ${redacted}`)
    }
  })

  it('drops the port when it is the scheme default', () => {
    assert.equal(redactUrl('https://sub.example.com:443/a?b=c'), 'https://sub.example.com')
  })

  it('keeps the brackets of an IPv6 host', () => {
    assert.equal(redactUrl('http://[2001:db8::1]:9090/x?t=1'), 'http://[2001:db8::1]:9090')
  })

  it('shows a placeholder, never the input, when the address cannot be parsed', () => {
    const redacted = redactUrl(`not a url?token=${QUERY_SECRET}`)
    assert.ok(!redacted.includes(QUERY_SECRET), redacted)
    assert.notEqual(redacted, '')
  })
})

describe('toDownloadError', () => {
  const cases = [
    ['ECONNRESET', 'socket hang up', `网络连接被重置或超时：${REDACTED}`],
    ['ECONNABORTED', 'timeout of 0ms exceeded', `网络连接被重置或超时：${REDACTED}`],
    ['CERT_HAS_EXPIRED', 'certificate has expired', `服务器证书已过期：${REDACTED}`],
    [
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'unable to verify the first certificate',
      `无法验证服务器证书：${REDACTED}`
    ],
    [undefined, 'Certificate verification failed: x', `证书验证失败：${REDACTED}`]
  ] as const

  for (const [code, message, expected] of cases) {
    it(`words ${code ?? message} for the user without the subscription address`, () => {
      const text = messageOf(toDownloadError(download(code, message), URL_WITH_SECRETS))

      assert.equal(text, expected)
      for (const secret of [PATH_SECRET, QUERY_SECRET, USER_SECRET]) {
        assert.ok(!text.includes(secret), `${secret} survived in ${text}`)
      }
    })
  }

  it('lets the error code decide before the message text', () => {
    const text = messageOf(
      toDownloadError(download('ECONNRESET', 'Certificate verification failed'), URL_WITH_SECRETS)
    )

    assert.equal(text, `网络连接被重置或超时：${REDACTED}`)
  })

  it('passes any other axios failure through as a request failure', () => {
    const text = messageOf(
      toDownloadError(
        download('ERR_BAD_RESPONSE', 'Request failed with status code 503'),
        URL_WITH_SECRETS
      )
    )

    assert.equal(text, '请求失败：Request failed with status code 503')
  })

  it('hands back anything that is not an axios failure untouched', () => {
    const own = new Error('证书指纹不匹配')

    assert.equal(toDownloadError(own, URL_WITH_SECRETS), own)
    assert.equal(toDownloadError('boom', URL_WITH_SECRETS), 'boom')
    assert.equal(toDownloadError(undefined, URL_WITH_SECRETS), undefined)
  })

  it('does not call a failure without any response an HTTP status error', () => {
    const result = toDownloadError(
      download('ENOTFOUND', 'getaddrinfo ENOTFOUND x'),
      URL_WITH_SECRETS
    )

    assert.ok(!(result instanceof HttpStatusError), String(result))
  })
})

describe('toDownloadError with an HTTP error status', () => {
  it('carries the status code and how the response begins', () => {
    const error = statusErrorOf(
      toDownloadError(rejected(429, 'Too  Many\nRequests'), URL_WITH_SECRETS)
    )

    assert.equal(error.name, 'HttpStatusError')
    assert.equal(error.status, 429)
    assert.equal(
      error.message,
      '请求失败：Request failed with status code 429；响应开头：「Too Many Requests」'
    )
  })

  it('carries a one-line JSON error body whole, so its reason is not cut off', () => {
    const body = `{"ErrorCode":"InvalidArgument","ErrorMessage":"Subdomain 'cn-sub-abcdefghij' is invalid"}`
    const error = statusErrorOf(toDownloadError(rejected(400, body), URL_WITH_SECRETS))

    assert.equal(
      error.message,
      `请求失败：Request failed with status code 400；响应开头：「${body}」`
    )
  })

  it('stays the plain request failure text when the response has no text body', () => {
    for (const data of ['', ' \n ', undefined, { status: 'error' }]) {
      const error = statusErrorOf(toDownloadError(rejected(503, data), URL_WITH_SECRETS))

      assert.equal(error.status, 503)
      assert.equal(error.message, '请求失败：Request failed with status code 503')
    }
  })

  it('hides credential values the response repeats', () => {
    const text = messageOf(
      toDownloadError(rejected(401, '{"error":"bad","token":"abc123"}'), URL_WITH_SECRETS)
    )

    assert.match(text, /"token":\*\*\*/)
    assert.ok(!text.includes('abc123'), text)
  })

  it('hides every part of the subscription address that a server echoes back', () => {
    const echoes = [
      `Cannot GET /link/${PATH_SECRET}?token=${QUERY_SECRET}&flag=clash`,
      `${URL_WITH_SECRETS} is not allowed`,
      `no access for ${USER_SECRET}:p@ss`,
      `parameter ${QUERY_SECRET} rejected`
    ]

    for (const echo of echoes) {
      const text = messageOf(toDownloadError(rejected(404, echo), URL_WITH_SECRETS))
      for (const secret of [PATH_SECRET, QUERY_SECRET, USER_SECRET]) {
        assert.ok(!text.includes(secret), `${secret} survived in ${text}`)
      }
    }
  })

  it('hides the decoded form of a percent-encoded address as well', () => {
    const text = messageOf(
      toDownloadError(
        rejected(404, 'No page for ab cdef-DECODEDSECRET'),
        'https://sub.example.com/link/ab%20cdef-DECODEDSECRET'
      )
    )

    assert.ok(!text.includes('DECODEDSECRET'), text)
  })

  it('leaves ordinary words alone that merely resemble short parts of the address', () => {
    const text = messageOf(
      toDownloadError(rejected(404, 'api sub not found'), 'https://sub.example.com/api/sub?x=1')
    )

    assert.match(text, /响应开头：「api sub not found」/)
  })
})

// 「请求失败：」后面是 axios / Node 自己写的消息；升级后它们若开始回显地址，这里会第一个发现。
describe('toDownloadError with failures raised by real axios', () => {
  const tail = `/link/${PATH_SECRET}?token=${QUERY_SECRET}`
  let server: Server
  let origin = ''

  before(async () => {
    server = createServer((request, response) => {
      const requested = request.url ?? ''
      if (requested.startsWith('/loop')) {
        response.writeHead(302, { location: requested }).end()
      } else if (requested.startsWith('/big')) {
        response.end('x'.repeat(5000))
      } else if (requested.startsWith('/notice')) {
        response.writeHead(429).end('Too Many Requests')
      } else if (requested.startsWith('/echo')) {
        // Web 框架的 404 页常把请求地址原样写回页面。
        response.writeHead(404).end(`Cannot GET ${requested}`)
      } else if (requested.startsWith('/json')) {
        response.writeHead(400, { 'content-type': 'application/json' }).end('{"status":"error"}')
      } else {
        response.writeHead(requested.startsWith('/missing') ? 404 : 503).end()
      }
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(() => {
    server.closeAllConnections()
    server.close()
  })

  async function closedPortOrigin(): Promise<string> {
    const probe = createServer()
    await new Promise<void>((resolve) => {
      probe.listen(0, '127.0.0.1', resolve)
    })
    const { port } = probe.address() as AddressInfo
    await new Promise<void>((resolve) => {
      probe.close(() => resolve())
    })
    return `http://127.0.0.1:${port}`
  }

  async function failureOf(url: string, config: AxiosRequestConfig): Promise<unknown> {
    try {
      await axios.get(url, { proxy: false, timeout: 4000, ...config })
    } catch (error) {
      return error
    }
    throw new Error('the request was expected to fail')
  }

  async function assertAddressStaysOut(
    url: string,
    config: AxiosRequestConfig = {}
  ): Promise<void> {
    const text = messageOf(toDownloadError(await failureOf(url, config), url))
    for (const secret of [PATH_SECRET, QUERY_SECRET]) {
      assert.ok(!text.includes(secret), `${secret} survived in ${text}`)
    }
  }

  it('keeps the address out of an HTTP error status', () =>
    assertAddressStaysOut(`${origin}/status${tail}`))

  it('reports the status code and how the response begins', async () => {
    const url = `${origin}/notice${tail}`

    const error = statusErrorOf(
      toDownloadError(await failureOf(url, { responseType: 'text' }), url)
    )

    assert.equal(error.status, 429)
    assert.equal(
      error.message,
      '请求失败：Request failed with status code 429；响应开头：「Too Many Requests」'
    )
  })

  it('keeps the address out of an error page that writes it back', async () => {
    const url = `${origin}/echo${tail}`

    const text = messageOf(toDownloadError(await failureOf(url, { responseType: 'text' }), url))

    assert.match(text, /响应开头：「Cannot GET /)
    for (const secret of [PATH_SECRET, QUERY_SECRET]) {
      assert.ok(!text.includes(secret), `${secret} survived in ${text}`)
    }
  })

  it('adds no response beginning once axios has parsed the body into an object', async () => {
    const url = `${origin}/json${tail}`

    const error = statusErrorOf(toDownloadError(await failureOf(url, {}), url))

    assert.equal(error.message, '请求失败：Request failed with status code 400')
  })

  it('keeps the address out of a missing page', () =>
    assertAddressStaysOut(`${origin}/missing${tail}`))

  it('keeps the address out of a redirect loop', () =>
    assertAddressStaysOut(`${origin}/loop${tail}`))

  it('keeps the address out of an oversized response', () =>
    assertAddressStaysOut(`${origin}/big${tail}`, { maxContentLength: 100 }))

  it('keeps the address out of a refused connection', async () =>
    assertAddressStaysOut(`${await closedPortOrigin()}${tail}`))

  it('keeps the address out of an unsupported scheme', () =>
    assertAddressStaysOut(`ftp://127.0.0.1${tail}`))

  it('keeps the address out of an unparseable address', () =>
    assertAddressStaysOut(`http://[bad${tail}`))
})
