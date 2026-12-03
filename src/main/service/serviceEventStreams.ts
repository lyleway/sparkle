// [INPUT] serviceAuth::getServiceAuthHeaders (POS: SPARKLE-AUTH-V2 请求签名) ·
//         serviceAvailability::scheduleServiceUnavailableFallback (POS: 服务不可用的触发与探测) ·
//         utils/dirs::serviceIpcPath (POS: 应用目录与路径常量) · utils/log::appendAppLog (POS: 应用日志与内核日志) · ws
// [OUTPUT] ServiceCoreEvent · ServiceSysproxyEvent · subscribeServiceCoreEvents · subscribeServiceCoreEventStream ·
//          subscribeServiceSysproxyEvents · startServiceCoreEventStream · stopServiceCoreEventStream ·
//          startServiceSysproxyEventStream · stopServiceSysproxyEventStream
// [POS] sparkle-service 的两条 WebSocket 事件流（内核事件、系统代理事件）：带签名握手，非主动关闭时每 1000 ms 无限重连，
//       断开与握手错误都会通知「服务不可用」触发层；订阅者的异常只记日志，不影响其他订阅者与重连。
import WebSocket from 'ws'
import { serviceIpcPath } from '../utils/dirs'
import { appendAppLog } from '../utils/log'
import { scheduleServiceUnavailableFallback } from './serviceAvailability'
import { getServiceAuthHeaders } from './serviceAuth'

type ServiceCoreEventType =
  | 'starting'
  | 'started'
  | 'stopping'
  | 'stopped'
  | 'exited'
  | 'restarting'
  | 'restart_failed'
  | 'takeover'
  | 'ready'
  | 'failed'
  | 'log'

export interface ServiceCoreEvent {
  seq?: number
  type: ServiceCoreEventType
  time: string
  running: boolean
  pid?: number
  old_pid?: number
  message?: string
  error?: string
  data?: Record<string, string>
}

type ServiceSysproxyEventType =
  | 'guard_started'
  | 'guard_stopped'
  | 'guard_changed'
  | 'guard_restored'
  | 'guard_restore_failed'
  | 'guard_check_failed'
  | 'guard_watch_failed'

export interface ServiceSysproxyEvent {
  seq?: number
  type: ServiceSysproxyEventType
  time: string
  guard: boolean
  mode?: string
  message?: string
  error?: string
}

const createServiceWebSocket = (pathWithQuery: string): WebSocket => {
  return new WebSocket(`ws+unix:${serviceIpcPath()}:${pathWithQuery}`, {
    headers: getServiceAuthHeaders('GET', pathWithQuery)
  })
}

const createCoreEventsWebSocket = (): WebSocket => {
  return createServiceWebSocket('/core/events')
}

const createSysproxyEventsWebSocket = (): WebSocket => {
  return createServiceWebSocket('/sysproxy/events')
}

type ServiceCoreEventHandler = (event: ServiceCoreEvent) => void | Promise<void>
type ServiceCoreEventStreamState = 'connected' | 'disconnected'
type ServiceCoreEventStreamHandler = (state: ServiceCoreEventStreamState) => void | Promise<void>
type ServiceSysproxyEventHandler = (event: ServiceSysproxyEvent) => void | Promise<void>

let serviceCoreEventsWs: WebSocket | null = null
let serviceCoreEventsManualClose = false
let serviceCoreEventsReconnectTimer: NodeJS.Timeout | null = null
const serviceCoreEventHandlers = new Set<ServiceCoreEventHandler>()
const serviceCoreEventStreamHandlers = new Set<ServiceCoreEventStreamHandler>()

let serviceSysproxyEventsWs: WebSocket | null = null
let serviceSysproxyEventsManualClose = true
let serviceSysproxyEventsReconnectTimer: NodeJS.Timeout | null = null
const serviceSysproxyEventHandlers = new Set<ServiceSysproxyEventHandler>()

export function subscribeServiceCoreEvents(handler: ServiceCoreEventHandler): () => void {
  serviceCoreEventHandlers.add(handler)
  return () => {
    serviceCoreEventHandlers.delete(handler)
  }
}

export function subscribeServiceCoreEventStream(
  handler: ServiceCoreEventStreamHandler
): () => void {
  serviceCoreEventStreamHandlers.add(handler)
  return () => {
    serviceCoreEventStreamHandlers.delete(handler)
  }
}

export function subscribeServiceSysproxyEvents(handler: ServiceSysproxyEventHandler): () => void {
  serviceSysproxyEventHandlers.add(handler)
  return () => {
    serviceSysproxyEventHandlers.delete(handler)
  }
}

export async function startServiceCoreEventStream(): Promise<void> {
  serviceCoreEventsManualClose = false
  if (
    serviceCoreEventsWs &&
    (serviceCoreEventsWs.readyState === WebSocket.OPEN ||
      serviceCoreEventsWs.readyState === WebSocket.CONNECTING)
  ) {
    return
  }

  if (serviceCoreEventsReconnectTimer) {
    clearTimeout(serviceCoreEventsReconnectTimer)
    serviceCoreEventsReconnectTimer = null
  }

  let ws: WebSocket
  try {
    ws = createCoreEventsWebSocket()
  } catch (error) {
    await appendAppLog(`[Service]: create core events ws failed, ${error}\n`)
    scheduleServiceUnavailableFallback(error)
    scheduleServiceCoreEventReconnect()
    return
  }

  serviceCoreEventsWs = ws
  ws.on('open', () => {
    void dispatchServiceCoreEventStreamState('connected')
  })
  ws.on('message', (data) => {
    dispatchServiceCoreEvent(data).catch((error) => {
      void appendAppLog(`[Service]: handle core event failed, ${error}\n`)
    })
  })
  ws.on('close', () => {
    if (serviceCoreEventsWs === ws) {
      serviceCoreEventsWs = null
    }
    void dispatchServiceCoreEventStreamState('disconnected')
    if (!serviceCoreEventsManualClose) {
      scheduleServiceUnavailableFallback(new Error('core events websocket disconnected'))
      scheduleServiceCoreEventReconnect()
    }
  })
  ws.on('error', (error) => {
    void appendAppLog(`[Service]: core events ws error, ${error}\n`)
    if (!serviceCoreEventsManualClose) {
      scheduleServiceUnavailableFallback(error)
    }
  })

  await waitForServiceEventsSocket(ws)
}

export function stopServiceCoreEventStream(): void {
  serviceCoreEventsManualClose = true
  if (serviceCoreEventsReconnectTimer) {
    clearTimeout(serviceCoreEventsReconnectTimer)
    serviceCoreEventsReconnectTimer = null
  }
  if (serviceCoreEventsWs) {
    detachAndClose(serviceCoreEventsWs)
    serviceCoreEventsWs = null
  }
}

export async function startServiceSysproxyEventStream(): Promise<void> {
  serviceSysproxyEventsManualClose = false
  if (
    serviceSysproxyEventsWs &&
    (serviceSysproxyEventsWs.readyState === WebSocket.OPEN ||
      serviceSysproxyEventsWs.readyState === WebSocket.CONNECTING)
  ) {
    return
  }

  if (serviceSysproxyEventsReconnectTimer) {
    clearTimeout(serviceSysproxyEventsReconnectTimer)
    serviceSysproxyEventsReconnectTimer = null
  }

  let ws: WebSocket
  try {
    ws = createSysproxyEventsWebSocket()
  } catch (error) {
    await appendAppLog(`[Service]: create sysproxy events ws failed, ${error}\n`)
    scheduleServiceUnavailableFallback(error)
    scheduleServiceSysproxyEventReconnect()
    return
  }

  serviceSysproxyEventsWs = ws
  ws.on('message', (data) => {
    dispatchServiceSysproxyEvent(data).catch((error) => {
      void appendAppLog(`[Service]: handle sysproxy event failed, ${error}\n`)
    })
  })
  ws.on('close', () => {
    if (serviceSysproxyEventsWs === ws) {
      serviceSysproxyEventsWs = null
    }
    if (!serviceSysproxyEventsManualClose) {
      scheduleServiceUnavailableFallback(new Error('sysproxy events websocket disconnected'))
      scheduleServiceSysproxyEventReconnect()
    }
  })
  ws.on('error', (error) => {
    void appendAppLog(`[Service]: sysproxy events ws error, ${error}\n`)
    if (!serviceSysproxyEventsManualClose) {
      scheduleServiceUnavailableFallback(error)
    }
  })

  await waitForServiceEventsSocket(ws)
}

export function stopServiceSysproxyEventStream(): void {
  serviceSysproxyEventsManualClose = true
  if (serviceSysproxyEventsReconnectTimer) {
    clearTimeout(serviceSysproxyEventsReconnectTimer)
    serviceSysproxyEventsReconnectTimer = null
  }
  if (serviceSysproxyEventsWs) {
    detachAndClose(serviceSysproxyEventsWs)
    serviceSysproxyEventsWs = null
  }
}

function scheduleServiceCoreEventReconnect(): void {
  if (serviceCoreEventsManualClose || serviceCoreEventsReconnectTimer) return
  serviceCoreEventsReconnectTimer = setTimeout(() => {
    serviceCoreEventsReconnectTimer = null
    startServiceCoreEventStream().catch((error) => {
      void appendAppLog(`[Service]: reconnect core events ws failed, ${error}\n`)
    })
  }, 1000)
}

function scheduleServiceSysproxyEventReconnect(): void {
  if (serviceSysproxyEventsManualClose || serviceSysproxyEventsReconnectTimer) return
  serviceSysproxyEventsReconnectTimer = setTimeout(() => {
    serviceSysproxyEventsReconnectTimer = null
    startServiceSysproxyEventStream().catch((error) => {
      void appendAppLog(`[Service]: reconnect sysproxy events ws failed, ${error}\n`)
    })
  }, 1000)
}

async function waitForServiceEventsSocket(ws: WebSocket): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false
    const complete = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.off('open', complete)
      ws.off('error', complete)
      resolve()
    }
    const timer = setTimeout(complete, 1500)
    ws.once('open', complete)
    ws.once('error', complete)
  })
}

/**
 * 主动关闭：先摘掉全部监听，关闭才不会引发断线上报与重连。握手尚未完成时 close() 会在下一个 tick 异步触发 error，
 * 没有监听者的 error 事件会变成未捕获异常拖垮主进程，所以留一个空监听把它吞掉。
 */
function detachAndClose(ws: WebSocket): void {
  ws.removeAllListeners()
  ws.on('error', () => undefined)
  ws.close()
}

/** 逐个通知订阅者；同步抛错与异步拒绝一视同仁，只记日志，不影响其他订阅者。订阅者的错误全在循环内兜住，调用方可以放心 void。 */
async function notifyHandlers<T>(
  handlers: Iterable<(value: T) => void | Promise<void>>,
  value: T,
  failureLabel: string
): Promise<void> {
  for (const handler of handlers) {
    try {
      await handler(value)
    } catch (error) {
      void appendAppLog(`[Service]: ${failureLabel} failed, ${error}\n`)
    }
  }
}

function parseEvent<T>(data: WebSocket.RawData): T {
  const raw = Buffer.isBuffer(data) ? data.toString('utf8') : data.toString()
  return JSON.parse(raw) as T
}

async function dispatchServiceCoreEvent(data: WebSocket.RawData): Promise<void> {
  await notifyHandlers(
    serviceCoreEventHandlers,
    parseEvent<ServiceCoreEvent>(data),
    'core event handler'
  )
}

async function dispatchServiceSysproxyEvent(data: WebSocket.RawData): Promise<void> {
  await notifyHandlers(
    serviceSysproxyEventHandlers,
    parseEvent<ServiceSysproxyEvent>(data),
    'sysproxy event handler'
  )
}

async function dispatchServiceCoreEventStreamState(
  state: ServiceCoreEventStreamState
): Promise<void> {
  await notifyHandlers(serviceCoreEventStreamHandlers, state, 'core event stream state handler')
}
