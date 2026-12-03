// [INPUT] （无：纯函数，不依赖其他仓库模块）
// [OUTPUT] ServiceAPIError · isServiceConnectionError · hasServiceRefusalStatus · isServiceUnavailableSignal · createServiceAPIError
// [POS] service API 失败的表示与分类：把 axios 的响应错误翻成带状态码的 ServiceAPIError，并判定一个错误是否是
//       「服务可能不可用」的信号（连接类，或服务拒绝 / 暂时无法服务的 401 / 403 / 409 / 503 状态码）。
//       信号只是线索不是结论：服务是否真的不可用由取证流程判定，是否回退由回退政策判断，这里只做分类。

/** 服务进程在、但拒绝或暂时无法服务：未授权 / 未初始化（401、403）、冲突（409）、服务不可用（503）。 */
const serviceRefusalStatuses = [401, 403, 409, 503]

export class ServiceAPIError extends Error {
  status?: number
  responseData?: unknown

  constructor(message: string, options?: { status?: number; responseData?: unknown }) {
    super(message)
    this.name = 'ServiceAPIError'
    this.status = options?.status
    this.responseData = options?.responseData
  }
}

export function isServiceConnectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return [
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOENT',
    'EPIPE',
    'ETIMEDOUT',
    'socket hang up',
    'connect ',
    'no such file'
  ].some((fragment) => message.toLowerCase().includes(fragment.toLowerCase()))
}

function getServiceErrorStatus(error: unknown): number | undefined {
  if (error instanceof ServiceAPIError) {
    return error.status
  }

  const status = (error as { response?: { status?: unknown } })?.response?.status
  return typeof status === 'number' ? status : undefined
}

export function hasServiceRefusalStatus(error: unknown): boolean {
  const status = getServiceErrorStatus(error)
  return status !== undefined && serviceRefusalStatuses.includes(status)
}

export function isServiceUnavailableSignal(error: unknown): boolean {
  return isServiceConnectionError(error) || hasServiceRefusalStatus(error)
}

function getResponseErrorMessage(responseData: unknown, fallback: string): string {
  if (responseData && typeof responseData === 'object') {
    const data = responseData as Record<string, unknown>
    return String(data.message || data.error || fallback)
  }

  return fallback
}

export function createServiceAPIError(error: unknown): unknown {
  const serviceError = error as {
    response?: { data?: unknown; status?: number }
    message?: string
  }

  if (serviceError.response?.data) {
    const message = getResponseErrorMessage(
      serviceError.response.data,
      serviceError.message || '请求失败'
    )

    return new ServiceAPIError(message, {
      status: serviceError.response.status,
      responseData: serviceError.response.data
    })
  }

  if (error instanceof Error) {
    return new ServiceAPIError(error.message)
  }

  return error
}
