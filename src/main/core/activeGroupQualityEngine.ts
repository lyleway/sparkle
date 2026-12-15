// [INPUT] activeGroupQualityCore (POS: 地区组与专用组按需带宽守护纯决策层) ·
//         cursorProxyGroup::AGY_DEDICATED_GROUP_NAME (POS: Sparkle 分组名常量与判定谓词) ·
//         groupActivityCore::isGroupRecentlyActive (POS: 分组活动窗口判定) ·
//         sparkleNodeQualityCore::ADMISSION_KBPS/classifyIncumbent/isReviewDue/ThroughputReading (POS: 节点质量闸门纯决策层) ·
//         utils/bestEffortLog · utils/errorMessage
// [OUTPUT] createActiveGroupQualityGuard · ActiveGroupQualityGuardDeps · ActiveGroupQualityGuard
// [POS] 地区组与专用组按需带宽质量守护的状态与编排引擎（零 Electron / 控制器依赖，经 deps 注入可脱离内核单测）：
//       仅对近 15 分钟有真实路由日志或活动连接的活跃组触发检查（闲置/关闭的分组零探测）；
//       单队列串行执行防探测风暴，命中跨组健康缓存免下载 128 KiB，低速在位节点找到达标替代后切换并关闭该组旧连接。

import { bestEffortLog } from '../utils/bestEffortLog'
import { describeError } from '../utils/errorMessage'
import {
  advanceActiveGroupIncumbent,
  createInitialActiveGroupReview,
  extractActiveGuardedGroupsFromConnections,
  extractActiveGuardedGroupsFromLog,
  GROUP_ACTIVITY_DEBOUNCE_MS,
  GROUP_ACTIVITY_WINDOW_MS,
  GROUP_HEARTBEAT_INTERVAL_MS,
  isQualityGuardedGroup,
  isUserManualPin,
  planActiveGroupCandidates,
  walkActiveGroupReplacement,
  type ActiveGroupReviewState,
  type ActiveGroupSnapshot
} from './activeGroupQualityCore'
import { AGY_DEDICATED_GROUP_NAME } from './cursorProxyGroup'
import { isGroupRecentlyActive } from './groupActivityCore'
import {
  ADMISSION_KBPS,
  classifyIncumbent,
  isReviewDue,
  type ThroughputReading
} from './sparkleNodeQualityCore'

export interface ActiveGroupQualityGuardDeps {
  subscribeLogs: (listener: (log: ControllerLog) => void) => () => void
  loadConnections: () => Promise<ControllerConnections | undefined>
  loadGroups: () => Promise<ActiveGroupSnapshot[]>
  measure: (node: string, role: 'primary' | 'control') => Promise<ThroughputReading>
  loadSunk: () => Promise<ReadonlySet<string>>
  markSunk: (nodes: readonly string[]) => Promise<void>
  isRecentlyHealthy: (node: string, nowMs: number) => boolean
  rememberHealthy: (node: string, nowMs: number) => void
  forgetHealthy: (node: string) => void
  isManagedPin: (group: string, node: string) => boolean
  setManagedPin: (group: string, node: string) => void
  switchGroup: (group: string, node: string) => Promise<boolean>
  closeConnections: (node: string, group: string) => Promise<void>
  /** 仅用于 🎯 agy 专用：返回真实 agy 请求已放行过的节点名集合，防止冷启动切到未验证节点。 */
  loadAgyAllowedNodes: (nowMs: number) => Promise<ReadonlySet<string>>
  log: (line: string) => Promise<void>
  now: () => number
  scheduleTimeout: (task: () => void, delayMs: number) => () => void
  scheduleInterval: (task: () => void, intervalMs: number) => () => void
}

export interface ActiveGroupQualityGuard {
  start: () => void
  handleLog: (log: ControllerLog) => void
  checkGroupNow: (groupName: string) => Promise<void>
  runHeartbeatNow: () => Promise<void>
}

function isSelectType(type: string): boolean {
  const normalized = type.trim().toLowerCase()
  return normalized === 'select' || normalized === 'selector'
}

function describeReading(reading: ThroughputReading): string {
  if (reading.kind === 'measured') {
    return `${Math.round(reading.kbps)} KB/s`
  }
  return reading.kind === 'failed' ? 'no data' : 'unavailable'
}

export function createActiveGroupQualityGuard(
  deps: ActiveGroupQualityGuardDeps
): ActiveGroupQualityGuard {
  const writeLog = bestEffortLog(deps.log)
  const lastActivityAtMs = new Map<string, number>()
  const reviews = new Map<string, ActiveGroupReviewState>()
  const pendingTimers = new Map<string, () => void>()
  let queue: Promise<void> = Promise.resolve()
  let started = false

  function enqueue(task: () => Promise<void>): Promise<void> {
    queue = queue.then(task).catch(() => undefined)
    return queue
  }

  function scheduleCheck(groupName: string, delayMs: number): void {
    if (pendingTimers.has(groupName)) {
      return
    }
    const cancel = deps.scheduleTimeout(
      () => {
        pendingTimers.delete(groupName)
        void enqueue(() => evaluateGroup(groupName))
      },
      Math.max(0, delayMs)
    )
    pendingTimers.set(groupName, cancel)
  }

  function noteActivity(groupName: string, nowMs: number, triggerDebounce: boolean): void {
    const previouslyActive = isGroupRecentlyActive(
      lastActivityAtMs.get(groupName) ?? 0,
      nowMs,
      GROUP_ACTIVITY_WINDOW_MS
    )
    lastActivityAtMs.set(groupName, nowMs)
    if (!triggerDebounce) {
      return
    }
    const state = reviews.get(groupName)
    if (!previouslyActive || !state || isReviewDue(state.review, nowMs)) {
      scheduleCheck(groupName, GROUP_ACTIVITY_DEBOUNCE_MS)
    }
  }

  function handleLog(log: ControllerLog): void {
    const matched = extractActiveGuardedGroupsFromLog(log.payload ?? '')
    if (matched.length === 0) {
      return
    }
    const nowMs = deps.now()
    for (const groupName of matched) {
      noteActivity(groupName, nowMs, true)
    }
  }

  async function evaluateGroup(groupName: string): Promise<void> {
    const nowMs = deps.now()
    if (
      !isGroupRecentlyActive(lastActivityAtMs.get(groupName) ?? 0, nowMs, GROUP_ACTIVITY_WINDOW_MS)
    ) {
      return
    }

    let groups: ActiveGroupSnapshot[]
    try {
      groups = await deps.loadGroups()
    } catch {
      return
    }
    const group = groups.find((item) => item.name === groupName)
    if (!group || !isQualityGuardedGroup(group)) {
      reviews.delete(groupName)
      return
    }
    const incumbent = group.now?.trim()
    if (!incumbent || group.members.filter((m) => !m.isGroup).length <= 1) {
      return
    }
    if (isUserManualPin(group, deps.isManagedPin)) {
      return
    }

    let state = reviews.get(groupName)
    if (!state || state.review.node !== incumbent) {
      state = createInitialActiveGroupReview(incumbent, nowMs, false)
      reviews.set(groupName, state)
    }
    if (!isReviewDue(state.review, nowMs)) {
      return
    }

    // 跨分组健康缓存命中：最近 30 分钟刚被其它组证明高速，零探测直接续期。
    if (deps.isRecentlyHealthy(incumbent, nowMs)) {
      reviews.set(groupName, createInitialActiveGroupReview(incumbent, nowMs, true))
      return
    }

    const reading = await deps.measure(incumbent, 'primary')
    const measuredAtMs = deps.now()
    const health = classifyIncumbent(reading)
    if (reading.kind === 'measured' && reading.kbps >= ADMISSION_KBPS) {
      deps.rememberHealthy(incumbent, measuredAtMs)
    }
    const advanced = advanceActiveGroupIncumbent(state, health, measuredAtMs)
    reviews.set(groupName, advanced.state)

    if (!advanced.replace) {
      if (health === 'degraded') {
        const waitMs = Math.max(0, advanced.state.review.dueAtMs - measuredAtMs)
        scheduleCheck(groupName, waitMs)
        await writeLog(
          `[ActiveGroupQuality]: group=${groupName} ${incumbent} degraded (google ${describeReading(reading)}), awaiting confirmation\n`
        )
      }
      return
    }

    const sunk = await deps.loadSunk()
    const allowedNames =
      groupName === AGY_DEDICATED_GROUP_NAME
        ? await deps.loadAgyAllowedNodes(measuredAtMs)
        : undefined
    const candidates = planActiveGroupCandidates(group, sunk, measuredAtMs, allowedNames)
    if (candidates.length === 0) {
      reviews.set(groupName, createInitialActiveGroupReview(incumbent, measuredAtMs, true))
      return
    }

    const outcome = await walkActiveGroupReplacement(candidates, {
      measure: deps.measure,
      isRecentlyHealthy: (node) => deps.isRecentlyHealthy(node, deps.now()),
      isCancelled: () => false
    })
    if (outcome.kind !== 'passed') {
      reviews.set(groupName, createInitialActiveGroupReview(incumbent, measuredAtMs, true))
      await writeLog(
        `[ActiveGroupQuality]: group=${groupName} kept ${incumbent} (google ${describeReading(reading)}), no qualified replacement (${outcome.kind})\n`
      )
      return
    }

    // 切换前二次核对：遍历期间若用户手动固定或内核已切走，不覆盖。
    const latest = (await deps.loadGroups().catch(() => [])).find((item) => item.name === groupName)
    if (!latest || latest.now !== incumbent || isUserManualPin(latest, deps.isManagedPin)) {
      return
    }

    const switched = await deps.switchGroup(groupName, outcome.node)
    if (!switched) {
      return
    }

    const switchedAtMs = deps.now()
    if (!isSelectType(group.type)) {
      deps.setManagedPin(groupName, outcome.node)
    }
    if (outcome.kbps !== undefined && outcome.kbps >= ADMISSION_KBPS) {
      deps.rememberHealthy(outcome.node, switchedAtMs)
    }
    const toSink = [
      incumbent,
      ...outcome.rejected.filter((item) => item.degraded).map((item) => item.node)
    ]
    for (const bad of toSink) {
      deps.forgetHealthy(bad)
    }
    await deps.markSunk(toSink)
    reviews.set(groupName, createInitialActiveGroupReview(outcome.node, switchedAtMs, true))

    try {
      await deps.closeConnections(incumbent, groupName)
    } catch (error) {
      await writeLog(
        `[ActiveGroupQuality]: could not close connections of ${incumbent} via ${groupName}: ${describeError(error)}\n`
      )
    }

    await writeLog(
      `[ActiveGroupQuality]: replaced group=${groupName} ${incumbent} (google ${describeReading(reading)}) -> ${outcome.node} (${outcome.detail})\n`
    )
  }

  async function runHeartbeatNow(): Promise<void> {
    const connections = await deps.loadConnections().catch(() => undefined)
    const nowMs = deps.now()
    const activeFromConnections = extractActiveGuardedGroupsFromConnections(connections)
    for (const groupName of activeFromConnections) {
      noteActivity(groupName, nowMs, false)
    }

    for (const [groupName, activeAt] of lastActivityAtMs) {
      if (!isGroupRecentlyActive(activeAt, nowMs, GROUP_ACTIVITY_WINDOW_MS)) {
        lastActivityAtMs.delete(groupName)
        reviews.delete(groupName)
        continue
      }
      const state = reviews.get(groupName)
      if (!state || isReviewDue(state.review, nowMs)) {
        await enqueue(() => evaluateGroup(groupName))
      }
    }
  }

  return {
    handleLog,
    checkGroupNow: (groupName) => enqueue(() => evaluateGroup(groupName)),
    runHeartbeatNow,
    start: () => {
      if (started) {
        return
      }
      started = true
      deps.subscribeLogs(handleLog)
      deps.scheduleInterval(() => {
        void runHeartbeatNow()
      }, GROUP_HEARTBEAT_INTERVAL_MS)
    }
  }
}
