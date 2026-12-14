import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import { poolNodeNameOf } from '../core/cursorStablePoolCore'

interface RecordedRequest {
  method: string
  url: string
  gistContent?: string
}

const GIST_DESCRIPTION = 'Auto Synced Sparkle Runtime Config'
const POOL_SECRET = 'POOL-NODE-CREDENTIAL'
const OWN_NODE_SECRET = 'OWN-NODE-CREDENTIAL'

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })

const runtimeConfig = (): Record<string, unknown> => ({
  proxies: [
    {
      name: poolNodeNameOf('日本 01'),
      type: 'trojan',
      server: 'jp.example.com',
      password: POOL_SECRET
    },
    { name: '自带节点', type: 'trojan', server: 'own.example.com', password: OWN_NODE_SECRET }
  ],
  'proxy-groups': [
    { name: '🎯 Cursor 专用', type: 'fallback', proxies: [poolNodeNameOf('日本 01')] }
  ]
})

describe('uploadRuntimeConfig', () => {
  let server: Server
  let uploads: typeof import('./gistApi')
  let requests: RecordedRequest[]
  let existingGists: Array<{ id: string; description: string; html_url: string }>
  let appConfig: Record<string, unknown>

  before(async () => {
    // axios 经本机代理端口发出请求：把这个端口指向本测试的服务，就能看到真正发给 GitHub 的内容。
    server = createServer(async (request, response) => {
      const body = await readBody(request)
      const parsed = body
        ? (JSON.parse(body) as { files?: Record<string, { content: string }> })
        : {}
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        gistContent: parsed.files?.['sparkle.yaml']?.content
      })
      response.setHeader('Content-Type', 'application/json')
      response.end(request.method === 'GET' ? JSON.stringify(existingGists) : '{}')
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const port = (server.address() as AddressInfo).port

    mock.module('../config', {
      exports: {
        getAppConfig: async () => appConfig,
        getControledMihomoConfig: async () => ({ 'mixed-port': port })
      }
    })
    mock.module('../core/factory', { exports: { getRuntimeConfig: async () => runtimeConfig() } })
    uploads = await import('./gistApi')
  })

  beforeEach(() => {
    requests = []
    existingGists = []
    appConfig = { githubToken: 'token', gistSyncEnabled: true }
  })

  after(async () => {
    await new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections()
    })
  })

  const uploadedContent = (method: string): string => {
    const upload = requests.find((request) => request.method === method)
    assert.ok(upload?.gistContent, `no ${method} upload captured: ${JSON.stringify(requests)}`)
    return upload.gistContent
  }

  it('creates the gist without the stable pool nodes and their credentials', async () => {
    await uploads.uploadRuntimeConfig()

    const content = uploadedContent('POST')
    assert.equal(content.includes(POOL_SECRET), false)
    assert.ok(content.includes('🎯 Cursor 专用'), 'the group stays in the shared config')
    assert.ok(content.includes(OWN_NODE_SECRET), 'other inline nodes are uploaded as before')
  })

  it('updates an existing gist the same way', async () => {
    existingGists = [{ id: 'g1', description: GIST_DESCRIPTION, html_url: 'https://gist/g1' }]

    await uploads.uploadRuntimeConfig()

    const content = uploadedContent('PATCH')
    assert.equal(content.includes(POOL_SECRET), false)
    assert.ok(content.includes(OWN_NODE_SECRET))
  })

  it('sends nothing while Gist sync is off', async () => {
    appConfig = { githubToken: 'token', gistSyncEnabled: false }

    await uploads.uploadRuntimeConfig()

    assert.deepEqual(requests, [])
  })
})
