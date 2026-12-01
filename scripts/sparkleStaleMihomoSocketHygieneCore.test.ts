import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ADMIN_REMOVE_TIMEOUT_MS,
  formatStaleMihomoApiSocketAction,
  removeStaleMihomoApiSocket,
  shouldRemoveStaleMihomoApiSocket,
  type StaleSocketRemovalDeps
} from './sparkleStaleMihomoSocketHygieneCore'

const SOCKET = '/tmp/sparkle-mihomo-api.sock'

describe('sparkleStaleMihomoSocketHygieneCore', () => {
  it('removes socket when file exists but probe ECONNREFUSED', () => {
    const input = { exists: true, probeError: 'connect ECONNREFUSED /tmp/sparkle-mihomo-api.sock' }
    assert.equal(shouldRemoveStaleMihomoApiSocket(input), true)
    assert.match(
      formatStaleMihomoApiSocketAction('/tmp/sparkle-mihomo-api.sock', input) ?? '',
      /remove stale/
    )
  })

  it('keeps live socket when probe succeeds', () => {
    const input = { exists: true, probeError: null }
    assert.equal(shouldRemoveStaleMihomoApiSocket(input), false)
    assert.equal(formatStaleMihomoApiSocketAction('/tmp/sparkle-mihomo-api.sock', input), null)
  })

  it('ignores missing socket', () => {
    const input = { exists: false, probeError: null }
    assert.equal(shouldRemoveStaleMihomoApiSocket(input), false)
  })
})

function errno(code: string): Error {
  return Object.assign(new Error(`${code}: simulated, unlink '${SOCKET}'`), { code })
}

interface Calls {
  unlink: string[]
  adminRemove: Array<{ socketPath: string; timeoutMs: number }>
}

function fakeDeps(overrides: Partial<StaleSocketRemovalDeps> = {}): {
  deps: StaleSocketRemovalDeps
  calls: Calls
} {
  const calls: Calls = { unlink: [], adminRemove: [] }
  const deps: StaleSocketRemovalDeps = {
    unlink: (socketPath) => {
      calls.unlink.push(socketPath)
    },
    adminRemove: (socketPath, timeoutMs) => {
      calls.adminRemove.push({ socketPath, timeoutMs })
    },
    nonInteractive: false,
    ...overrides
  }
  return { deps, calls }
}

describe('removeStaleMihomoApiSocket', () => {
  it('removes with a plain unlink and never elevates when the file is ours', () => {
    const { deps, calls } = fakeDeps()
    assert.deepEqual(removeStaleMihomoApiSocket(SOCKET, deps), { kind: 'removed' })
    assert.deepEqual(calls.unlink, [SOCKET])
    assert.equal(calls.adminRemove.length, 0)
  })

  for (const code of ['EACCES', 'EPERM']) {
    it(`elevates once, bounded by the hard timeout, on ${code}`, () => {
      const { deps, calls } = fakeDeps({
        unlink: () => {
          throw errno(code)
        }
      })
      assert.deepEqual(removeStaleMihomoApiSocket(SOCKET, deps), { kind: 'removed-with-admin' })
      assert.deepEqual(calls.adminRemove, [
        { socketPath: SOCKET, timeoutMs: ADMIN_REMOVE_TIMEOUT_MS }
      ])
    })
  }

  it('never opens a dialog in non-interactive mode and tells how to remove it by hand', () => {
    const { deps, calls } = fakeDeps({
      nonInteractive: true,
      unlink: () => {
        throw errno('EPERM')
      }
    })
    const outcome = removeStaleMihomoApiSocket(SOCKET, deps)
    assert.equal(outcome.kind, 'left-in-place')
    assert.match(
      outcome.kind === 'left-in-place' ? outcome.reason : '',
      /sudo rm -f \/tmp\/sparkle-mihomo-api\.sock/
    )
    assert.equal(calls.adminRemove.length, 0)
  })

  it('gives up without throwing when the prompt times out or is cancelled', () => {
    const { deps } = fakeDeps({
      unlink: () => {
        throw errno('EACCES')
      },
      adminRemove: () => {
        throw Object.assign(new Error('spawnSync osascript ETIMEDOUT'), { code: 'ETIMEDOUT' })
      }
    })
    const outcome = removeStaleMihomoApiSocket(SOCKET, deps)
    assert.equal(outcome.kind, 'left-in-place')
    assert.match(
      outcome.kind === 'left-in-place' ? outcome.reason : '',
      /admin remove failed: .*ETIMEDOUT/
    )
  })

  it('does not elevate for errors other than permission denied', () => {
    const { deps, calls } = fakeDeps({
      unlink: () => {
        throw errno('EBUSY')
      }
    })
    const outcome = removeStaleMihomoApiSocket(SOCKET, deps)
    assert.equal(outcome.kind, 'left-in-place')
    assert.match(outcome.kind === 'left-in-place' ? outcome.reason : '', /EBUSY/)
    assert.equal(calls.adminRemove.length, 0)
  })

  it('keeps the elevation wait finite: Node treats timeout 0 as unlimited', () => {
    assert.ok(Number.isFinite(ADMIN_REMOVE_TIMEOUT_MS))
    assert.ok(ADMIN_REMOVE_TIMEOUT_MS > 0)
    assert.ok(ADMIN_REMOVE_TIMEOUT_MS <= 120_000)
  })
})
