import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PREVIEW_MAX_CHARS, previewText } from './textPreviewCore'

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

    it('stops at the length cap instead of copying the whole text', () => {
      assert.equal(
        previewText(`${'x'.repeat(PREVIEW_MAX_CHARS * 2)} tail`),
        `${'x'.repeat(PREVIEW_MAX_CHARS)}…`
      )
    })

    it('leaves text of exactly the cap length whole', () => {
      assert.equal(previewText('y'.repeat(PREVIEW_MAX_CHARS)), 'y'.repeat(PREVIEW_MAX_CHARS))
    })

    it('carries a one-line JSON error body in full, its reason included', () => {
      const body = `{"ErrorCode":"InvalidArgument","ErrorMessage":"Subdomain 'cn-sub-abcdefghij' is invalid"}`

      assert.equal(previewText(body), body)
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
      const lead = 'x'.repeat(PREVIEW_MAX_CHARS - 2)
      const text = previewText(`${lead}TOPSECRETTOKEN`, ['TOPSECRETTOKEN'])

      assert.equal(text, `${lead}**…`)
    })

    it('as literal text, never as a pattern', () => {
      assert.equal(previewText('a.b and a-b', ['a.b']), '*** and a-b')
    })

    it('ignoring empty fragments instead of wedging a mask between every character', () => {
      assert.equal(previewText('abc', ['']), 'abc')
    })
  })
})
