import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decideServiceFallback, type ServiceInstallState } from './serviceFallbackPolicyCore'

const installStates: ServiceInstallState[] = [
  'running',
  'stopped',
  'paused',
  'unknown',
  'need-init',
  'not-installed'
]

describe('service fallback policy', () => {
  it('refuses on macOS 26 whenever the service is installed in any state', () => {
    for (const installState of installStates.filter((state) => state !== 'not-installed')) {
      for (const osRelease of ['25.0.0', '25.5.0', '26.0.0', '99.1.2']) {
        assert.deepEqual(
          decideServiceFallback({ platform: 'darwin', osRelease, installState }),
          { allowed: false, reason: 'macos26-service-installed' },
          `${osRelease} ${installState}`
        )
      }
    }
  })

  it('allows on macOS 26 only when the service is not installed at all', () => {
    assert.deepEqual(
      decideServiceFallback({
        platform: 'darwin',
        osRelease: '25.5.0',
        installState: 'not-installed'
      }),
      { allowed: true }
    )
  })

  it('allows on macOS 15 and older whatever the service state is', () => {
    for (const installState of installStates) {
      for (const osRelease of ['24.6.0', '23.0.0', '19.6.0']) {
        assert.deepEqual(
          decideServiceFallback({ platform: 'darwin', osRelease, installState }),
          { allowed: true },
          `${osRelease} ${installState}`
        )
      }
    }
  })

  it('never applies off macOS, even for release strings that look like macOS 26', () => {
    for (const platform of ['win32', 'linux', 'freebsd'] as const) {
      for (const installState of installStates) {
        assert.deepEqual(
          decideServiceFallback({ platform, osRelease: '25.5.0', installState }),
          { allowed: true },
          `${platform} ${installState}`
        )
      }
    }
  })

  it('treats an unreadable release as an old system rather than refusing blindly', () => {
    for (const osRelease of ['', 'abc', '.5']) {
      assert.deepEqual(
        decideServiceFallback({ platform: 'darwin', osRelease, installState: 'running' }),
        { allowed: true },
        JSON.stringify(osRelease)
      )
    }
  })

  it('refuses exactly when macOS 26 or newer meets an installed service', () => {
    const platforms = ['darwin', 'win32', 'linux'] as const
    const releases = ['24.9.9', '25.0.0', '26.1.0', '', 'x']

    for (const platform of platforms) {
      for (const osRelease of releases) {
        for (const installState of installStates) {
          const major = parseInt(osRelease.split('.')[0] ?? '', 10)
          const refused =
            platform === 'darwin' &&
            Number.isFinite(major) &&
            major >= 25 &&
            installState !== 'not-installed'

          assert.equal(
            decideServiceFallback({ platform, osRelease, installState }).allowed,
            !refused,
            `${platform} ${JSON.stringify(osRelease)} ${installState}`
          )
        }
      }
    }
  })
})
