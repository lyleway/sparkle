import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ensureDomesticDirectRules } from './domesticDirectRules'

describe('domesticDirectRules', () => {
  it('prepends the DingTalk DIRECT rules before the subscription rules', () => {
    const profile = { rules: ['GEOSITE,CN,DIRECT', 'MATCH,PROXY'] } as unknown as MihomoConfig

    ensureDomesticDirectRules(profile)

    assert.deepEqual(profile.rules, [
      'DOMAIN-SUFFIX,dingtalk.com,DIRECT',
      'DOMAIN-SUFFIX,dingtalkapps.com,DIRECT',
      'GEOSITE,CN,DIRECT',
      'MATCH,PROXY'
    ])
  })

  it('does not duplicate a rule the subscription already has', () => {
    const profile = {
      rules: ['DOMAIN-SUFFIX,dingtalk.com,DIRECT', 'MATCH,PROXY']
    } as unknown as MihomoConfig

    ensureDomesticDirectRules(profile)

    assert.deepEqual(profile.rules, [
      'DOMAIN-SUFFIX,dingtalkapps.com,DIRECT',
      'DOMAIN-SUFFIX,dingtalk.com,DIRECT',
      'MATCH,PROXY'
    ])
  })
})
