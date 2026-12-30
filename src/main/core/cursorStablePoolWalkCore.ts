// [INPUT] 无本地依赖
// [OUTPUT] CURSOR_POOL_ADMISSION_PROBES · CURSOR_POOL_MAX_ADMISSION_DELAY_MS · CURSOR_POOL_MIN_THROUGHPUT_KBPS · CURSOR_POOL_MAX_UNMEASURED_FAILURES · CursorProbeOutcome · CursorThroughputOutcome · DeferredSlowCandidate · PoolWalkOptions · PoolWalkOutcome · walkCursorPoolCandidates
// [POS] Cursor 稳定池候选准入遍历的纯逻辑：按序对候选执行双次 `api2.cursor.sh` 直连探测、稳态延迟红线校验与有效下载吞吐底线校验，
//       超延迟红线归入 `deferred` 免吞吐探测，设施不可用时中止不归咎节点；由 `cursorStablePoolCore` 统一对外导出。

/** 入池前对 api2.cursor.sh 连续直测成功的次数：3 次全过才准入，压低间歇性 20% 丢包抖动节点碰运气蒙混过关的概率。 */
export const CURSOR_POOL_ADMISSION_PROBES = 3

/** 常规补位对 api2.cursor.sh 直测的稳态延迟红线（ms）：按较快一次判定，放过首次冷握手抖动，拦住持续高延迟节点；兜底轮放宽。 */
export const CURSOR_POOL_MAX_ADMISSION_DELAY_MS = 800

/**
 * 入池最低有效下载吞吐（KB/s）：拦住 18–91 KB/s 的晚高峰限速蜗牛节点，
 * 同时低于 `自动选择` 的 300 KB/s 重网页准入线，避免误杀带宽相对可用且极稳的纯 TCP 专线。
 */
export const CURSOR_POOL_MIN_THROUGHPUT_KBPS = 150

/** 连续这么多可达候选吞吐读数全无数据时，视为吞吐探测目标或链路异常而非节点问题，中止本轮避免误拒。 */
export const CURSOR_POOL_MAX_UNMEASURED_FAILURES = 3

export type CursorProbeOutcome =
  | { readonly kind: 'ok'; readonly delayMs: number }
  | { readonly kind: 'failed' }
  /** 控制器不可达、provider 未加载或本地探测槽超时：不能归咎于候选节点。 */
  | { readonly kind: 'unavailable'; readonly reason: string }

export type CursorThroughputOutcome =
  | { readonly kind: 'measured'; readonly kbps: number }
  | { readonly kind: 'failed' }
  /** 本地探测监听器或通道不可用：不能归咎于候选节点。 */
  | { readonly kind: 'unavailable'; readonly reason: string }

export interface DeferredSlowCandidate {
  readonly node: string
  readonly minDelayMs: number
}

export interface PoolWalkOptions {
  readonly attempts?: number
  readonly minKbps?: number
  /** 未传则不限延迟（供兜底轮放宽用）；传入时按双次直测最小值校验，超标延后不测吞吐。 */
  readonly maxDelayMs?: number
  readonly onSlowDeferred?: (node: string, delays: readonly number[]) => Promise<void> | void
}

export type PoolWalkOutcome =
  | {
      readonly kind: 'passed'
      readonly node: string
      readonly detail: string
      readonly rejected: readonly string[]
      readonly deferred: readonly DeferredSlowCandidate[]
    }
  | {
      readonly kind: 'exhausted'
      readonly rejected: readonly string[]
      readonly deferred: readonly DeferredSlowCandidate[]
    }
  | {
      readonly kind: 'unverified'
      readonly reason: string
      readonly rejected: readonly string[]
      readonly deferred: readonly DeferredSlowCandidate[]
    }

/**
 * 按序验证候选对 `api2.cursor.sh` 的直连可达性、稳态延迟红线与有效带宽底线：
 * 连续直测成功且（常规轮）较快一次 ≤ `maxDelayMs` 后再测吞吐；超延迟红线归入 `deferred` 免吞吐探测，供兜底轮放宽补位。
 */
export async function walkCursorPoolCandidates(
  candidates: readonly string[],
  probeReachability: (node: string) => Promise<CursorProbeOutcome>,
  probeThroughput: (node: string) => Promise<CursorThroughputOutcome>,
  options: PoolWalkOptions = {}
): Promise<PoolWalkOutcome> {
  const required = Math.max(1, Math.floor(options.attempts ?? CURSOR_POOL_ADMISSION_PROBES))
  const minKbps = options.minKbps ?? CURSOR_POOL_MIN_THROUGHPUT_KBPS
  const maxDelayMs = options.maxDelayMs
  const rejected: string[] = []
  const deferred: DeferredSlowCandidate[] = []
  let unmeasuredFailures = 0
  for (const node of candidates) {
    const delays: number[] = []
    let failed = false
    for (let attempt = 0; attempt < required; attempt += 1) {
      const result = await probeReachability(node)
      if (result.kind === 'unavailable') {
        return { kind: 'unverified', reason: result.reason, rejected, deferred }
      }
      if (result.kind === 'failed') {
        failed = true
        break
      }
      delays.push(result.delayMs)
    }
    if (failed) {
      rejected.push(node)
      continue
    }
    const minDelayMs = Math.min(...delays)
    if (maxDelayMs !== undefined && minDelayMs > maxDelayMs) {
      deferred.push({ node, minDelayMs })
      await options.onSlowDeferred?.(node, delays)
      continue
    }
    const throughput = await probeThroughput(node)
    if (throughput.kind === 'unavailable') {
      return { kind: 'unverified', reason: throughput.reason, rejected, deferred }
    }
    if (throughput.kind === 'failed') {
      unmeasuredFailures += 1
      if (unmeasuredFailures >= CURSOR_POOL_MAX_UNMEASURED_FAILURES) {
        return {
          kind: 'unverified',
          reason: 'throughput probe failed consecutively',
          rejected,
          deferred
        }
      }
      rejected.push(node)
      continue
    }
    unmeasuredFailures = 0
    if (throughput.kbps < minKbps) {
      rejected.push(node)
      continue
    }
    const rttText = delays.map((ms) => `${Math.round(ms)}ms`).join(' / ')
    const detail = `api2.cursor.sh ${rttText}, ${Math.round(throughput.kbps)} KB/s`
    return { kind: 'passed', node, detail, rejected, deferred }
  }
  return { kind: 'exhausted', rejected, deferred }
}
