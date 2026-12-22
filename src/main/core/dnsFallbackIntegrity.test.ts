import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BROWSER_DOH_BYPASS_GUARD_RULES,
  ensureBrowserDohBypassGuardRules,
  ensureDnsFallbackIntegrity,
  ensureTunStrictRoute
} from './dnsFallbackIntegrity'

describe('dnsFallbackIntegrity', () => {
  it('injects pure-overseas fallback, domestic direct-nameserver, and fallback-filter when missing', () => {
    const profile = {
      dns: {
        enable: true,
        nameserver: ['https://doh.pub/dns-query']
      }
    } as unknown as MihomoConfig
    ensureDnsFallbackIntegrity(profile)
    assert.deepEqual(profile.dns?.nameserver, [
      'tls://223.5.5.5',
      'tls://1.12.12.12',
      'https://doh.pub/dns-query'
    ])
    assert.deepEqual(profile.dns?.['direct-nameserver'], ['tls://223.5.5.5', 'tls://1.12.12.12'])
    assert.equal(profile.dns?.['direct-nameserver-follow-policy'], true)
    assert.deepEqual(profile.dns?.fallback, [
      'tls://1.1.1.1',
      'https://1.1.1.1/dns-query',
      'https://8.8.8.8/dns-query',
      'https://dns.google/dns-query'
    ])
    const filter = profile.dns?.['fallback-filter'] as NonNullable<
      MihomoDNSConfig['fallback-filter']
    >
    assert.equal(filter.geoip, false)
    assert.ok((filter.domain as string[] | undefined)?.includes('+.google.com'))
    assert.ok(!(filter.domain as string[] | undefined)?.includes('+.chatgpt.com'))
  })

  it('forces direct-nameserver-follow-policy even when the profile disables it', () => {
    const profile = {
      dns: {
        enable: true,
        'direct-nameserver': ['tls://223.5.5.5'],
        'direct-nameserver-follow-policy': false,
        'nameserver-policy': { '+.koolearn.com': ['10.200.150.212'] }
      }
    } as unknown as MihomoConfig

    ensureDnsFallbackIntegrity(profile)

    assert.equal(profile.dns?.['direct-nameserver-follow-policy'], true)
    assert.deepEqual(profile.dns?.['nameserver-policy'], {
      '+.koolearn.com': ['10.200.150.212']
    })
  })

  it('preserves overseas subscription fallback, strips domestic entries from fallback, and merges filter domains', () => {
    const profile = {
      dns: {
        enable: true,
        fallback: ['tls://223.5.5.5', 'https://1.0.0.1/dns-query'],
        'fallback-filter': {
          geoip: true,
          'geoip-code': 'CN',
          domain: ['+.example.com']
        }
      }
    } as unknown as MihomoConfig
    ensureDnsFallbackIntegrity(profile)
    assert.deepEqual(profile.dns?.fallback, ['https://1.0.0.1/dns-query'])
    const filter = profile.dns?.['fallback-filter'] as NonNullable<
      MihomoDNSConfig['fallback-filter']
    >
    assert.ok((filter.domain as string[] | undefined)?.includes('+.example.com'))
    assert.ok((filter.domain as string[] | undefined)?.includes('+.google.com'))
  })

  it('forces strict-route when tun is enabled', () => {
    const profile = {
      tun: { enable: true, stack: 'system' }
    } as unknown as MihomoConfig
    ensureTunStrictRoute(profile)
    assert.equal(profile.tun?.['strict-route'], true)
  })

  it('skips when dns is disabled', () => {
    const profile = { dns: { enable: false } } as unknown as MihomoConfig
    ensureDnsFallbackIntegrity(profile)
    assert.equal(profile.dns?.fallback, undefined)
    assert.equal(profile.dns?.['direct-nameserver'], undefined)
    assert.equal(profile.dns?.['direct-nameserver-follow-policy'], undefined)
  })

  it('strips overseas public DNS from default/primary/direct nameservers and fills domestic bootstrap', () => {
    const profile = {
      dns: {
        enable: true,
        'default-nameserver': ['https://1.1.1.1/dns-query'],
        nameserver: ['https://8.8.8.8/dns-query', 'tls://1.1.1.1:853', 'https://doh.pub/dns-query'],
        'direct-nameserver': ['1.1.1.1', 'tls://1.1.1.1#PROXY'],
        'proxy-server-nameserver': ['https://dns.google/dns-query']
      }
    } as unknown as MihomoConfig
    ensureDnsFallbackIntegrity(profile)
    assert.deepEqual(profile.dns?.['default-nameserver'], ['223.5.5.5', '119.29.29.29'])
    assert.deepEqual(profile.dns?.nameserver, [
      'tls://223.5.5.5',
      'tls://1.12.12.12',
      'https://doh.pub/dns-query'
    ])
    assert.deepEqual(profile.dns?.['direct-nameserver'], ['tls://223.5.5.5', 'tls://1.12.12.12'])
  })

  it('strips overseas public DNS from dirty mixed subscription nameservers without breaking idempotency', () => {
    const profile = {
      dns: {
        enable: true,
        nameserver: [
          'tls://1.1.1.1',
          'tls://223.5.5.5',
          '8.8.8.8',
          'https://dns.alidns.com/dns-query'
        ],
        fallback: ['tls://223.5.5.5', 'https://doh.pub/dns-query']
      }
    } as unknown as MihomoConfig
    ensureDnsFallbackIntegrity(profile)
    assert.deepEqual(profile.dns?.nameserver, [
      'tls://223.5.5.5',
      'https://dns.alidns.com/dns-query'
    ])
    assert.deepEqual(profile.dns?.fallback, [
      'tls://1.1.1.1',
      'https://1.1.1.1/dns-query',
      'https://8.8.8.8/dns-query',
      'https://dns.google/dns-query'
    ])

    const snapshot = structuredClone(profile.dns)
    ensureDnsFallbackIntegrity(profile)
    assert.deepEqual(profile.dns, snapshot)
  })

  it('preserves subscription private DoH in proxy-server-nameserver without racing public DNS', () => {
    const privateDoh = [
      'https://47.116.35.116:8446/dns-query/token-1',
      'https://52.77.223.53:8446/dns-query/token-1'
    ]
    const profile = {
      dns: {
        enable: true,
        'default-nameserver': ['223.5.5.5'],
        'proxy-server-nameserver': [...privateDoh]
      }
    } as unknown as MihomoConfig
    ensureDnsFallbackIntegrity(profile)
    assert.deepEqual(profile.dns?.['proxy-server-nameserver'], privateDoh)
  })

  it('fills domestic-only UDP/TLS proxy-server-nameserver when subscription leaves it empty', () => {
    const profile = {
      dns: {
        enable: true,
        'default-nameserver': ['223.5.5.5'],
        'proxy-server-nameserver': []
      }
    } as unknown as MihomoConfig
    ensureDnsFallbackIntegrity(profile)
    assert.deepEqual(profile.dns?.['proxy-server-nameserver'], [
      '223.5.5.5',
      '119.29.29.29',
      'tls://223.5.5.5'
    ])
  })

  it('preserves existing domestic UDP/TLS bootstrap and strips overseas DoH from nameserver', () => {
    const profile = {
      dns: {
        enable: true,
        'default-nameserver': ['223.5.5.5'],
        nameserver: ['tls://223.5.5.5', 'https://1.1.1.1/dns-query']
      }
    } as unknown as MihomoConfig
    ensureDnsFallbackIntegrity(profile)
    assert.deepEqual(profile.dns?.['default-nameserver'], ['223.5.5.5'])
    assert.deepEqual(profile.dns?.nameserver, ['tls://223.5.5.5'])
  })

  it('prepends browser DoH bypass guard rules once when dns is enabled and skips when disabled', () => {
    const disabled = {
      dns: { enable: false },
      rules: ['DOMAIN-KEYWORD,chrome,🔍 Google', 'MATCH,DIRECT']
    } as unknown as MihomoConfig
    ensureBrowserDohBypassGuardRules(disabled)
    assert.deepEqual(disabled.rules, ['DOMAIN-KEYWORD,chrome,🔍 Google', 'MATCH,DIRECT'])

    const enabled = {
      dns: { enable: true },
      rules: [
        'DOMAIN-KEYWORD,chrome,🔍 Google',
        `  ${BROWSER_DOH_BYPASS_GUARD_RULES[0]}  `,
        'MATCH,DIRECT'
      ]
    } as unknown as MihomoConfig
    ensureBrowserDohBypassGuardRules(enabled)
    assert.deepEqual(enabled.rules, [
      ...BROWSER_DOH_BYPASS_GUARD_RULES,
      'DOMAIN-KEYWORD,chrome,🔍 Google',
      'MATCH,DIRECT'
    ])

    const once = [...(enabled.rules as string[])]
    ensureBrowserDohBypassGuardRules(enabled)
    assert.deepEqual(enabled.rules, once)
  })

  it('strips IPv6, subdomain, uppercase, bracketed, and h3 overseas/domestic DNS cross-contamination', () => {
    const profile = {
      dns: {
        enable: true,
        'default-nameserver': ['2606:4700:4700::1111', '[2001:4860:4860::8888]:53', '223.5.5.5'],
        nameserver: [
          'HTTPS://mozilla.cloudflare-dns.com/dns-query',
          'tls://[2606:4700:4700::1001]:853',
          'h3://1.1.1.1/dns-query#PROXY',
          'HTTPS://doh.pub/dns-query'
        ],
        'direct-nameserver': ['2001:4860:4860::8844', '10.200.150.212'],
        fallback: ['2400:3200::1', 'tls://dns.alidns.com', 'https://dns.google/dns-query']
      }
    } as unknown as MihomoConfig

    ensureDnsFallbackIntegrity(profile)

    assert.deepEqual(profile.dns?.['default-nameserver'], ['223.5.5.5'])
    assert.deepEqual(profile.dns?.nameserver, [
      'tls://223.5.5.5',
      'tls://1.12.12.12',
      'HTTPS://doh.pub/dns-query'
    ])
    assert.deepEqual(profile.dns?.['direct-nameserver'], ['10.200.150.212'])
    assert.deepEqual(profile.dns?.fallback, ['https://dns.google/dns-query'])
  })
})
