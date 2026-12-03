import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifySignInFailure,
  decodeStoredLogin,
  describeAccountIneligible,
  describeSignInFailure,
  parseProbeAccounts,
  slotNeedsSync,
  toSlotText
} from './sparkleAgyProbeLoginCore'
import {
  LOGIN_REJECTED_LOG,
  loginPayload,
  managerBackup,
  NO_LOGIN_PROMPT_LOG,
  REFRESH_INTERNAL_FAILURE_LOG,
  REFRESH_NETWORK_FAILED_LOG
} from './sparkleAgyProbeWorld'

const ACCOUNT = 'probe@gmail.com'

describe('parseProbeAccounts', () => {
  it('lists the accounts line by line, the first being the preferred one', () => {
    assert.deepEqual(parseProbeAccounts(`${ACCOUNT}\n`), [ACCOUNT])
    assert.deepEqual(parseProbeAccounts(`\r\n  ${ACCOUNT}  \r\nother@gmail.com\r\n`), [
      ACCOUNT,
      'other@gmail.com'
    ])
  })

  it('lists an account once however often it is written, keeping the first position', () => {
    assert.deepEqual(parseProbeAccounts(`${ACCOUNT}\nother@gmail.com\n${ACCOUNT}\n`), [
      ACCOUNT,
      'other@gmail.com'
    ])
  })

  it('rejects anything that cannot be a mailbox name', () => {
    for (const text of ['', '   \n\n', 'probe', 'probe@gmail', 'a b@gmail.com', 'a/b@gmail.com']) {
      assert.equal(parseProbeAccounts(text), undefined, JSON.stringify(text))
    }
  })

  it('rejects the whole file when any line is not an account, so a mistyped backup is never skipped silently', () => {
    assert.equal(parseProbeAccounts(`not an account\n${ACCOUNT}`), undefined)
    assert.equal(parseProbeAccounts(`${ACCOUNT}\nnot an account`), undefined)
  })
})

describe('decodeStoredLogin', () => {
  const payload = loginPayload(ACCOUNT, 'rt-1', { writer_id: 'manager' })

  it('reads the bare JSON of the CLI login file', () => {
    assert.deepEqual(decodeStoredLogin(JSON.stringify(payload)), payload)
  })

  it('reads the keychain backup, with or without its prefix and surrounding whitespace', () => {
    const prefixed = managerBackup(payload)
    const bare = prefixed.replace('go-keyring-base64:', '')

    assert.deepEqual(decodeStoredLogin(`${prefixed}\n`), payload)
    assert.deepEqual(decodeStoredLogin(bare), payload)
  })

  it('refuses text that cannot log anyone in', () => {
    const noRefreshToken = { ...payload, token: { access_token: 'at' } }
    const emptyRefreshToken = loginPayload(ACCOUNT, '')
    const blankRefreshToken = loginPayload(ACCOUNT, ' \n')
    const noToken = { auth_method: 'consumer' }
    for (const text of [
      '',
      'not a login',
      '[]',
      'null',
      '{"token": "x"}',
      JSON.stringify(noRefreshToken),
      JSON.stringify(emptyRefreshToken),
      JSON.stringify(blankRefreshToken),
      JSON.stringify(noToken),
      managerBackup(noToken),
      `go-keyring-base64:${Buffer.from('plain text').toString('base64')}`
    ]) {
      assert.equal(decodeStoredLogin(text), undefined, text)
    }
  })
})

describe('toSlotText', () => {
  const methodOf = (payload: Record<string, unknown>): unknown => {
    const login = decodeStoredLogin(JSON.stringify(payload))
    assert.ok(login)
    return JSON.parse(toSlotText(login)).auth_method
  }

  it('normalizes a missing, blank or generic login method to consumer', () => {
    for (const method of [undefined, '', '  ', 'oauth', ' oauth\n', 7, null]) {
      assert.equal(methodOf(loginPayload(ACCOUNT, 'rt', { auth_method: method })), 'consumer')
    }
  })

  it('keeps any other login method exactly as it is', () => {
    assert.equal(methodOf(loginPayload(ACCOUNT, 'rt', { auth_method: 'workspace' })), 'workspace')
    assert.equal(
      methodOf(loginPayload(ACCOUNT, 'rt', { auth_method: ' workspace ' })),
      ' workspace '
    )
  })

  it('passes every other field through untouched, unknown ones included', () => {
    const payload = loginPayload(ACCOUNT, 'rt-2', { writer_id: 'manager', extra: { nested: [1] } })
    const login = decodeStoredLogin(JSON.stringify(payload))
    assert.ok(login)

    const text = toSlotText(login)

    assert.deepEqual(JSON.parse(text), payload)
    assert.equal(text.includes('\n'), false)
    assert.equal(text.includes(': '), false)
  })

  it('leaves the decoded login unchanged', () => {
    const login = decodeStoredLogin(
      JSON.stringify(loginPayload(ACCOUNT, 'rt', { auth_method: '' }))
    )
    assert.ok(login)

    toSlotText(login)

    assert.equal(login.auth_method, '')
  })
})

describe('slotNeedsSync', () => {
  const backup = decodeStoredLogin(JSON.stringify(loginPayload(ACCOUNT, 'rt-1')))
  assert.ok(backup)

  it('syncs a slot that is missing or unreadable', () => {
    for (const slot of [undefined, '', 'garbage', '{"token":{}}']) {
      assert.equal(slotNeedsSync(slot, backup), true, String(slot))
    }
  })

  it('syncs a slot that holds a different login', () => {
    assert.equal(slotNeedsSync(JSON.stringify(loginPayload(ACCOUNT, 'rt-old')), backup), true)
  })

  it('keeps a slot of the same login even though the CLI refreshed its access token', () => {
    const refreshed = loginPayload(ACCOUNT, 'rt-1', {
      token: {
        access_token: 'newer',
        expiry: '2026-11-28T12:00:00Z',
        refresh_token: 'rt-1',
        token_type: 'Bearer'
      }
    })

    assert.equal(slotNeedsSync(JSON.stringify(refreshed), backup), false)
  })
})

describe('classifySignInFailure', () => {
  it('knows a login Google rejected, from either line that says so', () => {
    assert.equal(classifySignInFailure(LOGIN_REJECTED_LOG), 'rejected')
    for (const code of ['invalid_grant', 'invalid_client', 'unauthorized_client']) {
      assert.equal(
        classifySignInFailure(`keyringAuth: saved token invalid: oauth2: "${code}" "x"`),
        'rejected',
        code
      )
      assert.equal(
        classifySignInFailure(`browser.go:258] token refresh failed: oauth2: "${code}"`),
        'rejected',
        code
      )
    }
  })

  it('does not blame the login when the token endpoint was unreachable or hiccuped', () => {
    assert.equal(classifySignInFailure(REFRESH_NETWORK_FAILED_LOG), 'transient')
    assert.equal(classifySignInFailure(REFRESH_INTERNAL_FAILURE_LOG), 'transient')
  })

  it('lets a rejection win over a network error in the same run', () => {
    assert.equal(
      classifySignInFailure(`${REFRESH_NETWORK_FAILED_LOG}\n${LOGIN_REJECTED_LOG}`),
      'rejected'
    )
  })

  it('calls a run with no saved login missing', () => {
    assert.equal(classifySignInFailure(NO_LOGIN_PROMPT_LOG), 'missing')
    assert.equal(classifySignInFailure(''), 'missing')
  })

  it('does not take the cache refresh noise of a logged-out run for a failed token refresh', () => {
    const noise = [
      'W1128 16:39:31.733873      52 cache.go:169] Cache(loadCodeAssistResponse): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.',
      'W1128 16:39:31.733999      52 cache.go:169] Cache(userInfo): Singleflight refresh failed: failed to get load code assist response: error getting token source: You are not logged into Antigravity.'
    ].join('\n')

    assert.equal(classifySignInFailure(`${NO_LOGIN_PROMPT_LOG}\n${noise}`), 'missing')
  })
})

describe('describeSignInFailure', () => {
  it('names the probe account and where to fix it when one is in use', () => {
    assert.equal(
      describeSignInFailure('rejected', ACCOUNT),
      `probe account ${ACCOUNT}: Google rejected the saved login, sign in to it again in Agy 管家`
    )
    assert.equal(
      describeSignInFailure('missing', ACCOUNT),
      `probe account ${ACCOUNT}: no saved login`
    )
  })

  it('stays short for the login the CLI manages itself', () => {
    assert.equal(describeSignInFailure('rejected', undefined), 'Google rejected the saved login')
    assert.equal(describeSignInFailure('missing', undefined), 'no saved login')
  })
})

describe('describeAccountIneligible', () => {
  it('names the probe account and where to deal with it when one is in use', () => {
    assert.equal(
      describeAccountIneligible(ACCOUNT),
      `probe account ${ACCOUNT}: needs Google verification or is refused, check it in Agy 管家`
    )
  })

  it('stays short for the login the CLI manages itself', () => {
    assert.equal(
      describeAccountIneligible(undefined),
      'the signed-in account needs Google verification or is refused'
    )
  })
})
