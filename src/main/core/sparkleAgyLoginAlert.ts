// [INPUT] sparkleAgyProbeCore::AGY_PIN_CHECK_INTERVAL_MS (POS: agy 巡检状态机) ·
//         utils/errorMessage::describeError (POS: 失败路径上的异常文本化) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] AgyLoginNotice · AgyLoginNotifier · setAgyLoginNotifier · reportProbeLoginLost · reportProbeLoginWorking
// [POS] agy 探测登录丢失的提醒：登录不可用时探测整轮中止，WARN 只写在日志里没人会翻，所以常驻进程里再弹一次系统通知。
// 每一段「登录不可用」只提醒一次；有一次探测拿到可用 / 地区被拒的结论（证明登录是通的）就收回这条提醒并重新计。
// 状态只存内存，常驻进程重启后仍不可用会再提醒一次。通知通道由常驻进程注入（通知依赖 electron）；没注入时什么也不做、
// 只剩 WARN 日志：无头调度进程每次都是新进程、撑不过一段，注入了就会每个复测周期弹一次。

import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { AGY_PIN_CHECK_INTERVAL_MS } from './sparkleAgyProbeCore'

export interface AgyLoginNotice {
  id: string
  title: string
  body: string
}

/** 通知通道：弹出一条提醒；收回同一个 id 的提醒（包括还排着队没弹出的）。 */
export interface AgyLoginNotifier {
  show: (notice: AgyLoginNotice) => Promise<void>
  dismiss: (id: string) => void
}

/** 同一个 id：下一段的提醒顶替还留在屏幕上的上一条，恢复时按它收回。 */
const NOTICE_ID = 'agy-probe-login'
/** 通知会停留在锁屏与通知中心：原因只取开头一段，细节留在日志里。 */
const NOTICE_REASON_MAX_CHARS = 160
/** 原因里会带探测账号的邮箱，通知里不展示：先遮住再截断，截断才不会留下半个地址。 */
const EMAIL_IN_TEXT = /[^\s@:/\\]+@[^\s@:/\\]+\.[^\s@:/\\]+/g

let notifier: AgyLoginNotifier | undefined
/** 当前这段「登录不可用」是否已经提醒过。 */
let noticed = false

export function setAgyLoginNotifier(next: AgyLoginNotifier | undefined): void {
  notifier = next
}

function buildNotice(reason: string): AgyLoginNotice {
  const masked = reason.replace(EMAIL_IN_TEXT, '***')
  const brief =
    masked.length > NOTICE_REASON_MAX_CHARS
      ? `${masked.slice(0, NOTICE_REASON_MAX_CHARS)}…`
      : masked
  const minutes = Math.round(AGY_PIN_CHECK_INTERVAL_MS / 60_000)
  return {
    id: NOTICE_ID,
    title: 'agy 探测已暂停',
    body: `探测用的 agy 登录不可用，节点出问题时不会自动切换：${brief}。修好后下一轮复测（约 ${minutes} 分钟内）自动恢复。`
  }
}

/** 提醒只是探测的附带功能：它出错只记日志，不能影响探测。 */
function logNoticeFailure(action: 'show' | 'dismiss', error: unknown): void {
  void appendAppLog(
    `[SparkleAgyProbe]: login notice ${action} failed, ${describeError(error)}\n`
  ).catch(() => undefined)
}

/** 探测发现登录不可用：这一段还没提醒过就提醒一次。不等通知落地（通知挂住不能拖住探测）。 */
export function reportProbeLoginLost(reason: string): void {
  const channel = notifier
  if (!channel || noticed) {
    return
  }
  noticed = true
  void (async () => {
    try {
      await channel.show(buildNotice(reason))
    } catch (error) {
      logNoticeFailure('show', error)
    }
  })()
}

/** 一次探测拿到了可用 / 地区被拒的结论，登录是通的：收回这一段的提醒，下一段「登录不可用」重新提醒。 */
export function reportProbeLoginWorking(): void {
  if (!noticed) {
    return
  }
  noticed = false
  try {
    notifier?.dismiss(NOTICE_ID)
  } catch (error) {
    logNoticeFailure('dismiss', error)
  }
}
