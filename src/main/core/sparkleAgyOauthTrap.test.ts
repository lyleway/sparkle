import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { installOauthTrap, OAUTH_MARKER_ENV } from './sparkleAgyOauthTrap'

const root = mkdtempSync(path.join(tmpdir(), 'sparkle-oauth-trap-'))
const trapDir = path.join(root, 'trap')
const script = path.join(trapDir, 'open')
const marker = path.join(root, 'run.oauth')
const AUTH_URL = 'https://accounts.google.com/o/oauth2/auth?client_id=x&state=y'

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const setPlatform = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value: platform })
}

/** 像 CLI 那样调用 `open <url>`：只带标记路径这一个环境变量。 */
const runOpen = (url: string, env: Record<string, string> = {}): void => {
  execFileSync(script, [url], { env })
}

beforeEach(() => {
  rmSync(trapDir, { recursive: true, force: true })
  rmSync(marker, { force: true })
  setPlatform('darwin')
})
afterEach(() => {
  if (originalPlatform) {
    Object.defineProperty(process, 'platform', originalPlatform)
  }
})
after(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('installOauthTrap', () => {
  it('does nothing outside macOS', async () => {
    setPlatform('linux')

    assert.equal(await installOauthTrap(trapDir), undefined)
    assert.equal(existsSync(trapDir), false)
  })

  it('puts an executable open script into the directory and hands the directory back', async () => {
    assert.equal(await installOauthTrap(trapDir), trapDir)

    assert.equal(statSync(script).mode & 0o777, 0o755)
  })

  it('leaves a script that is already right alone, and repairs one that is not', async () => {
    await installOauthTrap(trapDir)
    const before = statSync(script).ino
    const content = readFileSync(script, 'utf8')

    await installOauthTrap(trapDir)
    assert.equal(statSync(script).ino, before)

    writeFileSync(script, '#!/bin/sh\nopen-the-browser\n')
    await installOauthTrap(trapDir)
    assert.equal(readFileSync(script, 'utf8'), content)
    assert.equal(statSync(script).mode & 0o777, 0o755)
  })

  it('gives up quietly when the directory cannot be created', async () => {
    await installOauthTrap(trapDir)

    assert.equal(await installOauthTrap(path.join(script, 'inside-a-file')), undefined)
  })
})

describe('the installed open script', { skip: process.platform === 'win32' }, () => {
  beforeEach(async () => {
    await installOauthTrap(trapDir)
  })

  it('marks the Google authorization page instead of opening it', () => {
    runOpen(AUTH_URL, { [OAUTH_MARKER_ENV]: marker })

    assert.equal(existsSync(marker), true)
  })

  it('ignores every other address', () => {
    runOpen('https://example.com/docs', { [OAUTH_MARKER_ENV]: marker })

    assert.equal(existsSync(marker), false)
  })

  it('succeeds even when it was given no marker path', () => {
    runOpen(AUTH_URL)

    assert.equal(existsSync(marker), false)
  })
})
