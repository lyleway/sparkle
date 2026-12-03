// [INPUT] （无依赖：纯字符串）
// [OUTPUT] AGY_GUARD_CAUSES · AgyGuardCause · AgyPinChangeLog · formatGuardSwitchLog · formatRepairLog · formatUpgradeLog · formatGuardWarnLog · parsePinChangeLog · parseGuardWarnLog
// [POS] agy 出口换节点与守卫告警的日志行：写与读同源。事后验收（`scripts/agyHealthCore`）要从应用日志里认出「出口什么时候被换掉」，
// 写日志的人（存活守卫、修复扫描、首选地区升级）一改文案，读的一方就会悄悄认不出——所以文案只在这里定义一次，
// 三处调用方用 `format*` 写，验收用 `parse*` 读，`sparkleAgyLogLines.test.ts` 逐一验证写出来的行读得回来。
// 日志行的时间戳前缀由日志工具统一加，这里的行都不含它；`parse*` 接受带或不带结尾换行的行。

/** 存活守卫换出口的原因：卡死（真实请求在握手 / 传输阶段失败）、失联（拨测不通）、降级（拨号失败成片）。 */
export const AGY_GUARD_CAUSES = [
  'stalling real requests',
  'unreachable',
  'failing real traffic'
] as const
export type AgyGuardCause = (typeof AGY_GUARD_CAUSES)[number]

export interface AgyPinChangeLog {
  source: 'guard' | 'repair' | 'upgrade'
  from: string
  to: string
  /** 只有守卫换出口才有原因。 */
  cause?: AgyGuardCause
}

export const formatGuardSwitchLog = (
  from: string,
  cause: AgyGuardCause,
  to: string,
  tested: number
): string =>
  `[SparkleAgyLiveness]: pin ${from} ${cause}, switched to ${to} (tested ${tested}); real agy check next\n`

export const formatRepairLog = (
  from: string,
  to: string,
  scan: { probed: number; usable: number; pool: number }
): string =>
  `[SparkleAgyProbe]: repaired pin ${from} -> ${to} probed=${scan.probed} usable=${scan.usable} pool=${scan.pool}\n`

export const formatUpgradeLog = (
  from: string,
  to: string,
  scan: { probed: number; pool: number }
): string =>
  `[SparkleAgyProbe]: upgraded pin ${from} -> ${to} probed=${scan.probed} pool=${scan.pool}\n`

/** 守卫看到了问题却没能换出口（没有连得通的候选、被限速拦住、订阅中途换了、切换没落地）。 */
export const formatGuardWarnLog = (detail: string): string =>
  `[SparkleAgyLiveness]: WARN ${detail}\n`

const GUARD_SWITCH = new RegExp(
  String.raw`^\[SparkleAgyLiveness\]: pin (.+?) (${AGY_GUARD_CAUSES.join('|')}), switched to (.+?) \(tested \d+\); real agy check next\n?$`
)
const REPAIR =
  /^\[SparkleAgyProbe\]: repaired pin (.+?) -> (.+?) probed=\d+ usable=\d+ pool=\d+\n?$/
const UPGRADE = /^\[SparkleAgyProbe\]: upgraded pin (.+?) -> (.+?) probed=\d+ pool=\d+\n?$/
const GUARD_WARN = /^\[SparkleAgyLiveness\]: WARN (.+?)\n?$/

/** 一行（不含时间戳）是不是一次出口换节点；不是就返回 undefined。 */
export function parsePinChangeLog(line: string): AgyPinChangeLog | undefined {
  const switched = GUARD_SWITCH.exec(line)
  if (switched) {
    // 正则的原因分支由 AGY_GUARD_CAUSES 生成，匹配到的一定是其中之一。
    return {
      source: 'guard',
      from: switched[1],
      cause: switched[2] as AgyGuardCause,
      to: switched[3]
    }
  }
  const repaired = REPAIR.exec(line)
  if (repaired) {
    return { source: 'repair', from: repaired[1], to: repaired[2] }
  }
  const upgraded = UPGRADE.exec(line)
  return upgraded ? { source: 'upgrade', from: upgraded[1], to: upgraded[2] } : undefined
}

/** 一行（不含时间戳）是不是守卫没能换出口的告警；是就返回告警正文。 */
export function parseGuardWarnLog(line: string): string | undefined {
  return GUARD_WARN.exec(line)?.[1].trim()
}
