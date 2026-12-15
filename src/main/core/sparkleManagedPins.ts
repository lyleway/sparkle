// [INPUT] 无本地依赖
// [OUTPUT] setSparkleManagedPin · getSparkleManagedPin · isSparkleManagedPin · clearSparkleManagedPin · clearAllSparkleManagedPins
// [POS] 进程内共享的「Sparkle 带宽守护所设固定」归属表：
//       让故障转移引擎与 gemini专用 降级轮换分得清「用户手动固定」（绝不动）与「带宽守护为避开低速节点设的固定」（拨号失败时可接管改选）；
//       用户手动改选其他节点后 fixed 与登记值不再一致，自动视作用户固定；重启 / 整配置重载释放固定时一并清空。

const managedPins = new Map<string, string>()

export function setSparkleManagedPin(group: string, node: string): void {
  managedPins.set(group, node)
}

export function getSparkleManagedPin(group: string): string | undefined {
  return managedPins.get(group)
}

export function isSparkleManagedPin(group: string, node: string | undefined): boolean {
  return node !== undefined && managedPins.get(group) === node
}

export function clearSparkleManagedPin(group: string): void {
  managedPins.delete(group)
}

export function clearAllSparkleManagedPins(): void {
  managedPins.clear()
}
