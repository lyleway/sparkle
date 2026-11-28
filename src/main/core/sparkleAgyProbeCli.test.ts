import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import { describe, it, mock } from 'node:test'
import {
  agyCli,
  assertNoLog,
  cacheFileExists,
  cacheKey,
  HANG,
  homeDir,
  HOUR_MS,
  NOW,
  OK,
  outcomesByNode,
  probeCliDir,
  probeDir,
  probeTrapDir,
  readCache,
  runBootstrap,
  snapshot,
  TW1,
  useAgyRig,
  world,
  type CliOutcome
} from './sparkleAgyProbeRig'

const agy = useAgyRig()
const PROXY = 'http://127.0.0.1:18888'

const text = (stream: 'stdout' | 'stderr', body: string, code: number): CliOutcome => ({
  kind: 'chunks',
  chunks: [{ stream, text: body }],
  code
})

describe('sparkleAgyProbe agy CLI request', () => {
  it('runs the official CLI with a private data directory and the cheap model', async () => {
    await runBootstrap(agy())

    const [spawned] = world.spawns
    const logFile = spawned.args[spawned.args.indexOf('--log-file') + 1]
    assert.equal(spawned.bin, path.join(homeDir(), '.local/bin/agy'))
    assert.deepEqual(spawned.args, [
      '--gemini_dir',
      probeDir(),
      '--log-file',
      logFile,
      '--print',
      'Reply with exactly: OK',
      '--model',
      'gemini-3.8-flash-low',
      '--print-timeout',
      '85s',
      '--output-format',
      'text'
    ])
  })

  it('keeps API overrides of the user session out of the probe', async () => {
    const overrides = [
      'GEMINI_API_KEY',
      'GOOGLE_GEMINI_BASE_URL',
      'GOOGLE_API_KEY',
      'CLOUD_CODE_URL'
    ]
    for (const name of overrides) {
      process.env[name] = 'from-the-user-session'
    }

    await runBootstrap(agy())

    const { env } = world.spawns[0]
    for (const name of overrides) {
      assert.equal(name in env, false, `${name} must not reach the probe`)
    }
    assert.equal(env.HOME, homeDir())
    // 用户的 PATH 原样保留，授权页拦截的目录只是排在它前面。
    assert.equal(env.PATH, [probeTrapDir(), process.env.PATH].join(path.delimiter))
  })

  it('sends every connection of the probe through the given proxy and lets nothing bypass it', async () => {
    const saved = new Map<string, string | undefined>()
    const userEnv: Record<string, string> = {
      HTTPS_PROXY: 'http://the-users-proxy:1',
      https_proxy: 'http://the-users-proxy:1',
      HTTP_PROXY: 'http://the-users-proxy:1',
      NO_PROXY: '.googleapis.com,localhost',
      no_proxy: '.googleapis.com,localhost'
    }
    for (const [name, value] of Object.entries(userEnv)) {
      saved.set(name, process.env[name])
      process.env[name] = value
    }

    try {
      await agyCli().requestNativeAgy(90_000, PROXY)
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name]
        } else {
          process.env[name] = value
        }
      }
    }

    const { env } = world.spawns[0]
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) {
      assert.equal(env[name], PROXY, `${name} must point at the given proxy`)
    }
    for (const name of ['NO_PROXY', 'no_proxy']) {
      assert.equal(name in env, false, `${name} would let connections skip the proxy`)
    }
  })

  it('still reports a timeout when the stuck process cannot be killed', async () => {
    world.killFailure = true
    outcomesByNode({ '台湾-1': HANG })

    await runBootstrap(agy())

    assert.deepEqual(world.killed, ['SIGKILL'])
    assertNoLog('error=')
    assert.equal(snapshot()['台湾-1'].reason, '超时')
  })

  it('leaves a process alone that has already answered', async () => {
    await agyCli().requestNativeAgy(90_000, PROXY)

    mock.timers.tick(HOUR_MS)

    assert.deepEqual(world.killed, [])
  })

  it('lets no timeout overtake a process that has exited while its result is still being read', async () => {
    world.outcomes.push({ ...OK, afterExit: () => mock.timers.tick(90_000) })

    const response = await agyCli().requestNativeAgy(90_000, PROXY)

    assert.equal(response.kind, 'response')
    assert.deepEqual(world.killed, [])
  })

  describe('the time agy is told it may take', () => {
    const askedTimeout = (): string => {
      const { args } = world.spawns[world.spawns.length - 1]
      return args[args.indexOf('--print-timeout') + 1]
    }
    const cases: Array<readonly [number, string]> = [
      [90_000, '85s'],
      [21_000, '16s'],
      [20_000, '15s'],
      [10_000, '15s']
    ]
    for (const [allowedMs, expected] of cases) {
      it(`is ${expected} when the probe allows ${allowedMs / 1000} s`, async () => {
        await agyCli().requestNativeAgy(allowedMs, PROXY)

        assert.equal(askedTimeout(), expected)
      })
    }
  })
})

describe('sparkleAgyProbe reading the CLI result', () => {
  const rejections: Array<readonly [string, CliOutcome]> = [
    [
      'a location message on stdout even with exit code 0',
      text('stdout', 'User location is not supported', 0)
    ],
    ['a location message in any letter case', text('stderr', 'USER LOCATION IS NOT SUPPORTED', 1)]
  ]
  for (const [label, outcome] of rejections) {
    it(`judges the node unusable on ${label}`, async () => {
      outcomesByNode({ '台湾-1': outcome })

      await runBootstrap(agy())

      assert.equal(readCache()[cacheKey(TW1)].usable, false)
      assert.equal(world.probedVia.filter((node) => node === '台湾-1').length, 2)
    })
  }

  const failures: Array<readonly [string, string, string]> = [
    ['an authentication problem', 'FAILED_PRECONDITION: account not enabled', 'HTTP 403'],
    ['a permission problem', 'PERMISSION_DENIED', 'HTTP 403'],
    ['a missing login', 'error: not logged in', 'HTTP 403'],
    ['a sign-in request', 'please sign in to continue', 'HTTP 403'],
    ['an authentication failure', 'Authentication failed', 'HTTP 403'],
    ['any other error', 'quota exceeded', 'HTTP 500']
  ]
  for (const [label, body, reason] of failures) {
    it(`does not judge the node on ${label}`, async () => {
      outcomesByNode({ '台湾-1': text('stderr', body, 1) })

      await runBootstrap(agy())

      assert.equal(cacheFileExists(), false, 'no evidence about the node, so nothing is cached')
      assert.deepEqual(snapshot()['台湾-1'], {
        rttMs: 0,
        checkedAt: NOW,
        state: 'failed',
        reason
      })
    })
  }

  const OUTPUT_CAP = 16_384
  for (const stream of ['stdout', 'stderr'] as const) {
    const padded = (length: number): CliOutcome => ({
      kind: 'chunks',
      chunks: [
        { stream, text: 'x'.repeat(length) },
        { stream, text: 'User location is not supported' }
      ],
      code: 1
    })

    it(`reads ${stream} up to the cap and ignores what comes after it`, async () => {
      outcomesByNode({ '台湾-1': padded(OUTPUT_CAP) })
      await runBootstrap(agy())
      assert.equal(cacheFileExists(), false, 'the marker came after the cap')
    })

    it(`still reads a ${stream} chunk that starts just below the cap`, async () => {
      outcomesByNode({ '台湾-1': padded(OUTPUT_CAP - 1) })
      await runBootstrap(agy())
      assert.equal(readCache()[cacheKey(TW1)].usable, false)
    })
  }
})

describe('sparkleAgyProbe probe directory', () => {
  const mainInstallationId = (): string =>
    path.join(homeDir(), '.gemini/antigravity-cli/installation_id')
  const probeInstallationId = (): string => path.join(probeCliDir(), 'installation_id')

  it('reuses the installation id of the main agy directory', async () => {
    mkdirSync(path.dirname(mainInstallationId()), { recursive: true })
    writeFileSync(mainInstallationId(), 'main-id')

    await runBootstrap(agy())

    assert.equal(readFileSync(probeInstallationId(), 'utf8'), 'main-id')
  })

  it('never replaces an installation id the probe already has', async () => {
    mkdirSync(path.dirname(mainInstallationId()), { recursive: true })
    writeFileSync(mainInstallationId(), 'main-id')
    mkdirSync(probeCliDir(), { recursive: true })
    writeFileSync(probeInstallationId(), 'probe-id')

    await runBootstrap(agy())

    assert.equal(readFileSync(probeInstallationId(), 'utf8'), 'probe-id')
  })

  it('probes anyway when the main directory has no installation id', async () => {
    await runBootstrap(agy())

    assert.equal(world.spawns.length, 1)
    assert.equal(existsSync(probeInstallationId()), false)
  })

  it('probes anyway when the probe directory cannot be created', async () => {
    writeFileSync(probeDir(), 'a file where the directory should be')

    await runBootstrap(agy())

    assert.equal(world.spawns.length, 1)
    assertNoLog('error=')
  })

  describe('conversation cleanup', () => {
    const conversations = (): string => path.join(probeCliDir(), 'conversations')

    function add(name: string, ageMs: number): void {
      const file = path.join(conversations(), name)
      writeFileSync(file, 'x')
      const seconds = (NOW - ageMs) / 1000
      utimesSync(file, seconds, seconds)
    }

    function arrange(): void {
      mkdirSync(conversations(), { recursive: true })
    }

    it('removes conversations older than a day and keeps everything else', async () => {
      arrange()
      add('old.db', 25 * HOUR_MS)
      add('old.db-wal', 25 * HOUR_MS)
      add('old.db-shm', 25 * HOUR_MS)
      add('just-over.db', 24 * HOUR_MS + 1000)
      add('exactly-a-day.db', 24 * HOUR_MS)
      add('fresh.db', 23 * HOUR_MS)
      add('notes.txt', 48 * HOUR_MS)

      await runBootstrap(agy())

      assert.deepEqual(readdirSync(conversations()).sort(), [
        'exactly-a-day.db',
        'fresh.db',
        'notes.txt'
      ])
    })

    it('carries on when an old entry cannot be removed', async () => {
      arrange()
      const stuck = path.join(conversations(), 'stuck.db')
      mkdirSync(stuck)
      utimesSync(stuck, (NOW - 48 * HOUR_MS) / 1000, (NOW - 48 * HOUR_MS) / 1000)

      await runBootstrap(agy())

      assert.equal(existsSync(stuck), true)
      assert.equal(world.spawns.length, 1)
      assertNoLog('error=')
    })

    it('starts no agy before the cleanup has finished, even for concurrent requests', async () => {
      arrange()
      add('old.db', 25 * HOUR_MS)
      const stillThere: boolean[] = []
      world.onSpawn = () => {
        stillThere.push(existsSync(path.join(conversations(), 'old.db')))
      }

      await Promise.all([
        agyCli().requestNativeAgy(90_000, PROXY),
        agyCli().requestNativeAgy(90_000, PROXY)
      ])

      assert.deepEqual(stillThere, [false, false])
    })

    it('only cleans up once per process', async () => {
      arrange()
      await runBootstrap(agy())
      add('late.db', 48 * HOUR_MS)

      await runBootstrap(agy())

      assert.equal(existsSync(path.join(conversations(), 'late.db')), true)
    })
  })
})
