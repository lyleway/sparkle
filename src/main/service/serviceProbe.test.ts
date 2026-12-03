import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import { makeTempDir } from '../../../scripts/testing/tempDirs'

type RequestHandler = (request: http.IncomingMessage, response: http.ServerResponse) => void

const world: {
  socketPath: string
  hasKey: boolean
  signedRequests: Array<[string, string]>
  respond: RequestHandler
  received: http.IncomingMessage[]
} = {
  socketPath: '',
  hasKey: true,
  signedRequests: [],
  respond: (_request, response) => response.writeHead(200).end('ok'),
  received: []
}

let probeServiceApi: typeof import('./serviceProbe').probeServiceApi
let server: http.Server

before(async () => {
  world.socketPath = path.join(makeTempDir('sp-'), 's.sock')
  server = http.createServer((request, response) => {
    world.received.push(request)
    world.respond(request, response)
  })
  await new Promise<void>((resolve) => {
    server.listen(world.socketPath, resolve)
  })

  mock.module('../utils/dirs', { exports: { serviceIpcPath: () => world.socketPath } })
  mock.module('./serviceAuth', {
    exports: {
      hasServiceAuthKey: () => world.hasKey,
      getServiceAuthHeaders: (method: string, requestPath: string) => {
        world.signedRequests.push([method, requestPath])
        return { authorization: 'SPARKLE-SIGNATURE' }
      }
    }
  })
  ;({ probeServiceApi } = await import('./serviceProbe'))
})

after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
})

beforeEach(() => {
  world.hasKey = true
  world.signedRequests = []
  world.received = []
  world.respond = (_request, response) => response.writeHead(200).end('ok')
})

describe('probeServiceApi', () => {
  it('reports the service as usable when /test answers 2xx, with a signed request', async () => {
    assert.equal(await probeServiceApi(), true)

    assert.equal(world.received.length, 1)
    assert.equal(world.received[0].method, 'GET')
    assert.equal(world.received[0].url, '/test')
    assert.equal(world.received[0].headers.authorization, 'SPARKLE-SIGNATURE')
    assert.deepEqual(world.signedRequests, [['GET', '/test']])
  })

  it('sends the request unsigned while no key has been installed yet', async () => {
    world.hasKey = false

    assert.equal(await probeServiceApi(), true)
    assert.equal(world.received[0].headers.authorization, undefined)
    assert.deepEqual(world.signedRequests, [])
  })

  for (const status of [301, 302, 401, 403, 404, 409, 500, 503]) {
    it(`reports the service as not usable on HTTP ${status}`, async () => {
      world.respond = (_request, response) => response.writeHead(status).end('no')

      assert.equal(await probeServiceApi(), false)
    })
  }

  it('gives up on a service that accepts the connection but never answers', async () => {
    world.respond = () => {}
    const startedAt = Date.now()

    assert.equal(await probeServiceApi(150), false)
    assert.ok(Date.now() - startedAt < 2_000)
  })

  it('reports the service as not usable when the connection is dropped mid-request', async () => {
    world.respond = (request) => request.socket.destroy()

    assert.equal(await probeServiceApi(), false)
  })

  it('reports the service as not usable when the socket does not exist', async () => {
    const original = world.socketPath
    world.socketPath = path.join(path.dirname(original), 'missing.sock')

    try {
      assert.equal(await probeServiceApi(), false)
    } finally {
      world.socketPath = original
    }
  })
})
