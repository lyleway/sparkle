import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isUdpTransportProxy, resolveProxyTransport } from './proxyTransportCore'

describe('proxyTransportCore', () => {
  it('classifies UDP/QUIC outbound protocols across both YAML and mihomo API casings', () => {
    for (const type of [
      'hysteria',
      'Hysteria',
      'hysteria2',
      'Hysteria2',
      'tuic',
      'Tuic',
      'wireguard',
      'WireGuard',
      'masque',
      'Masque'
    ]) {
      assert.equal(resolveProxyTransport(type), 'udp', type)
      assert.equal(isUdpTransportProxy(type), true, type)
    }
  })

  it('classifies TCP outbound protocols regardless of whether UDP relay is enabled on the node', () => {
    for (const type of [
      'ss',
      'Shadowsocks',
      'ssr',
      'ShadowsocksR',
      'snell',
      'Snell',
      'socks5',
      'Socks5',
      'http',
      'Http',
      'vmess',
      'Vmess',
      'vless',
      'Vless',
      'trojan',
      'Trojan',
      'anytls',
      'AnyTLS',
      'ssh',
      'Ssh',
      'mieru',
      'Mieru',
      'sudoku',
      'Sudoku'
    ]) {
      assert.equal(resolveProxyTransport(type, { udp: true }), 'tcp', type)
      assert.equal(isUdpTransportProxy(type, { udp: true }), false, type)
    }
  })

  it('honors explicit YAML udp/quic transport overrides on multi-transport protocols', () => {
    assert.equal(resolveProxyTransport('mieru', { transport: 'UDP' }), 'udp')
    assert.equal(resolveProxyTransport('vmess', { network: 'quic' }), 'udp')
    assert.equal(resolveProxyTransport('vless', { network: 'udp' }), 'udp')
    assert.equal(resolveProxyTransport('vmess', { network: 'ws' }), 'tcp')
  })

  it('returns undefined for proxy groups, built-in policies, and unknown types', () => {
    for (const type of [
      'Direct',
      'Reject',
      'RejectDrop',
      'Compatible',
      'Pass',
      'Dns',
      'Relay',
      'Selector',
      'Fallback',
      'URLTest',
      'LoadBalance',
      'Unknown',
      '',
      '  ',
      undefined,
      null,
      123
    ]) {
      assert.equal(resolveProxyTransport(type), undefined, String(type))
      assert.equal(isUdpTransportProxy(type), false, String(type))
    }
  })
})
