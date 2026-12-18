import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  PUBLIC_DNS_SERVERS,
  publicDnsServerList,
  shouldPersistOriginDns
} from './networkPublicDnsCore'

describe('networkPublicDnsCore', () => {
  it('captures origin DNS only when missing', () => {
    assert.equal(shouldPersistOriginDns(undefined), true)
    assert.equal(shouldPersistOriginDns('172.24.210.11 172.24.211.14'), false)
    assert.equal(shouldPersistOriginDns('Empty'), false)
  })

  it('uses domestic-only dual public DNS servers so Chromium automatic Secure DNS does not bypass mihomo', () => {
    assert.equal(PUBLIC_DNS_SERVERS, '223.5.5.5 119.29.29.29')
    assert.deepEqual(publicDnsServerList(), ['223.5.5.5', '119.29.29.29'])
    assert.ok(!publicDnsServerList().includes('1.1.1.1'))
    assert.ok(!publicDnsServerList().includes('8.8.8.8'))
  })
})
