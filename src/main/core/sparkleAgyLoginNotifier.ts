// [INPUT] utils/notification::showNotification/dismissNotification (POS: 应用通知) ·
//         sparkleAgyLoginAlert::setAgyLoginNotifier (POS: agy 探测登录丢失的提醒)
// [OUTPUT] installAgyLoginNotifier
// [POS] agy 探测登录丢失的通知接线：把提醒接到应用通知，只在常驻 GUI 进程的启动编排里调用。
// 通知依赖 electron，所以与提醒逻辑分开；无头调度进程不调用它，登录丢失只写 WARN 日志。

import { dismissNotification, showNotification } from '../utils/notification'
import { setAgyLoginNotifier } from './sparkleAgyLoginAlert'

export function installAgyLoginNotifier(): void {
  setAgyLoginNotifier({
    show: (notice) => showNotification({ ...notice, variant: 'warning' }),
    dismiss: dismissNotification
  })
}
