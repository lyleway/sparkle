import assert from 'node:assert/strict'
import { before, beforeEach, describe, it, mock } from 'node:test'
import type { AppNotificationPayload } from '../utils/notification'

const shown: AppNotificationPayload[] = []
const dismissed: string[] = []
const tunLines: string[] = []

let logNotifications: typeof import('./coreLogNotifications')

const AUTH_URL = 'https://login.example/a/1'
const authEvent = (
  name: string,
  url: string
): { message: string; data: Record<string, string> } => ({
  message: 'tailscale_auth',
  data: { name, url }
})
const authLine = (name: string, url: string): string =>
  `2026-01-01 [Tailscale](${name}) To start this tsnet server, restart with TS_AUTHKEY set, or go to: ${url}`
const doneLine = (name: string): string => `[Tailscale](${name}) AuthLoop: state is Starting; done`

before(async () => {
  mock.module('../utils/notification', {
    exports: {
      showNotification: (payload: AppNotificationPayload): Promise<void> => {
        shown.push(payload)
        return Promise.resolve()
      },
      dismissNotification: (key: string): void => {
        dismissed.push(key)
      }
    }
  })
  mock.module('./tunStartupGuard', {
    exports: {
      watchTunStartupLogLine: (line: string): void => {
        tunLines.push(line)
      }
    }
  })
  logNotifications = await import('./coreLogNotifications')
})

beforeEach(() => {
  logNotifications.clearTailscaleAuthNotifications()
  logNotifications.resetDirectCoreLogBuffer()
  shown.length = 0
  dismissed.length = 0
  tunLines.length = 0
})

describe('tailscale auth notifications from service events', () => {
  it('shows one persistent warning per auth url and strips the bookkeeping fields', () => {
    logNotifications.notifyCoreLog(authEvent('ts-a', AUTH_URL))
    logNotifications.notifyCoreLog(authEvent('ts-a', AUTH_URL))

    assert.deepEqual(shown, [
      {
        id: `tailscale-auth:${AUTH_URL}`,
        title: 'ts-a 需要 Tailscale 认证',
        body: '点击打开认证链接',
        persistent: true,
        url: AUTH_URL,
        variant: 'warning'
      }
    ])
  })

  it('ignores events without a name and url, and unrelated events', () => {
    logNotifications.notifyCoreLog({ message: 'tailscale_auth', data: { name: 'ts-a' } })
    logNotifications.notifyCoreLog({ message: 'tailscale_auth', data: { url: AUTH_URL } })
    logNotifications.notifyCoreLog({
      message: 'something_else',
      data: { name: 'x', url: AUTH_URL }
    })
    logNotifications.notifyCoreLog({ text: 'a plain core log line' })

    assert.deepEqual(shown, [])
  })

  it('dismisses the notification of a finished auth and reminds again if it is needed again', () => {
    logNotifications.notifyCoreLog(authEvent('ts-b', AUTH_URL))
    logNotifications.notifyCoreLog({ message: 'tailscale_auth_done', data: { name: 'ts-b' } })

    assert.deepEqual(dismissed, [`tailscale-auth:${AUTH_URL}`])

    logNotifications.notifyCoreLog(authEvent('ts-b', AUTH_URL))
    assert.equal(shown.length, 2)
  })

  it('dismisses every pending tailscale notification when no name is given', () => {
    logNotifications.notifyCoreLog(authEvent('ts-c', 'https://login.example/c'))
    logNotifications.notifyCoreLog(authEvent('ts-d', 'https://login.example/d'))

    logNotifications.clearTailscaleAuthNotifications()

    assert.deepEqual(dismissed.sort(), [
      'tailscale-auth:https://login.example/c',
      'tailscale-auth:https://login.example/d'
    ])
  })

  it('does nothing when there is nothing to dismiss', () => {
    logNotifications.clearTailscaleAuthNotifications('nobody')
    logNotifications.clearTailscaleAuthNotifications()

    assert.deepEqual(dismissed, [])
  })
})

describe('tailscale auth notifications from raw core log lines', () => {
  it('extracts the url and stops at whitespace and quotes', () => {
    logNotifications.notifyCoreLog({ text: authLine('ts-e', 'https://login.example/e more text') })
    logNotifications.notifyCoreLog({ text: authLine('ts-f', 'https://login.example/f"tail') })

    assert.deepEqual(
      shown.map((item) => item.url),
      ['https://login.example/e', 'https://login.example/f']
    )
  })

  it('rejects lines whose url is not http(s) or whose name is empty', () => {
    logNotifications.notifyCoreLog({ text: authLine('ts-g', 'ftp://login.example/g') })
    logNotifications.notifyCoreLog({ text: authLine('', 'https://login.example/h') })
    logNotifications.notifyCoreLog({ text: '[Tailscale](ts-i) some other message' })

    assert.deepEqual(shown, [])
  })

  it('closes the notification when the auth loop reports done', () => {
    logNotifications.notifyCoreLog({ text: authLine('ts-j', AUTH_URL) })
    logNotifications.notifyCoreLog({ text: doneLine('ts-j') })

    assert.deepEqual(dismissed, [`tailscale-auth:${AUTH_URL}`])
  })
})

describe('direct core stdout line buffering', () => {
  // 以换行结尾的数据块会把末尾的空串一并交给下游（下游对空行是空操作），断言只关心非空行。
  const nonEmptyTunLines = (): string[] => tunLines.filter((line) => line !== '')

  it('hands only complete lines to the startup guard and joins split chunks', () => {
    logNotifications.handleDirectCoreLogData('first line\nsecond ')
    assert.deepEqual(nonEmptyTunLines(), ['first line'])

    logNotifications.handleDirectCoreLogData(Buffer.from('half\r\nthird\n'))
    assert.deepEqual(nonEmptyTunLines(), ['first line', 'second half', 'third'])
  })

  it('keeps a trailing partial line until it is flushed', () => {
    logNotifications.handleDirectCoreLogData(authLine('ts-k', AUTH_URL))
    assert.deepEqual(shown, [])

    logNotifications.flushDirectCoreLogNotifications()
    assert.equal(shown.length, 1)

    logNotifications.flushDirectCoreLogNotifications()
    assert.equal(shown.length, 1)
  })

  it('drops the partial line of a previous core when the buffer is reset', () => {
    logNotifications.handleDirectCoreLogData(authLine('ts-l', AUTH_URL))
    logNotifications.resetDirectCoreLogBuffer()
    logNotifications.flushDirectCoreLogNotifications()

    assert.deepEqual(shown, [])
  })

  it('caps an unterminated line at its last 16 KiB', () => {
    logNotifications.handleDirectCoreLogData('a'.repeat(20_000))
    logNotifications.handleDirectCoreLogData('\n')

    const lines = nonEmptyTunLines()
    assert.equal(lines.length, 1)
    assert.equal(lines[0].length, 16 * 1024)
  })
})
