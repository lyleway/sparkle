// [INPUT] （无依赖：纯字符串）
// [OUTPUT] AGY_GUARD_CAUSES · AGY_ADMISSION_BASES · AgyGuardCause · AgyAdmissionBasis · AgyPinChangeLog · formatGuardSwitchLog · formatRepairLog · formatUpgradeLog · formatGuardWarnLog · parsePinChangeLog · parseGuardWarnLog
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

/**
 * 守卫采纳新出口的依据：已被真实 agy 请求放行过（`proven`，采纳后马上复测）、采纳前刚用真实请求验证通过（`verified`）、
 * 验证手段不可用或没有出结论时只凭连得通硬换（`last-resort`，采纳后马上复测）。事后验收靠它认出「没有依据的落点」。
 */
export const AGY_ADMISSION_BASES = ['proven', 'verified', 'last-resort'] as const
export type AgyAdmissionBasis = (typeof AGY_ADMISSION_BASES)[number]

/** 守卫换出口带着原因与采纳依据；修复与首选地区升级都是实测之后才换的，没有这两样。 */
export type AgyPinChangeLog =
  | { source: 'guard'; from: string; to: string; cause: AgyGuardCause; basis: AgyAdmissionBasis }
  | { source: 'repair' | 'upgrade'; from: string; to: string }

/** 采纳前已经用真实请求验证过的，不再有「接着复测」这一步。 */
const GUARD_SWITCH_NEXT: Record<AgyAdmissionBasis, string> = {
  proven: 'real agy check next',
  verified: 'verified by real agy request',
  'last-resort': 'real agy check next'
}

export const formatGuardSwitchLog = (
  from: string,
  cause: AgyGuardCause,
  to: string,
  tested: number,
  basis: AgyAdmissionBasis
): string =>
  `[SparkleAgyLiveness]: pin ${from} ${cause}, switched to ${to} (tested ${tested}, ${basis}); ${GUARD_SWITCH_NEXT[basis]}\n`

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

/** 守卫看到了问题却没能换出口（没有连得通的候选、连得通的候选都没通过真实请求验证、被限速拦住、订阅中途换了、切换没落地）。 */
export const formatGuardWarnLog = (detail: string): string =>
  `[SparkleAgyLiveness]: WARN ${detail}\n`

// 行尾那句只是写给人看的下一步说明（由依据决定），读的一方认结构：原因、前后节点与依据。
const GUARD_SWITCH = new RegExp(
  String.raw`^\[SparkleAgyLiveness\]: pin (.+?) (${AGY_GUARD_CAUSES.join('|')}), switched to (.+?) \(tested \d+, (${AGY_ADMISSION_BASES.join('|')})\); [^\n]+\n?$`
)
const REPAIR =
  /^\[SparkleAgyProbe\]: repaired pin (.+?) -> (.+?) probed=\d+ usable=\d+ pool=\d+\n?$/
const UPGRADE = /^\[SparkleAgyProbe\]: upgraded pin (.+?) -> (.+?) probed=\d+ pool=\d+\n?$/
const GUARD_WARN = /^\[SparkleAgyLiveness\]: WARN (.+?)\n?$/

/** 一行（不含时间戳）是不是一次出口换节点；不是就返回 undefined。 */
export function parsePinChangeLog(line: string): AgyPinChangeLog | undefined {
  const switched = GUARD_SWITCH.exec(line)
  if (switched) {
    // 正则的原因与依据分支由 AGY_GUARD_CAUSES / AGY_ADMISSION_BASES 生成，匹配到的一定是其中之一。
    return {
      source: 'guard',
      from: switched[1],
      cause: switched[2] as AgyGuardCause,
      to: switched[3],
      basis: switched[4] as AgyAdmissionBasis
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
