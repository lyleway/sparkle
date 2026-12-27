import type { ProxyDelayVerdict } from '@sparkle-core/proxyDelayVerdictCore'

/** Compact relative age for proxy delay sample timestamp (UI beside delay button). */
export function formatProxyDelaySampleAge(
  sampledAtIso: string | undefined,
  nowMs: number = Date.now(),
  locale: 'zh' | 'en' = 'zh'
): string | undefined {
  if (!sampledAtIso?.trim()) {
    return undefined
  }
  const sampledMs = Date.parse(sampledAtIso)
  if (!Number.isFinite(sampledMs)) {
    return undefined
  }
  const ageSec = Math.max(0, Math.floor((nowMs - sampledMs) / 1000))
  // 在 30 秒单例时钟刷新节奏下，60 秒内显示「<1分前」在整段窗口内恒为真实，避免秒级数字原地冻结失真
  if (ageSec < 60) {
    return locale === 'zh' ? '<1分前' : '<1m ago'
  }
  const ageMin = Math.floor(ageSec / 60)
  if (ageMin < 60) {
    return locale === 'zh' ? `${ageMin}分前` : `${ageMin}m ago`
  }
  const ageHour = Math.floor(ageMin / 60)
  if (ageHour < 48) {
    return locale === 'zh' ? `${ageHour}时前` : `${ageHour}h ago`
  }
  const ageDay = Math.floor(ageHour / 24)
  return locale === 'zh' ? `${ageDay}天前` : `${ageDay}d ago`
}

/** 将 ISO 时间格式化为本地 `HH:mm:ss`，供悬停提示提供精确绝对时刻，消除相对时间歧义。 */
export function formatClockHms(iso: string | undefined): string | undefined {
  if (!iso?.trim()) {
    return undefined
  }
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) {
    return undefined
  }
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export const PROXY_DELAY_AGE_TICK_MS = 30_000

export function formatProxyDelayTooltip(
  delay: number,
  sampledAtIso: string | undefined,
  nowMs: number = Date.now(),
  locale: 'zh' | 'en' = 'zh'
): string | undefined {
  if (delay === -1) {
    return undefined
  }
  const age = formatProxyDelaySampleAge(sampledAtIso, nowMs, locale)
  const clock = formatClockHms(sampledAtIso)
  if (!age) {
    return delay === 0
      ? locale === 'zh'
        ? '延迟测试超时'
        : 'Delay test timed out'
      : locale === 'zh'
        ? `节点延迟 ${delay}ms`
        : `Node delay ${delay}ms`
  }
  const when = clock ? `${clock}（${age}）` : age
  const delayLabel =
    delay === 0
      ? locale === 'zh'
        ? '超时'
        : 'Timeout'
      : locale === 'zh'
        ? `${delay}ms`
        : `${delay} ms`
  return locale === 'zh' ? `测试于 ${when} · ${delayLabel}` : `Tested ${when} · ${delayLabel}`
}

/** 「不稳定」状态的卡片副标：明确标出本次超时的时间，不以历史成功时间冒充当前测试时刻。 */
export function formatFlakyDelayCaption(
  failedAtIso: string | undefined,
  nowMs: number = Date.now()
): string | undefined {
  const age = formatProxyDelaySampleAge(failedAtIso, nowMs, 'zh')
  return age ? `${age}超时` : undefined
}

/** Cursor 专用组延迟探针超时的卡片副标：明确写出「探针超时」，避免与业务断连混淆。 */
export function formatCursorProbeTimeoutCaption(age: string | undefined): string {
  return age ? `${age}探针超时` : '探针超时'
}

/** 「不稳定」状态的悬停提示：同时给出最新超时时刻与上次成功时刻及延迟，彻底消除先后歧义。 */
export function formatFlakyDelayTooltip(
  lastSuccessDelay: number,
  lastSuccessAtIso: string | undefined,
  failedAtIso?: string | undefined,
  nowMs: number = Date.now()
): string {
  const failedAge = formatProxyDelaySampleAge(failedAtIso, nowMs, 'zh')
  const failedClock = formatClockHms(failedAtIso)
  const failedPart =
    failedClock && failedAge
      ? `最新测速超时（${failedClock} · ${failedAge}）`
      : failedAge
        ? `最新测速超时（${failedAge}）`
        : '最新测速超时'

  const successAge = formatProxyDelaySampleAge(lastSuccessAtIso, nowMs, 'zh')
  const successClock = formatClockHms(lastSuccessAtIso)
  const successWhen =
    successClock && successAge ? `${successClock} · ${successAge}` : (successAge ?? '上次')
  return `${failedPart} · 上次成功 ${successWhen}（${lastSuccessDelay}ms）`
}

export type ProxyTooltipStatusColor = 'default' | 'success' | 'warning' | 'danger'

/** 详情弹窗「状态」栏的唯一真值口径：严格与最新测速 verdict 对齐，绝不在顶部写超时时下方报绿色在线。 */
export function resolveProxyTooltipStatus(
  verdict: ProxyDelayVerdict,
  rawAlive: boolean | undefined
): { text: string; color: ProxyTooltipStatusColor } {
  switch (verdict.kind) {
    case 'ok':
      return { text: '在线', color: 'success' }
    case 'flaky':
      return { text: '不稳定（最新超时）', color: 'warning' }
    case 'failed':
      return { text: '离线（超时）', color: 'danger' }
    case 'untested':
      return rawAlive === false
        ? { text: '离线', color: 'danger' }
        : { text: '未测试', color: 'default' }
  }
}
