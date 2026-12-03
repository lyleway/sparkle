import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createAccountCooldown } from './sparkleAgyProbeAccountCooldown'

const NOW = 1_000_000
const COOLDOWN_MS = 1_000

describe('createAccountCooldown', () => {
  it('passes every account in the order of the file when none is cooling', () => {
    const cooldown = createAccountCooldown(COOLDOWN_MS)

    assert.deepEqual(cooldown.order(['a', 'b', 'c'], NOW), ['a', 'b', 'c'])
  })

  it('leaves an account out while it cools, and lets it back exactly when the time is up', () => {
    const cooldown = createAccountCooldown(COOLDOWN_MS)
    cooldown.cool('a', NOW)

    assert.deepEqual(cooldown.order(['a', 'b'], NOW), ['b'])
    assert.deepEqual(cooldown.order(['a', 'b'], NOW + COOLDOWN_MS - 1), ['b'])
    assert.deepEqual(cooldown.order(['a', 'b'], NOW + COOLDOWN_MS), ['a', 'b'])
  })

  it('keeps the order of the file for the accounts that remain', () => {
    const cooldown = createAccountCooldown(COOLDOWN_MS)
    cooldown.cool('b', NOW)

    assert.deepEqual(cooldown.order(['a', 'b', 'c'], NOW), ['a', 'c'])
  })

  it('ignores the cooldown when every account is cooling, so nothing can lock probing up', () => {
    const cooldown = createAccountCooldown(COOLDOWN_MS)
    cooldown.cool('a', NOW)
    cooldown.cool('b', NOW)

    assert.deepEqual(cooldown.order(['a', 'b'], NOW), ['a', 'b'])
  })

  it('hands out its own list, never the one it was given', () => {
    const cooldown = createAccountCooldown(COOLDOWN_MS)
    const accounts = ['a', 'b']
    cooldown.cool('a', NOW)
    cooldown.cool('b', NOW)

    assert.notEqual(cooldown.order(accounts, NOW), accounts)
  })

  it('lets an account back at once when it is cleared', () => {
    const cooldown = createAccountCooldown(COOLDOWN_MS)
    cooldown.cool('a', NOW)

    cooldown.clear('a')

    assert.deepEqual(cooldown.order(['a', 'b'], NOW), ['a', 'b'])
  })

  it('counts the time again from the last time an account was cooled', () => {
    const cooldown = createAccountCooldown(COOLDOWN_MS)
    cooldown.cool('a', NOW)
    cooldown.cool('a', NOW + 600)

    assert.deepEqual(cooldown.order(['a', 'b'], NOW + COOLDOWN_MS), ['b'])
    assert.deepEqual(cooldown.order(['a', 'b'], NOW + 600 + COOLDOWN_MS), ['a', 'b'])
  })

  it('does not mix up accounts: clearing or cooling one leaves the others alone', () => {
    const cooldown = createAccountCooldown(COOLDOWN_MS)
    cooldown.cool('a', NOW)
    cooldown.cool('b', NOW)

    cooldown.clear('a')

    assert.deepEqual(cooldown.order(['a', 'b', 'c'], NOW), ['a', 'c'])
  })
})
