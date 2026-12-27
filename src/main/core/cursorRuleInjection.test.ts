import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CURSOR_DEDICATED_GROUP_NAME,
  GENERAL_PROXY_GROUP_NAME,
  resolveCursorStableSelectorGroup,
  resolveGeneralProxySelectGroup
} from './cursorProxyGroup'
import {
  CURSOR_AGENT_RUNTIME_PATH_PATTERN,
  CURSOR_APP_BUNDLE_PATH_PATTERN
} from './cursorAppBundlePathsCore'
import {
  CURSOR_LAN_DIRECT_RULES,
  injectCursorDomainRules,
  isCursorTrafficHost,
  stripUnscopedCursorDedicatedRules
} from './cursorRuleInjection'

const BUNDLE_MATCHER = `PROCESS-PATH-REGEX,${CURSOR_APP_BUNDLE_PATH_PATTERN}`
const AGENT_MATCHER = `PROCESS-PATH-REGEX,${CURSOR_AGENT_RUNTIME_PATH_PATTERN}`
const EXPLICIT_CURSOR_2_PREFIX = '/Applications/Cursor-2.app'
const EXPLICIT_CURSOR_2_MATCHER = 'PROCESS-PATH-REGEX,^/Applications/Cursor-2\\.app/'

function ruleLines(profile: MihomoConfig): string[] {
  return ((profile.rules as string[] | undefined) ?? []).map((rule) => rule.trim())
}

function profileWithCursorGroups(dedicatedProxies: string[] = ['KR-VPS-TUIC']): MihomoConfig {
  return {
    'proxy-groups': [
      { name: CURSOR_DEDICATED_GROUP_NAME, type: 'select', proxies: dedicatedProxies },
      { name: GENERAL_PROXY_GROUP_NAME, type: 'select', proxies: ['SG-01'] }
    ],
    rules: ['GEOIP,us,🚀 节点选择', 'MATCH,DIRECT']
  } as unknown as MihomoConfig
}

describe('resolveCursorStableSelectorGroup', () => {
  it('accepts yaml select, controller Selector, and merged fallback types', () => {
    const selectGroup = resolveCursorStableSelectorGroup([
      { name: CURSOR_DEDICATED_GROUP_NAME, type: 'select', proxies: [] }
    ] as unknown as ControllerMixedGroup[])
    const selectorGroup = resolveCursorStableSelectorGroup([
      { name: CURSOR_DEDICATED_GROUP_NAME, type: 'Selector', proxies: [] }
    ] as unknown as ControllerMixedGroup[])
    const fallbackGroup = resolveCursorStableSelectorGroup([
      { name: CURSOR_DEDICATED_GROUP_NAME, type: 'fallback', proxies: [] }
    ] as unknown as ControllerMixedGroup[])
    assert.equal(selectGroup?.name, CURSOR_DEDICATED_GROUP_NAME)
    assert.equal(selectorGroup?.name, CURSOR_DEDICATED_GROUP_NAME)
    assert.equal(fallbackGroup?.name, CURSOR_DEDICATED_GROUP_NAME)
  })
})

describe('resolveGeneralProxySelectGroup', () => {
  it('finds 🚀 节点选择 select group', () => {
    const group = resolveGeneralProxySelectGroup([
      { name: GENERAL_PROXY_GROUP_NAME, type: 'select', proxies: ['SG-01'] }
    ] as unknown as ControllerMixedGroup[])
    assert.equal(group?.name, GENERAL_PROXY_GROUP_NAME)
  })

  it('falls back to 自动选择 alias when 🚀 节点选择 is missing', () => {
    const group = resolveGeneralProxySelectGroup([
      { name: '自动选择', type: 'select', proxies: ['SG-01'] }
    ] as unknown as ControllerMixedGroup[])
    assert.equal(group?.name, '自动选择')
  })
})

describe('injectCursorDomainRules', () => {
  it('defaults any Cursor bundle and the cursor-agent runtime to 🎯 Cursor 专用 behind private LAN DIRECT guards', () => {
    const profile = profileWithCursorGroups()
    injectCursorDomainRules(profile)

    const rules = ruleLines(profile)

    assert.ok(rules.includes(`${BUNDLE_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(rules.includes(`${AGENT_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(!rules.some((rule) => rule.startsWith('AND,')))
    assert.ok(!rules.includes(`${BUNDLE_MATCHER},${GENERAL_PROXY_GROUP_NAME}`))
    assert.ok(!rules.some((rule) => rule.startsWith('PROCESS-NAME,')))
    assert.ok(!rules.includes(`DOMAIN,cursor-cdn.com,${GENERAL_PROXY_GROUP_NAME}`))

    const dedicatedPathIndex = rules.indexOf(`${BUNDLE_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`)
    const geoipIndex = rules.indexOf('GEOIP,us,🚀 节点选择')
    assert.ok(dedicatedPathIndex >= 0)
    assert.ok(geoipIndex > dedicatedPathIndex)
    for (const lanRule of CURSOR_LAN_DIRECT_RULES) {
      const lanIndex = rules.indexOf(lanRule)
      assert.ok(lanIndex >= 0, `missing ${lanRule}`)
      assert.ok(lanIndex < dedicatedPathIndex, `${lanRule} must precede process-path catch-all`)
    }
  })

  it('falls back to default process patterns when explicit dedicated prefixes are empty', () => {
    const profile = profileWithCursorGroups()
    injectCursorDomainRules(profile, [])

    const rules = ruleLines(profile)
    assert.ok(rules.includes(`${BUNDLE_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(rules.includes(`${AGENT_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(!rules.some((rule) => rule.startsWith('PROCESS-NAME,')))
  })

  it('injects the default process rules when only 🎯 Cursor 专用 exists', () => {
    const profile = {
      'proxy-groups': [{ name: CURSOR_DEDICATED_GROUP_NAME, type: 'select', proxies: ['SG-01'] }],
      rules: ['GEOIP,us,DIRECT']
    } as unknown as MihomoConfig

    injectCursorDomainRules(profile)

    const rules = ruleLines(profile)
    assert.ok(rules.includes(`${BUNDLE_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(rules.includes(`${AGENT_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(rules.includes('GEOIP,us,DIRECT'))
  })

  it('skips injection when no dedicated or node-select group exists', () => {
    const profile = {
      'proxy-groups': [{ name: '自定义组', type: 'select', proxies: ['SG-01'] }],
      rules: ['GEOIP,us,DIRECT']
    } as unknown as MihomoConfig

    injectCursorDomainRules(profile)

    assert.deepEqual(ruleLines(profile), ['GEOIP,us,DIRECT'])
  })

  it('does not duplicate rules on repeated injection', () => {
    const profile = profileWithCursorGroups()
    injectCursorDomainRules(profile, [])
    const afterFirst = ruleLines(profile)
    injectCursorDomainRules(profile, [])
    assert.deepEqual(ruleLines(profile), afterFirst)
  })

  it('removes subscription PROCESS-NAME Cursor rules when path prefixes are configured', () => {
    const profile = {
      'proxy-groups': [
        { name: CURSOR_DEDICATED_GROUP_NAME, type: 'select', proxies: ['KR-VPS-Reality'] },
        { name: GENERAL_PROXY_GROUP_NAME, type: 'select', proxies: ['SG-01'] }
      ],
      rules: [
        `DOMAIN,us-only.gcpp.cursor.sh,${CURSOR_DEDICATED_GROUP_NAME}`,
        `DOMAIN,api2.cursor.sh,${CURSOR_DEDICATED_GROUP_NAME}`,
        `DOMAIN-SUFFIX,cursor.sh,${CURSOR_DEDICATED_GROUP_NAME}`,
        `PROCESS-NAME,Cursor,${CURSOR_DEDICATED_GROUP_NAME}`,
        `PROCESS-NAME,Cursor Helper,${CURSOR_DEDICATED_GROUP_NAME}`,
        `AND,((DOMAIN,api2.cursor.sh),(PROCESS-PATH-REGEX,^/Applications/Cursor-3\\.app/)),${CURSOR_DEDICATED_GROUP_NAME}`,
        'GEOIP,us,🚀 节点选择'
      ]
    } as unknown as MihomoConfig

    injectCursorDomainRules(profile, [EXPLICIT_CURSOR_2_PREFIX])

    const rules = ruleLines(profile)
    assert.ok(rules.includes(`${EXPLICIT_CURSOR_2_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(!rules.includes(`${BUNDLE_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`))
    assert.ok(!rules.some((rule) => rule.startsWith('PROCESS-NAME,Cursor')))
    assert.ok(
      !rules.some((rule) => rule === `DOMAIN,api2.cursor.sh,${CURSOR_DEDICATED_GROUP_NAME}`)
    )
    assert.ok(rules.includes('GEOIP,us,🚀 节点选择'))
  })

  it('routes process-path-scoped rules ahead of broad media rules', () => {
    const profile = profileWithCursorGroups(['KR-VPS-HY2'])
    profile.rules = ['DOMAIN-SUFFIX,cursor.sh,🌍 国外媒体', 'GEOIP,us,DIRECT']

    injectCursorDomainRules(profile, [])

    const rules = ruleLines(profile)
    const mediaRuleIndex = rules.indexOf('DOMAIN-SUFFIX,cursor.sh,🌍 国外媒体')
    const dedicatedBundleIndex = rules.indexOf(`${BUNDLE_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`)
    const dedicatedAgentIndex = rules.indexOf(`${AGENT_MATCHER},${CURSOR_DEDICATED_GROUP_NAME}`)
    assert.ok(dedicatedBundleIndex >= 0)
    assert.ok(dedicatedAgentIndex >= 0)
    assert.ok(mediaRuleIndex > dedicatedBundleIndex)
    assert.ok(mediaRuleIndex > dedicatedAgentIndex)
  })

  it('stripUnscopedCursorDedicatedRules keeps unrelated PROCESS-NAME rules', () => {
    const profile = {
      rules: [
        'PROCESS-NAME,Arc,🚀 节点选择',
        `PROCESS-NAME,Cursor,${CURSOR_DEDICATED_GROUP_NAME}`,
        'GEOIP,us,DIRECT'
      ]
    } as unknown as MihomoConfig

    stripUnscopedCursorDedicatedRules(profile)

    assert.deepEqual(ruleLines(profile), ['PROCESS-NAME,Arc,🚀 节点选择', 'GEOIP,us,DIRECT'])
  })

  it('stripUnscopedCursorDedicatedRules keeps path-scoped AND rules', () => {
    const profile = {
      rules: [
        `AND,((DOMAIN,api2.cursor.sh),(PROCESS-PATH-REGEX,^/Applications/Cursor-2\\.app/)),${CURSOR_DEDICATED_GROUP_NAME}`,
        `DOMAIN,api2.cursor.sh,${CURSOR_DEDICATED_GROUP_NAME}`
      ]
    } as unknown as MihomoConfig

    stripUnscopedCursorDedicatedRules(profile)

    assert.deepEqual(ruleLines(profile), [
      `AND,((DOMAIN,api2.cursor.sh),(PROCESS-PATH-REGEX,^/Applications/Cursor-2\\.app/)),${CURSOR_DEDICATED_GROUP_NAME}`
    ])
  })

  it('stripUnscopedCursorDedicatedRules reads the policy in front of trailing parameters', () => {
    const profile = {
      rules: [
        `DOMAIN-SUFFIX,cursor.sh,${CURSOR_DEDICATED_GROUP_NAME},extra`,
        `DOMAIN-KEYWORD,cursor,${CURSOR_DEDICATED_GROUP_NAME},src,no-resolve`,
        'DOMAIN-SUFFIX,cursor.sh,🚀 节点选择,extra',
        `SUB-RULE,(DOMAIN,cursor.sh),${CURSOR_DEDICATED_GROUP_NAME}`
      ]
    } as unknown as MihomoConfig

    stripUnscopedCursorDedicatedRules(profile)

    assert.deepEqual(ruleLines(profile), [
      'DOMAIN-SUFFIX,cursor.sh,🚀 节点选择,extra',
      `SUB-RULE,(DOMAIN,cursor.sh),${CURSOR_DEDICATED_GROUP_NAME}`
    ])
  })
})

describe('isCursorTrafficHost', () => {
  it('matches Cursor domains (case-insensitive and CNAME-expanded) while rejecting third-party hosts', () => {
    for (const host of [
      'api2.cursor.sh',
      'API3.CURSOR.SH',
      'api2.cursor.sh.cdn.cloudflare.net',
      'agentn.global.api5lat.cursor.sh',
      'api.origin.cursor.com',
      'cursorapi.com',
      'assets.cursor-cdn.com',
      'foo.gcpp.cursor.sh'
    ]) {
      assert.equal(isCursorTrafficHost(host), true, host)
    }
    for (const host of ['', 'api.github.com', 'registry.npmjs.org', 'notcursor.sh', '1.1.1.1']) {
      assert.equal(isCursorTrafficHost(host), false, host)
    }
  })
})
