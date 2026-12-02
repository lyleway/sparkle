// [INPUT] none
// [OUTPUT] isMihomoApiResourceNotFoundError · resolveProviderNameForLeaf · ProviderLeafListing
// [POS] mihomo /proxies/{leaf}/delay Resource not found → 改走 provider 单点拨测端点。

/** 按 provider 反查叶子节点只用到每个 provider 收录的节点名；内核返回的完整 provider 列表（`ControllerProxyProviders`）满足它。 */
export interface ProviderLeafListing {
  providers: Readonly<Record<string, { proxies?: readonly { name: string }[] }>>
}

export function isMihomoApiResourceNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('message' in error)) {
    return false
  }
  const { message } = error as { message?: unknown }
  return typeof message === 'string' && /resource not found/i.test(message)
}

export function resolveProviderNameForLeaf(
  providers: ProviderLeafListing | null | undefined,
  proxy: string
): string | undefined {
  const normalized = proxy.trim()
  if (!normalized) {
    return undefined
  }
  for (const [providerName, detail] of Object.entries(providers?.providers ?? {})) {
    if (detail.proxies?.some((item) => item.name === normalized)) {
      return providerName
    }
  }
  return undefined
}
