// [INPUT] sparkleAgyProbeCore::AGY_PIN_CHECK_INTERVAL_MS (POS: agy 巡检状态机) ·
//         utils/errorMessage::describeError (POS: 失败路径上的异常文本化) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] AgyProbeNotice · AgyProbeNotifier · setAgyProbeNotifier · reportProbeLoginLost · reportProbeAccountIneligible · reportProbeBlind · reportProbeWorking
// [POS] agy 探测不可用的提醒：探测手段不可用时探测整轮中止，WARN 只写在日志里没人会翻，所以常驻进程里再弹一次系统通知。
// 三种原因各自成段、各提醒一次：登录不可用（修好登录即可）、探测账号被 Google 拒绝使用（要先在 Agy 管家里验证）、
// 探测手段失效（官方 CLI 不再接受探测的调用方式，需要更新 Sparkle）。
// 有一次探测拿到可用 / 地区被拒的结论（登录是通的、账号能用、手段也是通的）就收回全部提醒并重新计。
// 状态只存内存，常驻进程重启后仍不可用会再提醒一次。通知通道由常驻进程注入（通知依赖 electron）；没注入时什么也不做、
// 只剩 WARN 日志：无头调度进程每次都是新进程、撑不过一段，注入了就会每个复测周期弹一次。

import { describeError } from '../utils/errorMessage'
import { appendAppLog } from '../utils/log'
import { AGY_PIN_CHECK_INTERVAL_MS } from './sparkleAgyProbeCore'

export interface AgyProbeNotice {
  id: string
  title: string
  body: string
}

/** 通知通道：弹出一条提醒；收回同一个 id 的提醒（包括还排着队没弹出的）。 */
export interface AgyProbeNotifier {
  show: (notice: AgyProbeNotice) => Promise<void>
  dismiss: (id: string) => void
}

type NoticeKind = 'login' | 'account' | 'blind'

/** 同一种原因同一个 id：下一段的提醒顶替还留在屏幕上的上一条，恢复时按它收回。 */
const NOTICE_IDS: Readonly<Record<NoticeKind, string>> = {
  login: 'agy-probe-login',
  account: 'agy-probe-account',
  blind: 'agy-probe-blind'
}
/** 通知会停留在锁屏与通知中心：原因只取开头一段，细节留在日志里。 */
const NOTICE_REASON_MAX_CHARS = 160
/** 原因里会带探测账号的邮箱，通知里不展示：先遮住再截断，截断才不会留下半个地址。 */
const EMAIL_IN_TEXT = /[^\s@:/\\]+@[^\s@:/\\]+\.[^\s@:/\\]+/g

let notifier: AgyProbeNotifier | undefined
/** 当前哪些原因已经提醒过。 */
const noticed = new Set<NoticeKind>()

export function setAgyProbeNotifier(next: AgyProbeNotifier | undefined): void {
  notifier = next
}

const recheckMinutes = (): number => Math.round(AGY_PIN_CHECK_INTERVAL_MS / 60_000)

function buildLoginNotice(reason: string): AgyProbeNotice {
  const masked = reason.replace(EMAIL_IN_TEXT, '***')
  const brief =
    masked.length > NOTICE_REASON_MAX_CHARS
      ? `${masked.slice(0, NOTICE_REASON_MAX_CHARS)}…`
      : masked
  return {
    id: NOTICE_IDS.login,
    title: 'agy 探测已暂停',
    body: `探测用的 agy 登录不可用，节点出问题时不会自动切换：${brief}。修好后下一轮复测（约 ${recheckMinutes()} 分钟内）自动恢复。`
  }
}

/** 通知里不放技术原文也不带邮箱：账号在 Agy 管家里处理，细节写在日志里。 */
function buildAccountNotice(): AgyProbeNotice {
  return {
    id: NOTICE_IDS.account,
    title: 'agy 探测账号需要处理',
    body: `探测用的 agy 账号暂时不能使用，节点出问题时不会自动切换。请打开 Agy 管家的账号管理查看，需要验证时点「去验证」。处理后下一轮复测（约 ${recheckMinutes()} 分钟内）自动恢复。`
  }
}

/** 通知里不放技术原文：具体是 CLI 的哪句话写在日志里。 */
function buildBlindNotice(): AgyProbeNotice {
  return {
    id: NOTICE_IDS.blind,
    title: 'agy 自检已暂停',
    body: `官方 agy 命令行升级后，Sparkle 的自检方式已不适用，节点出问题时不会自动切换，请更新 Sparkle。更新后下一轮复测（约 ${recheckMinutes()} 分钟内）自动恢复。`
  }
}

/** 提醒只是探测的附带功能：它出错只记日志，不能影响探测。 */
function logNoticeFailure(action: 'show' | 'dismiss', error: unknown): void {
  void appendAppLog(
    `[SparkleAgyProbe]: probe notice ${action} failed, ${describeError(error)}\n`
  ).catch(() => undefined)
}

/** 这一段还没提醒过这个原因就提醒一次。不等通知落地（通知挂住不能拖住探测）。 */
function announce(kind: NoticeKind, notice: () => AgyProbeNotice): void {
  const channel = notifier
  if (!channel || noticed.has(kind)) {
    return
  }
  noticed.add(kind)
  void (async () => {
    try {
      await channel.show(notice())
    } catch (error) {
      logNoticeFailure('show', error)
    }
  })()
}

/** 探测发现登录不可用。 */
export function reportProbeLoginLost(reason: string): void {
  announce('login', () => buildLoginNotice(reason))
}

/** 探测发现候选账号都被 Google 拒绝使用（要先验证）。 */
export function reportProbeAccountIneligible(): void {
  announce('account', buildAccountNotice)
}

/** 探测发现手段失效：官方 CLI 拒绝了探测的调用方式。 */
export function reportProbeBlind(): void {
  announce('blind', buildBlindNotice)
}

/** 一次探测拿到了可用 / 地区被拒的结论，登录与手段都是通的：收回这一段的全部提醒，下一段重新提醒。 */
export function reportProbeWorking(): void {
  if (noticed.size === 0) {
    return
  }
  const kinds = [...noticed]
  noticed.clear()
  for (const kind of kinds) {
    try {
      notifier?.dismiss(NOTICE_IDS[kind])
    } catch (error) {
      logNoticeFailure('dismiss', error)
    }
  }
}
