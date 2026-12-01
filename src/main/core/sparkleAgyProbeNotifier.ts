// [INPUT] utils/notification::showNotification/dismissNotification (POS: 应用通知) ·
//         sparkleAgyProbeAlert::setAgyProbeNotifier (POS: agy 探测不可用的提醒)
// [OUTPUT] installAgyProbeNotifier
// [POS] agy 探测不可用的通知接线：把提醒接到应用通知，只在常驻 GUI 进程的启动编排里调用。
// 通知依赖 electron，所以与提醒逻辑分开；无头调度进程不调用它，探测不可用只写 WARN 日志。

import { dismissNotification, showNotification } from '../utils/notification'
import { setAgyProbeNotifier } from './sparkleAgyProbeAlert'

export function installAgyProbeNotifier(): void {
  setAgyProbeNotifier({
    show: (notice) => showNotification({ ...notice, variant: 'warning' }),
    dismiss: dismissNotification
  })
}
