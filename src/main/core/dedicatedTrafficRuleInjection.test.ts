import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  GEMINI_DEDICATED_GROUP_NAME,
  GROK_DEDICATED_GROUP_NAME,
  STRIPE_DEDICATED_GROUP_NAME
} from './cursorProxyGroup'
import { HONG_KONG_FILTER_GROUP_NAME } from './customProxyGroups'
import {
  GEMINI_TRAFFIC_RULE_BASES,
  injectDedicatedTrafficRules,
  injectRegionTrafficRules
} from './dedicatedTrafficRuleInjection'
import { buildRegionalAutoSelectGroupName } from './regionalAutoSelectGroupsCore'

describe('dedicatedTrafficRuleInjection', () => {
  it('prepends Grok rule to Grok group, X/Twitter rules to HK group and Stripe rule to the Stripe group', () => {
    const profile = {
      'proxy-groups': [
        { name: HONG_KONG_FILTER_GROUP_NAME, type: 'url-test' },
        { name: GROK_DEDICATED_GROUP_NAME, type: 'url-test' },
        { name: STRIPE_DEDICATED_GROUP_NAME, type: 'select' }
      ],
      rules: [
        'DOMAIN-SUFFIX,x.com,🚀 节点选择',
        'DOMAIN-SUFFIX,grok.com,🤖 OpenAI',
        'DOMAIN-SUFFIX,stripe.com,🚀 节点选择',
        'DOMAIN-SUFFIX,example.com,DIRECT'
      ]
    } as unknown as MihomoConfig

    injectDedicatedTrafficRules(profile)

    const rules = (profile.rules as string[]) ?? []
    assert.equal(rules[0], `DOMAIN-SUFFIX,grok.com,${GROK_DEDICATED_GROUP_NAME}`)
    assert.ok(rules.includes(`DOMAIN-SUFFIX,x.com,${HONG_KONG_FILTER_GROUP_NAME}`))
    assert.ok(rules.includes(`DOMAIN-KEYWORD,twitter,${HONG_KONG_FILTER_GROUP_NAME}`))
    assert.ok(
      !rules.some((rule) => rule.includes('stripe') && rule.endsWith(HONG_KONG_FILTER_GROUP_NAME))
    )
    assert.ok(rules.includes(`DOMAIN-SUFFIX,stripe.com,${STRIPE_DEDICATED_GROUP_NAME}`))
    assert.equal(rules.at(-1), 'DOMAIN-SUFFIX,example.com,DIRECT')
    assert.ok(
      rules.indexOf(`DOMAIN-SUFFIX,x.com,${HONG_KONG_FILTER_GROUP_NAME}`) <
        rules.indexOf('DOMAIN-SUFFIX,x.com,🚀 节点选择')
    )
    assert.ok(
      rules.indexOf(`DOMAIN-SUFFIX,stripe.com,${STRIPE_DEDICATED_GROUP_NAME}`) <
        rules.indexOf('DOMAIN-SUFFIX,stripe.com,🚀 节点选择')
    )
  })

  it('leaves Stripe on the subscription rules while the Stripe group is absent', () => {
    const profile = {
      'proxy-groups': [{ name: HONG_KONG_FILTER_GROUP_NAME, type: 'url-test' }],
      rules: ['DOMAIN-SUFFIX,stripe.com,🚀 节点选择']
    } as unknown as MihomoConfig

    injectDedicatedTrafficRules(profile)

    assert.deepEqual(profile.rules, [
      `DOMAIN-SUFFIX,x.com,${HONG_KONG_FILTER_GROUP_NAME}`,
      `DOMAIN-KEYWORD,twitter,${HONG_KONG_FILTER_GROUP_NAME}`,
      `DOMAIN-SUFFIX,twitter.com,${HONG_KONG_FILTER_GROUP_NAME}`,
      `DOMAIN-SUFFIX,t.co,${HONG_KONG_FILTER_GROUP_NAME}`,
      `DOMAIN-SUFFIX,twimg.co,${HONG_KONG_FILTER_GROUP_NAME}`,
      `DOMAIN-SUFFIX,twimg.com,${HONG_KONG_FILTER_GROUP_NAME}`,
      `DOMAIN-SUFFIX,twimg.org,${HONG_KONG_FILTER_GROUP_NAME}`,
      'DOMAIN-SUFFIX,stripe.com,🚀 节点选择'
    ])
  })

  it('prepends Gemini domains to the gemini group ahead of subscription rules', () => {
    const profile = {
      'proxy-groups': [{ name: GEMINI_DEDICATED_GROUP_NAME, type: 'fallback' }],
      rules: [
        'DOMAIN-SUFFIX,gemini.google.com,🤖 OpenAI',
        'DOMAIN-SUFFIX,aistudio.google.com,🌍 国外媒体',
        'DOMAIN-SUFFIX,example.com,DIRECT'
      ]
    } as unknown as MihomoConfig

    injectDedicatedTrafficRules(profile)

    const rules = (profile.rules as string[]) ?? []
    assert.equal(rules[0], `DOMAIN-SUFFIX,gemini.google.com,${GEMINI_DEDICATED_GROUP_NAME}`)
    assert.ok(rules.includes(`DOMAIN-SUFFIX,aistudio.google.com,${GEMINI_DEDICATED_GROUP_NAME}`))
    assert.ok(rules.includes(`DOMAIN-KEYWORD,geminiweb-pa,${GEMINI_DEDICATED_GROUP_NAME}`))
    assert.ok(rules.includes(`DOMAIN-KEYWORD,appsgenaiserver-pa,${GEMINI_DEDICATED_GROUP_NAME}`))
    assert.ok(rules.includes(`DOMAIN-SUFFIX,gemini.gstatic.com,${GEMINI_DEDICATED_GROUP_NAME}`))
    for (const base of GEMINI_TRAFFIC_RULE_BASES) {
      assert.ok(
        rules.includes(`${base},${GEMINI_DEDICATED_GROUP_NAME}`),
        `expected rule ${base},${GEMINI_DEDICATED_GROUP_NAME} to be injected`
      )
    }
    assert.ok(
      !rules.some((rule) => rule.startsWith('DOMAIN-SUFFIX,generativelanguage.googleapis.com')),
      'Gemini API stays with the agy group, never shadowed by a dead rule here'
    )
    assert.ok(
      rules.indexOf(`DOMAIN-SUFFIX,gemini.google.com,${GEMINI_DEDICATED_GROUP_NAME}`) <
        rules.indexOf('DOMAIN-SUFFIX,gemini.google.com,🤖 OpenAI')
    )
    assert.equal(rules.at(-1), 'DOMAIN-SUFFIX,example.com,DIRECT')
  })

  it('leaves Gemini domains untouched while the gemini group is absent', () => {
    const profile = {
      'proxy-groups': [{ name: GROK_DEDICATED_GROUP_NAME, type: 'select' }],
      rules: ['DOMAIN-SUFFIX,gemini.google.com,🤖 OpenAI']
    } as unknown as MihomoConfig

    injectDedicatedTrafficRules(profile)

    assert.deepEqual(profile.rules, [
      `DOMAIN-SUFFIX,grok.com,${GROK_DEDICATED_GROUP_NAME}`,
      'DOMAIN-SUFFIX,gemini.google.com,🤖 OpenAI'
    ])
  })

  it('never routes grok.com to the HK group', () => {
    const profile = {
      'proxy-groups': [
        { name: HONG_KONG_FILTER_GROUP_NAME, type: 'url-test' },
        { name: GROK_DEDICATED_GROUP_NAME, type: 'url-test' }
      ],
      rules: ['DOMAIN-SUFFIX,grok.com,🤖 OpenAI']
    } as unknown as MihomoConfig

    injectDedicatedTrafficRules(profile)

    const rules = (profile.rules as string[]) ?? []
    assert.ok(rules.includes(`DOMAIN-SUFFIX,grok.com,${GROK_DEDICATED_GROUP_NAME}`))
    assert.ok(!rules.includes(`DOMAIN-SUFFIX,grok.com,${HONG_KONG_FILTER_GROUP_NAME}`))
  })

  it('keeps HK rules pointing at HK while Grok group is absent', () => {
    const profile = {
      'proxy-groups': [{ name: HONG_KONG_FILTER_GROUP_NAME, type: 'url-test' }],
      rules: ['DOMAIN-SUFFIX,grok.com,🤖 OpenAI', 'DOMAIN-SUFFIX,example.com,DIRECT']
    } as unknown as MihomoConfig

    injectDedicatedTrafficRules(profile)

    const rules = (profile.rules as string[]) ?? []
    assert.ok(!rules.some((rule) => rule.endsWith(`,${GROK_DEDICATED_GROUP_NAME}`)))
    assert.ok(rules.includes('DOMAIN-SUFFIX,grok.com,🤖 OpenAI'))
    assert.ok(rules.includes(`DOMAIN-SUFFIX,x.com,${HONG_KONG_FILTER_GROUP_NAME}`))
  })

  it('skips injection when no dedicated group exists', () => {
    const profile = {
      'proxy-groups': [{ name: '🚀 节点选择', type: 'select' }],
      rules: ['DOMAIN-SUFFIX,x.com,🚀 节点选择']
    } as unknown as MihomoConfig

    injectDedicatedTrafficRules(profile)

    assert.deepEqual(profile.rules, ['DOMAIN-SUFFIX,x.com,🚀 节点选择'])
  })

  it('is idempotent when rules already present', () => {
    const profile = {
      'proxy-groups': [
        { name: HONG_KONG_FILTER_GROUP_NAME, type: 'url-test' },
        { name: GROK_DEDICATED_GROUP_NAME, type: 'url-test' }
      ],
      rules: [
        `DOMAIN-SUFFIX,grok.com,${GROK_DEDICATED_GROUP_NAME}`,
        `DOMAIN-SUFFIX,x.com,${HONG_KONG_FILTER_GROUP_NAME}`,
        'DOMAIN-SUFFIX,example.com,DIRECT'
      ]
    } as unknown as MihomoConfig

    injectDedicatedTrafficRules(profile)

    const rules = (profile.rules as string[]) ?? []
    assert.equal(
      rules.filter((rule) => rule === `DOMAIN-SUFFIX,grok.com,${GROK_DEDICATED_GROUP_NAME}`).length,
      1
    )
    assert.equal(
      rules.filter((rule) => rule === `DOMAIN-SUFFIX,x.com,${HONG_KONG_FILTER_GROUP_NAME}`).length,
      1
    )
  })
})

describe('injectRegionTrafficRules', () => {
  const US_GROUP = buildRegionalAutoSelectGroupName('美国')

  it('prepends muse.ai to the US region group ahead of the subscription’s own rule', () => {
    const profile = {
      'proxy-groups': [
        { name: US_GROUP, type: 'url-test' },
        { name: '🚀 节点选择', type: 'select' }
      ],
      rules: ['DOMAIN-SUFFIX,muse.ai,🚀 节点选择', 'DOMAIN-SUFFIX,example.com,DIRECT']
    } as unknown as MihomoConfig

    injectRegionTrafficRules(profile)

    assert.deepEqual(profile.rules, [
      `DOMAIN-SUFFIX,muse.ai,${US_GROUP}`,
      'DOMAIN-SUFFIX,muse.ai,🚀 节点选择',
      'DOMAIN-SUFFIX,example.com,DIRECT'
    ])
  })

  it('leaves the rules alone while the US region group does not exist', () => {
    const profile = {
      'proxy-groups': [
        { name: buildRegionalAutoSelectGroupName('日本'), type: 'url-test' },
        { name: '🚀 节点选择', type: 'select' }
      ],
      rules: ['DOMAIN-SUFFIX,example.com,DIRECT']
    } as unknown as MihomoConfig

    injectRegionTrafficRules(profile)

    assert.deepEqual(profile.rules, ['DOMAIN-SUFFIX,example.com,DIRECT'])
  })

  it('is idempotent when the rule is already present', () => {
    const profile = {
      'proxy-groups': [{ name: US_GROUP, type: 'url-test' }],
      rules: ['DOMAIN-SUFFIX,example.com,DIRECT']
    } as unknown as MihomoConfig

    injectRegionTrafficRules(profile)
    injectRegionTrafficRules(profile)

    assert.deepEqual(profile.rules, [
      `DOMAIN-SUFFIX,muse.ai,${US_GROUP}`,
      'DOMAIN-SUFFIX,example.com,DIRECT'
    ])
  })
})
