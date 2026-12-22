import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CORPORATE_DIRECT_RULES, CORPORATE_NAMESERVER_SUFFIXES } from './corporateDirectRules'
import { ensureRuntimeDnsRoutingInvariants } from './dnsRoutingInvariants'

describe('dnsRoutingInvariants', () => {
  it('repairs follow-policy, corporate rules and office DNS policy, then stays idempotent', () => {
    const profile = {
      'interface-name': 'en0',
      rules: ['DOMAIN-SUFFIX,example.com,PROXY', 'MATCH,PROXY'],
      dns: {
        enable: true,
        'direct-nameserver': ['tls://223.5.5.5', 'tls://1.12.12.12'],
        'direct-nameserver-follow-policy': false,
        'nameserver-policy': { '+.cursor.sh': ['tls://223.5.5.5'] }
      }
    } as unknown as MihomoConfig

    const report = ensureRuntimeDnsRoutingInvariants(profile)

    assert.deepEqual(report.violations, [])
    assert.ok(report.repaired.includes('direct-nameserver-follow-policy'))
    assert.ok(report.repaired.includes(`corporate-direct-rules:${CORPORATE_DIRECT_RULES.length}`))
    const dns = profile.dns as MihomoDNSConfig
    assert.equal(dns['direct-nameserver-follow-policy'], true)
    const policy = dns['nameserver-policy'] as Record<string, string[]>
    for (const suffix of CORPORATE_NAMESERVER_SUFFIXES) {
      assert.deepEqual(policy[suffix], ['dhcp://en0', '10.200.150.212', '10.200.150.211'])
    }
    assert.deepEqual(policy['+.cursor.sh'], ['tls://223.5.5.5'])
    const rules = profile.rules as string[]
    for (const rule of CORPORATE_DIRECT_RULES) {
      assert.ok(rules.includes(rule), rule)
    }
    assert.equal(rules.at(-1), 'MATCH,PROXY')

    const snapshot = structuredClone(profile)
    const second = ensureRuntimeDnsRoutingInvariants(profile)
    assert.deepEqual(second, { repaired: [], violations: [] })
    assert.deepEqual(profile, snapshot)
  })

  it('keeps existing corporate policy and derives dhcp resolver from a physical default interface only', () => {
    const profile = {
      'interface-name': 'utun4',
      rules: ['MATCH,PROXY'],
      dns: {
        enable: true,
        'direct-nameserver': ['tls://223.5.5.5'],
        'nameserver-policy': { '+.koolearn.com': ['10.200.150.212'] }
      }
    } as unknown as MihomoConfig

    const report = ensureRuntimeDnsRoutingInvariants(profile)
    const dns = profile.dns as MihomoDNSConfig
    const policy = dns['nameserver-policy'] as Record<string, string[]>

    assert.deepEqual(policy['+.koolearn.com'], ['10.200.150.212'])
    assert.deepEqual(policy['+.neibu.koolearn.com'], ['10.200.150.212', '10.200.150.211'])
    assert.equal(dns['direct-nameserver-follow-policy'], true)
    assert.deepEqual(report.violations, [])
  })

  it('leaves DNS-disabled profiles without DNS fields and reports missing direct-nameserver otherwise', () => {
    const disabled = {
      rules: [...CORPORATE_DIRECT_RULES],
      dns: { enable: false }
    } as unknown as MihomoConfig
    assert.deepEqual(ensureRuntimeDnsRoutingInvariants(disabled), {
      repaired: [],
      violations: []
    })
    assert.equal((disabled.dns as MihomoDNSConfig)['direct-nameserver-follow-policy'], undefined)

    const broken = {
      rules: [...CORPORATE_DIRECT_RULES],
      dns: {
        enable: true,
        'nameserver-policy': Object.fromEntries(
          CORPORATE_NAMESERVER_SUFFIXES.map((suffix) => [suffix, ['10.200.150.212']])
        )
      }
    } as unknown as MihomoConfig
    const report = ensureRuntimeDnsRoutingInvariants(broken)
    assert.deepEqual(report.violations, ['direct-nameserver'])
  })
})
