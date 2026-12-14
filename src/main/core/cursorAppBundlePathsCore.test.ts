import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CURSOR_AGENT_RUNTIME_PATH_PATTERN,
  CURSOR_APP_BUNDLE_PATH_PATTERN,
  CURSOR_DEDICATED_PROCESS_PATH_PATTERNS,
  CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES,
  CURSOR_NODE_SELECT_APP_PATH_PREFIXES
} from './cursorAppBundlePathsCore'

const matchesDedicated = (processPath: string): boolean =>
  CURSOR_DEDICATED_PROCESS_PATH_PATTERNS.some((pattern) => new RegExp(pattern).test(processPath))

describe('cursorAppBundlePathsCore', () => {
  it('lists exactly the bundle and the agent runtime, with no node-select or direct bundles', () => {
    assert.deepEqual(CURSOR_DEDICATED_PROCESS_PATH_PATTERNS, [
      CURSOR_APP_BUNDLE_PATH_PATTERN,
      CURSOR_AGENT_RUNTIME_PATH_PATTERN
    ])
    assert.deepEqual(CURSOR_NODE_SELECT_APP_PATH_PREFIXES, [])
    assert.deepEqual(CURSOR_DIRECT_FALLBACK_APP_PATH_PREFIXES, [])
  })

  it('matches processes of every Cursor bundle name, including self-named installs', () => {
    for (const bundle of [
      'Cursor',
      'Cursor-Latest',
      'Cursor-2',
      'Cursor-3',
      'Cursor3',
      'Cursor主'
    ]) {
      assert.ok(
        matchesDedicated(`/Applications/${bundle}.app/Contents/MacOS/Cursor`),
        `${bundle} main binary`
      )
      assert.ok(
        matchesDedicated(
          `/Applications/${bundle}.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper`
        ),
        `${bundle} helper`
      )
    }
    assert.ok(matchesDedicated('/Users/me/Applications/Cursor.app/Contents/MacOS/Cursor'))
  })

  it('matches the cursor-agent runtime of the standalone CLI and of each client worker', () => {
    assert.ok(
      matchesDedicated('/Users/me/.local/share/cursor-agent/versions/2026.12.10-bbb5732/node')
    )
    assert.ok(
      matchesDedicated(
        '/Users/me/Library/Application Support/Cursor-Zhu-data/User/globalStorage/anysphere.cursor-agent-worker/agent-cli/.local/share/cursor-agent/versions/2026.12.10-bbb5732/node'
      )
    )
  })

  it('does not match other applications or look-alike paths', () => {
    for (const processPath of [
      '/Applications/Sparkle.app/Contents/MacOS/Sparkle',
      '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
      '/Applications/NotCursor.app/Contents/MacOS/NotCursor',
      '/Applications/Other.app/Contents/Resources/Cursor.app/Contents/MacOS/Cursor',
      '/Users/me/.local/share/other-tool/versions/1/node',
      '/usr/bin/curl'
    ]) {
      assert.ok(!matchesDedicated(processPath), processPath)
    }
  })
})
