import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildProviderProxyLookup, resolveGroupMemberProxies } from './mihomoGroupMembersCore'

describe('mihomoGroupMembersCore', () => {
  it('buildProviderProxyLookup indexes provider leaf proxies by name', () => {
    const lookup = buildProviderProxyLookup({
      providers: {
        '199e64b94e8': {
          name: '199e64b94e8',
          type: 'file',
          expectedStatus: '204',
          vehicleType: 'File',
          proxies: [
            {
              name: 'KR-VPS-TUIC',
              type: 'Tuic',
              alive: true,
              history: [{ time: '2026-07-09T00:00:00+08:00', delay: 120 }],
              extra: {},
              id: 'kr-tuic',
              tfo: false,
              udp: true,
              xudp: false,
              mptcp: false,
              smux: false,
              uot: false,
              'dialer-proxy': '',
              interface: '',
              'routing-mark': 0
            }
          ]
        }
      }
    })

    assert.equal(lookup.size, 1)
    assert.equal(lookup.get('KR-VPS-TUIC')?.type, 'Tuic')
  })

  it('resolveGroupMemberProxies prefers /proxies then provider lookup', () => {
    const proxiesDict = {
      'Sparkle-新加坡': {
        name: 'Sparkle-新加坡',
        type: 'URLTest',
        alive: true,
        all: ['SG-01'],
        extra: {},
        hidden: false,
        history: [],
        icon: '',
        interface: '',
        mptcp: false,
        now: 'SG-01',
        smux: false,
        tfo: false,
        udp: true,
        uot: false,
        xudp: false
      }
    } as Record<string, ControllerProxiesDetail | ControllerGroupDetail>

    const providerLookup = buildProviderProxyLookup({
      providers: {
        p1: {
          name: 'p1',
          type: 'file',
          expectedStatus: '204',
          vehicleType: 'File',
          proxies: [
            {
              name: 'KR-VPS-TUIC',
              type: 'Tuic',
              alive: true,
              history: [{ time: '2026-07-09T00:00:00+08:00', delay: 297 }],
              extra: {},
              id: 'kr-tuic',
              tfo: false,
              udp: true,
              xudp: false,
              mptcp: false,
              smux: false,
              uot: false,
              'dialer-proxy': '',
              interface: '',
              'routing-mark': 0
            }
          ]
        }
      }
    })

    const resolved = resolveGroupMemberProxies(
      ['Sparkle-新加坡', 'KR-VPS-TUIC', 'MISSING-NODE'],
      proxiesDict,
      providerLookup
    )

    assert.equal(resolved.length, 3)
    assert.equal(resolved[0].name, 'Sparkle-新加坡')
    assert.equal(resolved[1].name, 'KR-VPS-TUIC')
    assert.equal((resolved[1] as ControllerProxiesDetail).history[0]?.delay, 297)
    assert.equal(resolved[2].name, 'MISSING-NODE')
    assert.equal((resolved[2] as ControllerProxiesDetail).type, 'Unknown')
  })

  it('buildProviderProxyLookup pools samples of a node that lives in several providers', () => {
    const node = (delay: number, time: string): ControllerProxiesDetail => ({
      name: 'TW-I0',
      type: 'Hysteria2',
      alive: true,
      history: [{ time, delay }],
      extra: { 'https://gemini.google.com': { alive: true, history: [{ time, delay }] } },
      id: 'tw-i0',
      tfo: false,
      udp: true,
      xudp: false,
      mptcp: false,
      smux: false,
      uot: false,
      'dialer-proxy': '',
      interface: '',
      'routing-mark': 0
    })
    const provider = (
      name: string,
      proxy: ControllerProxiesDetail
    ): ControllerProxyProviders['providers'][string] => ({
      name,
      type: 'file',
      expectedStatus: '204',
      vehicleType: 'File',
      proxies: [proxy]
    })

    const lookup = buildProviderProxyLookup({
      providers: {
        profile: provider('profile', node(0, '2026-10-10T10:26:25+08:00')),
        fast: provider('fast', node(191, '2026-10-10T10:26:18+08:00'))
      }
    })

    assert.equal(lookup.size, 1)
    const pooled = lookup.get('TW-I0')
    assert.deepEqual(
      pooled?.extra['https://gemini.google.com'].history.map((entry) => entry.delay),
      [191, 0]
    )
  })

  it('buildProviderProxyLookup yields an empty lookup when the controller reports no providers', () => {
    assert.equal(buildProviderProxyLookup(null).size, 0)
    assert.equal(buildProviderProxyLookup(undefined).size, 0)
    assert.equal(buildProviderProxyLookup({} as unknown as ControllerProxyProviders).size, 0)
  })

  it('buildProviderProxyLookup skips providers without proxies and proxies without a name', () => {
    const named = { name: 'HK-01', type: 'Ss', alive: true, history: [], extra: {} }
    const lookup = buildProviderProxyLookup({
      providers: {
        empty: { name: 'empty', type: 'file', vehicleType: 'File' },
        mixed: {
          name: 'mixed',
          type: 'file',
          vehicleType: 'File',
          proxies: [{ name: '', type: 'Ss' }, named]
        }
      }
    } as unknown as ControllerProxyProviders)

    assert.deepEqual([...lookup.keys()], ['HK-01'])
  })

  it('resolveGroupMemberProxies describes an unknown member honestly without fabricating alive or UDP', () => {
    const [ghost] = resolveGroupMemberProxies(['ghost'], {}, new Map())

    assert.deepEqual(ghost, {
      name: 'ghost',
      type: 'Unknown',
      alive: false,
      history: [],
      extra: {},
      id: 'ghost',
      'dialer-proxy': '',
      interface: '',
      'routing-mark': 0
    })
    assert.equal(ghost.udp, undefined)
  })

  it('resolveGroupMemberProxies trusts /proxies over the provider copy of the same name', () => {
    const fromDict = { name: 'TW-I0', type: 'Vless', alive: true, history: [], extra: {} }
    const fromProvider = { name: 'TW-I0', type: 'Hysteria2', alive: false, history: [], extra: {} }

    const [resolved] = resolveGroupMemberProxies(
      ['TW-I0'],
      { 'TW-I0': fromDict as unknown as ControllerProxiesDetail },
      new Map([['TW-I0', fromProvider as unknown as ControllerProxiesDetail]])
    )

    assert.equal(resolved, fromDict)
  })
})
