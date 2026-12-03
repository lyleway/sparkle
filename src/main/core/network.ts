import { execFile } from 'child_process'
import { net } from 'electron'
import os from 'os'
import { promisify } from 'util'
import { getAppConfig, getControledMihomoConfig, patchAppConfig } from '../config'
import { PUBLIC_DNS_SERVERS, shouldPersistOriginDns } from './networkPublicDnsCore'
import { setSysDns } from '../service/api'
import { triggerSysProxy } from '../sys/sysproxy'
import { appendAppLog } from '../utils/log'

export interface NetworkCoreController {
  shouldStartCore: (networkDownHandled: boolean) => boolean
  startCore: () => Promise<void>
  stopCore: () => Promise<void>
}

let setPublicDNSTimer: NodeJS.Timeout | null = null
let recoverDNSTimer: NodeJS.Timeout | null = null
let networkDetectionTimer: NodeJS.Timeout | null = null
let networkDownHandled = false
let detectionTickRunning = false
let lastDetectionFailure: string | null = null

export async function getDefaultDevice(): Promise<string> {
  const execFilePromise = promisify(execFile)
  const { stdout: deviceOut } = await execFilePromise('route', ['-n', 'get', 'default'])
  let device = deviceOut.split('\n').find((s) => s.includes('interface:'))
  device = device?.trim().split(' ').slice(1).join(' ')
  if (!device) throw new Error('Get device failed')
  return device
}

async function getDefaultService(): Promise<string> {
  const execFilePromise = promisify(execFile)
  const device = await getDefaultDevice()
  const { stdout: order } = await execFilePromise('networksetup', ['-listnetworkserviceorder'])
  const block = order.split('\n\n').find((s) => s.includes(`Device: ${device}`))
  if (!block) throw new Error('Get networkservice failed')
  for (const line of block.split('\n')) {
    if (line.match(/^\(\d+\).*/)) {
      return line.trim().split(' ').slice(1).join(' ')
    }
  }
  throw new Error('Get service failed')
}

async function getOriginDNS(): Promise<void> {
  const execFilePromise = promisify(execFile)
  const service = await getDefaultService()
  const { stdout: dns } = await execFilePromise('networksetup', ['-getdnsservers', service])
  if (dns.startsWith("There aren't any DNS Servers set on")) {
    await patchAppConfig({ originDNS: 'Empty' })
  } else {
    await patchAppConfig({ originDNS: dns.trim().replace(/\n/g, ' ') })
  }
}

async function setDNS(dns: string, mode: 'none' | 'exec' | 'service'): Promise<void> {
  if (mode === 'none') {
    return
  }
  const service = await getDefaultService()
  if (dns === 'Empty') {
    const execFilePromise = promisify(execFile)
    await execFilePromise('networksetup', ['-setdnsservers', service, 'Empty'])
    return
  }
  const dnsServers = dns.split(' ')
  if (mode === 'exec') {
    const execFilePromise = promisify(execFile)
    await execFilePromise('networksetup', ['-setdnsservers', service, ...dnsServers])
    return
  }
  if (mode === 'service') {
    await setSysDns(service, dnsServers)
  }
}

export async function setPublicDNS(): Promise<void> {
  if (process.platform !== 'darwin') return
  if (net.isOnline()) {
    const { originDNS, autoSetDNSMode = 'none' } = await getAppConfig()
    if (shouldPersistOriginDns(originDNS)) {
      await getOriginDNS()
    }
    await setDNS(PUBLIC_DNS_SERVERS, autoSetDNSMode)
  } else {
    if (setPublicDNSTimer) clearTimeout(setPublicDNSTimer)
    setPublicDNSTimer = setTimeout(() => setPublicDNS(), 5000)
  }
}

export async function recoverDNS(): Promise<void> {
  if (process.platform !== 'darwin') return
  if (net.isOnline()) {
    const { originDNS, autoSetDNSMode = 'none' } = await getAppConfig()
    if (originDNS) {
      try {
        await setDNS(originDNS, autoSetDNSMode)
      } catch {
        // Corporate Macs may block networksetup; avoid repeated recover spam.
      }
      await patchAppConfig({ originDNS: undefined })
    }
  } else {
    if (recoverDNSTimer) clearTimeout(recoverDNSTimer)
    recoverDNSTimer = setTimeout(() => recoverDNS(), 5000)
  }
}

export async function startNetworkDetection(controller: NetworkCoreController): Promise<void> {
  const {
    onlyActiveDevice = false,
    networkDetectionBypass = [],
    networkDetectionInterval = 10,
    sysProxy = { enable: false }
  } = await getAppConfig()
  const { tun: { device = process.platform === 'darwin' ? undefined : 'mihomo' } = {} } =
    await getControledMihomoConfig()
  if (networkDetectionTimer) {
    clearInterval(networkDetectionTimer)
  }
  const extendedBypass = networkDetectionBypass.concat(
    [device, 'lo', 'docker0', 'utun'].filter((item): item is string => item !== undefined)
  )

  networkDetectionTimer = setInterval(
    () => runDetectionTick(controller, extendedBypass, onlyActiveDevice, sysProxy.enable),
    networkDetectionInterval * 1000
  )
}

/** 系统代理开关不阻塞网络判定；失败只记日志，不能变成未处理的 Promise 拒绝。 */
function applySysProxyInBackground(
  enable: boolean,
  onlyActiveDevice: boolean,
  useRegistry?: boolean
): void {
  triggerSysProxy(enable, onlyActiveDevice, useRegistry).catch((error) =>
    appendAppLog(`[Network]: ${enable ? 'enable' : 'disable'} system proxy failed, ${error}\n`)
  )
}

/** 网络回来而内核没在跑就拉起内核，网络断了就停内核。 */
async function detectNetworkChange(
  controller: NetworkCoreController,
  excludedInterfaces: string[],
  onlyActiveDevice: boolean,
  sysProxyEnabled: boolean
): Promise<void> {
  if (isAnyNetworkInterfaceUp(excludedInterfaces) && net.isOnline()) {
    if (controller.shouldStartCore(networkDownHandled)) {
      await controller.startCore()
      if (sysProxyEnabled) applySysProxyInBackground(true, onlyActiveDevice)
      networkDownHandled = false
    }
  } else if (!networkDownHandled) {
    if (sysProxyEnabled) applySysProxyInBackground(false, onlyActiveDevice, true)
    await controller.stopCore()
    networkDownHandled = true
  }
}

/**
 * 定时器回调里抛出的拒绝没有任何调用者接住，会变成未处理的 Promise 拒绝，所以每一轮自己收口。
 * 上一轮没结束就不开始下一轮（拉起内核可能比探测间隔更久，并发拉起会互相踩）；
 * 同一个失败原因只记一次日志，成功后重新计数，持续失败时日志也不会随探测次数增长。
 */
async function runDetectionTick(
  controller: NetworkCoreController,
  excludedInterfaces: string[],
  onlyActiveDevice: boolean,
  sysProxyEnabled: boolean
): Promise<void> {
  if (detectionTickRunning) {
    return
  }
  detectionTickRunning = true
  try {
    await detectNetworkChange(controller, excludedInterfaces, onlyActiveDevice, sysProxyEnabled)
    lastDetectionFailure = null
  } catch (error) {
    const reason = String(error)
    if (reason !== lastDetectionFailure) {
      lastDetectionFailure = reason
      await appendAppLog(`[Network]: network detection failed, ${reason}\n`)
    }
  } finally {
    detectionTickRunning = false
  }
}

export async function stopNetworkDetection(): Promise<void> {
  if (networkDetectionTimer) {
    clearInterval(networkDetectionTimer)
    networkDetectionTimer = null
  }
}

function isAnyNetworkInterfaceUp(excludedKeywords: string[] = []): boolean {
  const interfaces = os.networkInterfaces()
  return Object.entries(interfaces).some(([name, ifaces]) => {
    if (excludedKeywords.some((keyword) => name.includes(keyword))) return false

    return ifaces?.some((iface) => {
      return !iface.internal && (iface.family === 'IPv4' || iface.family === 'IPv6')
    })
  })
}
