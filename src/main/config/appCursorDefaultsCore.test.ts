import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { migrateLegacyCursorDefaults } from './appCursorDefaultsCore'

function baseConfig(): AppConfig {
  return {
    sysProxy: { enable: false, mode: 'manual' },
    autoCloseConnection: false,
    cursorBidiOptimize: true,
    cursorProxyAppPathPrefixes: []
  } as unknown as AppConfig
}

describe('migrateLegacyCursorDefaults', () => {
  it('migrates legacy Cursor-3.1.15 dedicated prefix to empty (node-select default)', () => {
    const input = {
      ...baseConfig(),
      cursorProxyAppPathPrefixes: ['/Applications/Cursor-3.1.15.app']
    } as AppConfig

    const { config, migrated } = migrateLegacyCursorDefaults(input)

    assert.deepEqual(config.cursorProxyAppPathPrefixes, [])
    assert.equal(migrated, true)
  })

  it('defaults missing cursorProxyAppPathPrefixes to empty', () => {
    const input = {
      sysProxy: { enable: false, mode: 'manual' },
      cursorBidiOptimize: true
    } as AppConfig

    const { config, migrated } = migrateLegacyCursorDefaults(input)

    assert.deepEqual(config.cursorProxyAppPathPrefixes, [])
    assert.equal(migrated, true)
  })

  it('migrates dual-prefix legacy config to empty', () => {
    const input = {
      ...baseConfig(),
      cursorProxyAppPathPrefixes: ['/Applications/Cursor-3.1.15.app', '/Applications/Cursor-2.app']
    } as AppConfig

    const { config, migrated } = migrateLegacyCursorDefaults(input)

    assert.deepEqual(config.cursorProxyAppPathPrefixes, [])
    assert.equal(migrated, true)
  })

  it('migrates Cursor-2-only dedicated prefix to empty', () => {
    const input = {
      ...baseConfig(),
      cursorProxyAppPathPrefixes: ['/Applications/Cursor-2.app']
    } as AppConfig

    const { config, migrated } = migrateLegacyCursorDefaults(input)

    assert.deepEqual(config.cursorProxyAppPathPrefixes, [])
    assert.equal(migrated, true)
  })

  it('preserves empty dedicated prefix', () => {
    const input = {
      ...baseConfig(),
      cursorProxyAppPathPrefixes: []
    } as AppConfig

    const { config, migrated } = migrateLegacyCursorDefaults(input)

    assert.deepEqual(config.cursorProxyAppPathPrefixes, [])
    assert.equal(migrated, false)
  })

  it('seeds a missing cursorBidiOptimize with true and reports the migration', () => {
    const input = {
      sysProxy: { enable: false, mode: 'manual' },
      cursorProxyAppPathPrefixes: []
    } as unknown as AppConfig

    const { config, migrated } = migrateLegacyCursorDefaults(input)

    assert.equal(config.cursorBidiOptimize, true)
    assert.equal(migrated, true)
  })

  it('keeps a user-disabled cursorBidiOptimize and never edits the input', () => {
    const input = { ...baseConfig(), cursorBidiOptimize: false } as AppConfig

    const { config, migrated } = migrateLegacyCursorDefaults(input)

    assert.equal(config.cursorBidiOptimize, false)
    assert.equal(migrated, false)
    assert.notEqual(config, input)
  })

  it('leaves the input untouched when it migrates', () => {
    const input = {
      ...baseConfig(),
      cursorProxyAppPathPrefixes: ['/Applications/Cursor.app']
    } as AppConfig

    migrateLegacyCursorDefaults(input)

    assert.deepEqual(input.cursorProxyAppPathPrefixes, ['/Applications/Cursor.app'])
  })

  it('leaves a user-enabled autoCloseConnection untouched', () => {
    const input = {
      ...baseConfig(),
      autoCloseConnection: true
    } as AppConfig

    const { config, migrated } = migrateLegacyCursorDefaults(input)

    assert.equal(config.autoCloseConnection, true)
    assert.equal(migrated, false)
  })
})
