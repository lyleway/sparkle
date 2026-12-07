import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { previewText } from './textPreviewCore'

describe('previewText', () => {
  describe('shapes the text into one short line', () => {
    it('collapses line breaks and runs of whitespace', () => {
      assert.equal(
        previewText('Service\n\n   temporarily\tunavailable'),
        'Service temporarily unavailable'
      )
    })

    it('trims both ends', () => {
      assert.equal(previewText(' \r\n  hello  \n'), 'hello')
    })

    it('turns control characters into spaces so a log line cannot be rewritten', () => {
      assert.equal(previewText('a\u001b[2Jb\u0000c\u007fd'), 'a [2Jb c d')
    })

    it('stops after 80 characters instead of copying the whole text', () => {
      assert.equal(previewText(`${'x'.repeat(200)} tail`), `${'x'.repeat(80)}…`)
    })

    it('leaves exactly 80 characters whole', () => {
      assert.equal(previewText('y'.repeat(80)), 'y'.repeat(80))
    })

    it('gives an empty text back empty', () => {
      assert.equal(previewText(' \n\t '), '')
    })
  })

  describe('hides credential values', () => {
    it('of a node definition that happens to open the text', () => {
      const text = previewText(
        '{name: a, password: hunter2, uuid: 11111111-2222-3333-4444-555555555555, broken'
      )

      assert.equal(text, '{name: a, password: ***, uuid: ***, broken')
    })

    it('including quoted values and tokens echoed by an error notice', () => {
      const text = previewText(`Rate limited token="abc def ghi" ${'y'.repeat(100)}`)

      assert.match(text, /^Rate limited token=\*\*\* y+/)
      assert.ok(!text.includes('abc def'))
    })

    it('but leaves a credential-looking word without a value alone', () => {
      assert.equal(previewText('Your password has expired'), 'Your password has expired')
    })
  })

  describe('hides the secrets the caller already knows', () => {
    it('everywhere they occur', () => {
      assert.equal(
        previewText('Cannot GET /link/TOPSECRET?x=TOPSECRET', ['TOPSECRET']),
        'Cannot GET /link/***?x=***'
      )
    })

    it('longest first, so a short fragment cannot break a long one apart', () => {
      assert.equal(previewText('/link/abcdef123456', ['abcdef', '/link/abcdef123456']), '***')
    })

    it('before cutting the length, even when a secret straddles the cut', () => {
      const text = previewText(`${'x'.repeat(78)}TOPSECRETTOKEN`, ['TOPSECRETTOKEN'])

      assert.equal(text, `${'x'.repeat(78)}**…`)
    })

    it('as literal text, never as a pattern', () => {
      assert.equal(previewText('a.b and a-b', ['a.b']), '*** and a-b')
    })

    it('ignoring empty fragments instead of wedging a mask between every character', () => {
      assert.equal(previewText('abc', ['']), 'abc')
    })
  })
})
