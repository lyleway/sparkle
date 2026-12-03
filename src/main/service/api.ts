// [INPUT] key::KeyManager (POS: service 通信的密钥对与签名) ·
//         serviceAuth::setServiceKeyManager/attachServiceAuth (POS: SPARKLE-AUTH-V2 请求签名) ·
//         serviceErrors::createServiceAPIError/isServiceUnavailableSignal (POS: service API 失败的表示与分类) ·
//         serviceAvailability::scheduleServiceUnavailableFallback (POS: 服务不可用的触发与探测) ·
//         utils/dirs::serviceIpcPath (POS: 应用目录与路径常量) · axios
// [OUTPUT] ServiceCoreLaunchProfile · initServiceAPI · createSignedServiceAxios · getServiceAxios · ping · test ·
//          getCoreStatus · startCore · stopCore · restartCore · patchCoreProfile · setPac · setProxy · disableProxy · setSysDns
// [POS] sparkle-service 的 HTTP 客户端：经 unix socket 的签名 axios（响应拦截器把失败翻成 ServiceAPIError，
//       并在「不可用」类失败时通知触发层）与内核、系统代理、DNS 的 REST 封装。
import axios, { AxiosInstance } from 'axios'
import { KeyManager } from './key'
import { serviceIpcPath } from '../utils/dirs'
import { scheduleServiceUnavailableFallback } from './serviceAvailability'
import { attachServiceAuth, setServiceKeyManager } from './serviceAuth'
import { createServiceAPIError, isServiceUnavailableSignal } from './serviceErrors'

let serviceAxios: AxiosInstance | null = null

function handleServiceAxiosError(error: unknown): Promise<never> {
  const serviceError = createServiceAPIError(error)

  if (isServiceUnavailableSignal(error) || isServiceUnavailableSignal(serviceError)) {
    scheduleServiceUnavailableFallback(serviceError)
  }

  return Promise.reject(serviceError)
}

export const initServiceAPI = (km: KeyManager): void => {
  setServiceKeyManager(km)

  serviceAxios = axios.create({
    baseURL: 'http://localhost',
    socketPath: serviceIpcPath(),
    timeout: 15000,
    headers: {
      'Content-Type': 'application/json'
    }
  })

  attachServiceAuth(serviceAxios)

  serviceAxios.interceptors.response.use((response) => response.data, handleServiceAxiosError)
}

export const createSignedServiceAxios = (baseURL = 'http://localhost'): AxiosInstance => {
  const instance = axios.create({
    baseURL,
    socketPath: serviceIpcPath(),
    timeout: 15000,
    headers: {
      'Content-Type': 'application/json'
    }
  })

  attachServiceAuth(instance)

  instance.interceptors.response.use((response) => response.data, handleServiceAxiosError)

  return instance
}

export const getServiceAxios = (): AxiosInstance => {
  if (!serviceAxios) {
    throw new Error('服务 API 未初始化')
  }
  return serviceAxios
}

export const ping = async (): Promise<Record<string, unknown>> => {
  const instance = getServiceAxios()
  return await instance.get('/ping')
}

export const test = async (): Promise<Record<string, unknown>> => {
  const instance = getServiceAxios()
  return await instance.get('/test')
}

export const getCoreStatus = async (): Promise<Record<string, unknown>> => {
  const instance = getServiceAxios()
  return await instance.get('/core')
}

export interface ServiceCoreLaunchProfile {
  core_path?: string
  args?: string[]
  safe_paths?: string[]
  env?: Record<string, string | undefined>
  mihomo_cpu_priority?: Priority
  log_path?: string
  save_logs?: boolean
  max_log_file_size_mb?: number
}

export const startCore = async (
  profile?: ServiceCoreLaunchProfile
): Promise<Record<string, unknown>> => {
  const instance = getServiceAxios()
  return await instance.post('/core/start', profile)
}

export const stopCore = async (): Promise<Record<string, unknown>> => {
  const instance = getServiceAxios()
  return await instance.post('/core/stop')
}

export const restartCore = async (
  profile?: ServiceCoreLaunchProfile
): Promise<Record<string, unknown>> => {
  const instance = getServiceAxios()
  return await instance.post('/core/restart', profile)
}

export const patchCoreProfile = async (
  profile: Partial<ServiceCoreLaunchProfile>
): Promise<Record<string, unknown>> => {
  const instance = getServiceAxios()
  return await instance.patch('/core/profile', profile)
}

export const setPac = async (
  url: string,
  device?: string,
  onlyActiveDevice?: boolean,
  useRegistry?: boolean,
  guard?: boolean
): Promise<void> => {
  const instance = getServiceAxios()
  return await instance.post('/sysproxy/pac', {
    url,
    device,
    only_active_device: onlyActiveDevice,
    use_registry: useRegistry,
    guard
  })
}

export const setProxy = async (
  server: string,
  bypass?: string,
  device?: string,
  onlyActiveDevice?: boolean,
  useRegistry?: boolean,
  guard?: boolean
): Promise<void> => {
  const instance = getServiceAxios()
  return await instance.post('/sysproxy/proxy', {
    server,
    bypass,
    device,
    only_active_device: onlyActiveDevice,
    use_registry: useRegistry,
    guard
  })
}

export const disableProxy = async (
  device?: string,
  onlyActiveDevice?: boolean,
  useRegistry?: boolean
): Promise<void> => {
  const instance = getServiceAxios()
  return await instance.post('/sysproxy/disable', {
    device,
    only_active_device: onlyActiveDevice,
    use_registry: useRegistry
  })
}

export const setSysDns = async (device?: string, servers?: string[]): Promise<void> => {
  const instance = getServiceAxios()
  return await instance.post('/sys/dns/set', { servers, device })
}
