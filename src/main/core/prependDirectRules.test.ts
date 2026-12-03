import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { prependDirectRules } from './prependDirectRules'

const WANTED = ['DOMAIN-SUFFIX,a.com,DIRECT', 'DOMAIN-SUFFIX,b.com,DIRECT'] as const

function profileWith(rules: string[] | undefined): MihomoConfig {
  return { rules } as unknown as MihomoConfig
}

describe('prependDirectRules', () => {
  it('puts the rules ahead of the subscription rules and keeps both orders', () => {
    const profile = profileWith(['GEOSITE,CN,DIRECT', 'MATCH,PROXY'])

    prependDirectRules(profile, WANTED)

    assert.deepEqual(profile.rules, [...WANTED, 'GEOSITE,CN,DIRECT', 'MATCH,PROXY'])
  })

  it('creates the rule list when the profile has none', () => {
    const profile = profileWith(undefined)

    prependDirectRules(profile, WANTED)

    assert.deepEqual(profile.rules, [...WANTED])
  })

  it('adds only the rules the profile is missing', () => {
    const profile = profileWith(['DOMAIN-SUFFIX,b.com,DIRECT', 'MATCH,PROXY'])

    prependDirectRules(profile, WANTED)

    assert.deepEqual(profile.rules, [
      'DOMAIN-SUFFIX,a.com,DIRECT',
      'DOMAIN-SUFFIX,b.com,DIRECT',
      'MATCH,PROXY'
    ])
  })

  it('counts a rule with extra options after the policy as already present', () => {
    const rules = ['DOMAIN-SUFFIX,a.com,DIRECT,no-resolve', 'DOMAIN-SUFFIX,b.com,DIRECT']
    const profile = profileWith([...rules])

    prependDirectRules(profile, WANTED)

    assert.deepEqual(profile.rules, rules)
  })

  it('ignores whitespace around the subscription rules', () => {
    const rules = ['  DOMAIN-SUFFIX,a.com,DIRECT  ', 'DOMAIN-SUFFIX,b.com,DIRECT\t']
    const profile = profileWith([...rules])

    prependDirectRules(profile, WANTED)

    assert.deepEqual(profile.rules, rules)
  })

  it('does not take a longer domain or another policy for the same rule', () => {
    const subscription = ['DOMAIN-SUFFIX,a.com.cn,DIRECT', 'DOMAIN-SUFFIX,b.com,PROXY']
    const profile = profileWith([...subscription])

    prependDirectRules(profile, WANTED)

    assert.deepEqual(profile.rules, [...WANTED, ...subscription])
  })

  it('does not take a policy that merely starts like the wanted one for the same rule', () => {
    const subscription = ['DOMAIN-SUFFIX,a.com,DIRECT-HK', 'DOMAIN-SUFFIX,b.com,DIRECT']
    const profile = profileWith([...subscription])

    prependDirectRules(profile, WANTED)

    assert.deepEqual(profile.rules, ['DOMAIN-SUFFIX,a.com,DIRECT', ...subscription])
  })

  it('leaves the rule list as it is when nothing is missing', () => {
    const rules = [...WANTED, 'MATCH,PROXY']
    const profile = profileWith(rules)

    prependDirectRules(profile, WANTED)

    assert.equal(profile.rules, rules)
  })

  it('gives the same result when applied twice', () => {
    const profile = profileWith(['MATCH,PROXY'])

    prependDirectRules(profile, WANTED)
    const once = [...(profile.rules ?? [])]
    prependDirectRules(profile, WANTED)

    assert.deepEqual(profile.rules, once)
  })
})
