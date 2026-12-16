// [INPUT] tunRouteGuardCore::createTunRouteGuard/parseMacOsRouteInterface/TUN_ROUTE_PROBE_TARGET (POS: 运行期 TUN 路由自愈守卫纯逻辑与编排层) ·
//         config::getControledMihomoConfig (POS: 受控 mihomo 配置读写) ·
//         mihomoApi::mihomoConfig/patchMihomoConfig/subscribeMihomoAlerts (POS: mihomo 控制器与告警流) ·
//         manager::restartCore (动态导入，避免与 manager 形成循环依赖) ·
//         utils/delay::delay · utils/log::appendAppLog
// [OUTPUT] startTunRouteGuard · stopTunRouteGuard
// [POS] macOS 运行期 TUN 路由自愈守卫的薄运行时接线层：把 `route -n get 198.18.0.10`、mihomo 控制器配置补丁、
//       warning 告警流与 `restartCore` 兜底接入 `createTunRouteGuard`，自身不含判定逻辑。

import { execFile } from 'child_process'
import { promisify } from 'util'
import { getControledMihomoConfig } from '../config'
import { delay } from '../utils/delay'
import { appendAppLog } from '../utils/log'
import { mihomoConfig, patchMihomoConfig, subscribeMihomoAlerts } from './mihomoApi'
import {
  TUN_ROUTE_PROBE_TARGET,
  createTunRouteGuard,
  parseMacOsRouteInterface
} from './tunRouteGuardCore'

const execFileAsync = promisify(execFile)
const ROUTE_CMD_TIMEOUT_MS = 3_000

async function probeMacOsTunRoute(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('route', ['-n', 'get', TUN_ROUTE_PROBE_TARGET], {
      timeout: ROUTE_CMD_TIMEOUT_MS
    })
    return parseMacOsRouteInterface(stdout)
  } catch {
    return undefined
  }
}

const defaultGuard = createTunRouteGuard({
  platform: process.platform,
  readConfiguredTun: async () => (await getControledMihomoConfig()).tun,
  isLiveTunEnabled: async () => (await mihomoConfig()).tun?.enable === true,
  probeRouteInterface: probeMacOsTunRoute,
  patchTunEnable: async (enable) => {
    await patchMihomoConfig({ tun: { enable } })
  },
  restartCore: async () => {
    const { restartCore } = await import('./manager')
    await restartCore()
  },
  // 延迟经闭包解析模块绑定：manager.ts 静态引入 stopTunRouteGuard 会把本模块并入 index.js 入口，
  // 若在顶层按值捕获 subscribeMihomoAlerts，会在 mihomoStreams 初始化前拿到 undefined。
  subscribeAlerts: (listener) => subscribeMihomoAlerts(listener),
  sleep: (ms) => delay(ms),
  now: () => Date.now(),
  log: (line) => appendAppLog(line).catch(() => undefined)
})

export const startTunRouteGuard = defaultGuard.start
export const stopTunRouteGuard = defaultGuard.stop
