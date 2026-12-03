import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { shellQuote } from './shellQuote'

const hostileValues = [
  '',
  'plain',
  'with space',
  "it's",
  `'`,
  `''`,
  '"double" and \'single\'',
  '$(echo injected)',
  '`echo injected`',
  `\${HOME}`,
  'back\\slash',
  'semi;colon && pipe | amp &',
  '*',
  '--flag',
  'line\nbreak',
  '用户 名/内核'
]

describe('shellQuote', () => {
  it('wraps the value in single quotes and escapes embedded single quotes', () => {
    assert.equal(shellQuote('plain'), `'plain'`)
    assert.equal(shellQuote(`it's`), `'it'\\''s'`)
    assert.equal(shellQuote(''), `''`)
  })

  it('hands every hostile value to a real sh as exactly one literal argument', () => {
    for (const value of hostileValues) {
      const printed = execFileSync('sh', ['-c', `printf %s ${shellQuote(value)}`], {
        encoding: 'utf8'
      })
      assert.equal(printed, value, JSON.stringify(value))
    }
  })

  it('keeps several quoted values as separate arguments', () => {
    const count = execFileSync(
      'sh',
      ['-c', `printf '%s\\n' ${hostileValues.map(shellQuote).join(' ')} | wc -l`],
      { encoding: 'utf8' }
    )
    const newlinesInValues = hostileValues.join('').split('\n').length - 1
    assert.equal(Number(count.trim()), hostileValues.length + newlinesInValues)
  })
})
