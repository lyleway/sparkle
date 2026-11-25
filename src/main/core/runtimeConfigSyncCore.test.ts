import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  decideRuntimeConfigReload,
  fingerprintRuntimeConfig,
  type RuntimeConfigSyncFacts
} from './runtimeConfigSyncCore'

function config(overrides: Record<string, unknown> = {}): MihomoConfig {
  return {
    rules: ['GEOIP,CN,DIRECT', 'MATCH,🚀 节点选择'],
    'proxy-groups': [{ name: '🚀 节点选择', type: 'select', proxies: ['DIRECT'] }],
    'proxy-providers': { main: { type: 'file', path: './main.yaml' } },
    dns: { enable: true },
    ...overrides
  } as unknown as MihomoConfig
}

describe('fingerprintRuntimeConfig', () => {
  it('is stable for identical configs', () => {
    assert.equal(fingerprintRuntimeConfig(config()), fingerprintRuntimeConfig(config()))
  })

  it('changes when a rule is edited, reordered or retargeted', () => {
    const base = fingerprintRuntimeConfig(config())

    assert.notEqual(
      base,
      fingerprintRuntimeConfig(config({ rules: ['GEOIP,CN,DIRECT', 'MATCH,DIRECT'] }))
    )
    assert.notEqual(
      base,
      fingerprintRuntimeConfig(config({ rules: ['MATCH,🚀 节点选择', 'GEOIP,CN,DIRECT'] }))
    )
  })

  it('changes when groups, providers or rule-providers change', () => {
    const base = fingerprintRuntimeConfig(config())

    assert.notEqual(
      base,
      fingerprintRuntimeConfig(config({ 'proxy-groups': [{ name: 'x', type: 'select' }] }))
    )
    assert.notEqual(
      base,
      fingerprintRuntimeConfig(
        config({ 'proxy-providers': { main: { type: 'file' }, 'main-vps': { type: 'file' } } })
      )
    )
    assert.notEqual(
      base,
      fingerprintRuntimeConfig(config({ 'rule-providers': { cn: { type: 'http' } } }))
    )
  })

  it('changes when dns, hosts, tun, port or proxies change, while ignoring object key order', () => {
    const base = fingerprintRuntimeConfig(config())

    assert.notEqual(
      base,
      fingerprintRuntimeConfig(
        config({
          dns: {
            enable: true,
            'proxy-server-nameserver-policy': {
              'hk.8e2df2.tls.yytls.top': ['https://47.116.35.116:8446/dns-query/token']
            }
          }
        })
      )
    )
    assert.notEqual(base, fingerprintRuntimeConfig(config({ hosts: { 'a.example': '1.2.3.4' } })))
    assert.notEqual(base, fingerprintRuntimeConfig(config({ tun: { enable: true } })))
    assert.notEqual(base, fingerprintRuntimeConfig(config({ 'mixed-port': 7891 })))
    assert.notEqual(
      base,
      fingerprintRuntimeConfig(config({ proxies: [{ name: 'n1', server: 'a.example' }] }))
    )

    const reordered = fingerprintRuntimeConfig({
      dns: { enable: true },
      'proxy-providers': { main: { path: './main.yaml', type: 'file' } },
      'proxy-groups': [{ proxies: ['DIRECT'], type: 'select', name: '🚀 节点选择' }],
      rules: ['GEOIP,CN,DIRECT', 'MATCH,🚀 节点选择']
    })
    assert.equal(base, reordered)
  })
})

describe('decideRuntimeConfigReload', () => {
  const facts = (overrides: Partial<RuntimeConfigSyncFacts>): RuntimeConfigSyncFacts => ({
    diskFingerprint: 'new',
    diskRuleCount: 3788,
    appliedFingerprint: 'new',
    liveRuleCount: 3788,
    ...overrides
  })

  it('keeps the core when disk and live agree', () => {
    assert.equal(decideRuntimeConfigReload(facts({})), null)
  })

  it('reloads when the config changed inside this process', () => {
    assert.equal(decideRuntimeConfigReload(facts({ appliedFingerprint: 'old' })), 'config-changed')
  })

  it('reloads a kept stale core whose rule count disagrees with disk (131 vs 3788)', () => {
    assert.equal(
      decideRuntimeConfigReload(facts({ appliedFingerprint: undefined, liveRuleCount: 131 })),
      'live-rule-count-mismatch'
    )
  })

  it('reloads when the core was restarted behind our back and no longer matches disk', () => {
    assert.equal(decideRuntimeConfigReload(facts({ liveRuleCount: 0 })), 'live-rule-count-mismatch')
  })

  it('does not guess when the core is unreachable and nothing was applied yet', () => {
    assert.equal(
      decideRuntimeConfigReload(facts({ appliedFingerprint: undefined, liveRuleCount: undefined })),
      null
    )
  })

  it('reloads an unverified count-matching core once when no applied fingerprint baseline exists', () => {
    assert.equal(
      decideRuntimeConfigReload(facts({ appliedFingerprint: undefined })),
      'unverified-live-config'
    )
  })
})
