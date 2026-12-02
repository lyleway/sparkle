// [INPUT] dataDir()/sparkle-agy-state.json ·
//         sparkleAgyEvidenceCore::recentEvidenceRepairs (POS: agy 出口生产证据) ·
//         sparkleAgyProbeMethod::AGY_PROBE_METHOD (POS: 探测手段的唯一定义) ·
//         sparkleAgyReputation::AGY_REJECTION_MEMORY_MS/AgyRejectionMemory (POS: agy 节点被拒记忆)
// [OUTPUT] openAgyState · clearAgyRepairBackoff · markAgyPinTentative · confirmAgyPin · retainedExitNames · loadAgyRetainedExits · AgyState · AgyPin · AgyStateHandle · AgyPhase
// [POS] agy 巡检编排状态的唯一读写入口：pin 的上任时间与是否仍未经真实请求验证（存活守卫采纳的出口）、
// 上次复测与上次升级扫描时间、退避、超时累计、修复扫描的「已试」记录、生产证据修复的限速记录与节点被拒记忆都落盘。
// 为什么落盘：无头调度任务每次都是新进程，内存里的状态活不过一轮；状态一丢，退避失效、同一批坏节点被反复重试。
// 状态只是巡检的辅助记忆，不是真相：文件缺失、损坏或字段不合法都退回默认值，最坏结果是多做一轮探测，不会卡住巡检。
// 复测时间、阶段、退避、超时累计与「已试」都是某一种探测手段得出的：文件里记的手段与当前不同就全部作废、立刻用新手段重测
// （旧手段失效时空转出来的退避不能让修好的新手段白等）。被拒记忆与证据修复记录来自真实流量与明确的地区拒绝，与手段无关，保留。
// 被拒记忆落盘在 `rejections`（节点名键）；读入时也认字段 `flags`（节点指纹键 `名称|类型|服务器|端口`）：
// 去掉末 3 段还原节点名并入，同一节点取较近的时间，第一次提交把它改写成 `rejections`。时间戳都夹到当前时刻以内：
// 来自未来的时间戳（时钟回拨）否则会让记录超过保留时长仍不过期。

import { readFile, writeFile } from 'fs/promises'
import path from 'path'
import { dataDir } from '../utils/dirs'
import { recentEvidenceRepairs } from './sparkleAgyEvidenceCore'
import { AGY_PROBE_METHOD } from './sparkleAgyProbeMethod'
import { AGY_REJECTION_MEMORY_MS, type AgyRejectionMemory } from './sparkleAgyReputation'

const STATE_FILENAME = 'sparkle-agy-state.json'

/** 「已试」记录的保留时长：排序只看最近 15 分钟，更久的记录没有用处，不再带着它们。 */
const ATTEMPT_RETENTION_MS = 60 * 60 * 1000

export type AgyPhase = 'healthy' | 'repairing' | 'exhausted'

/** 当前钉住的节点与它上任的时间：生产证据只认上任之后的记录。 */
export interface AgyPin {
  name: string
  sinceMs: number
  /** 存活守卫采纳的出口：只确认过连得通，还没经过真实 agy 请求定性；定性（可用 / 被拒）后清除。 */
  tentative?: true
}

export interface AgyState {
  pin: AgyPin | null
  /** 上一次复测 pin 并处理完结论的时间：判定下一次复测何时到期。 */
  lastPinCheckMs: number
  /** 上一次首选地区升级扫描的时间（0 = 从未扫描）：判定下一次扫描何时到期。 */
  lastUpgradeScanMs: number
  /** 巡检所处阶段：只用来让「开始修复 / 恢复健康」这类日志每次状态变化只记一条。 */
  phase: AgyPhase
  /** 连续全灭的修复轮次：下一次修复间隔的倍数来源。 */
  emptyRounds: number
  /** 在此之前不做修复扫描；pin 就地复测不受它约束，否则节点坏了也发现不了。 */
  repairSkipUntilMs: number
  /** pin 复测连续超时的轮数。 */
  pinUnknownStreak: number
  /** 修复扫描的「本轮已试」记录（节点指纹 → 时间）：超时不会写探测缓存，必须单独记，否则下一轮重复同一批节点。 */
  attempts: Map<string, number>
  /** 节点被拒记忆（节点名 → 时间）：只有落盘，无头调度的每个新进程才记得住 24 小时前谁出过问题。 */
  rejections: AgyRejectionMemory
  /** 最近由生产证据触发的修复时间（限速用，见 canRepairOnEvidence）。 */
  evidenceRepairs: number[]
}

export interface AgyStateHandle {
  readonly state: AgyState
  /** 与读出时相比有变化才写盘；写盘失败向上抛，由调用方决定怎么记。 */
  commit: () => Promise<void>
}

interface SerializedAgyState {
  /** 得出下面这些探测衍生状态的手段（`AGY_PROBE_METHOD`）。 */
  probeMethod: string
  pin: AgyPin | null
  lastPinCheckMs: number
  lastUpgradeScanMs: number
  phase: AgyPhase
  emptyRounds: number
  repairSkipUntilMs: number
  pinUnknownStreak: number
  attempts: Record<string, number>
  rejections: Record<string, number>
  evidenceRepairs: number[]
}

const PHASES: readonly AgyPhase[] = ['healthy', 'repairing', 'exhausted']

function statePath(): string {
  return path.join(dataDir(), STATE_FILENAME)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function nonNegativeNumber(value: unknown): number {
  return isFiniteNumber(value) && value >= 0 ? value : 0
}

function parsePin(value: unknown): AgyPin | null {
  if (!isRecord(value)) {
    return null
  }
  const { name, sinceMs, tentative } = value
  return typeof name === 'string' && name !== '' && isFiniteNumber(sinceMs)
    ? { name, sinceMs, ...(tentative === true ? { tentative } : {}) }
    : null
}

/** 键 → 时间戳的映射：只留年龄不到 `retentionMs` 的合法记录，过期的在读出时就丢掉；来自未来的时间戳按当前时刻算。 */
function parseTimestamps(value: unknown, nowMs: number, retentionMs: number): Map<string, number> {
  const timestamps = new Map<string, number>()
  if (!isRecord(value)) {
    return timestamps
  }
  for (const [key, at] of Object.entries(value)) {
    if (isFiniteNumber(at) && nowMs - at < retentionMs) {
      timestamps.set(key, Math.min(at, nowMs))
    }
  }
  return timestamps
}

/** 节点指纹是 `名称|类型|服务器|端口`：去掉末 3 段还原节点名（名称自己可以含 `|`）。残缺的键还原不出名字，返回空串。 */
function nodeNameOfFingerprint(fingerprint: string): string {
  return fingerprint.split('|').slice(0, -3).join('|')
}

/** 被拒记忆：字段 `rejections`（节点名键）并上字段 `flags`（节点指纹键）还原出的记录，同一节点取较近的时间。 */
function parseRejections(source: Record<string, unknown>, nowMs: number): AgyRejectionMemory {
  const rejections = parseTimestamps(source.rejections, nowMs, AGY_REJECTION_MEMORY_MS)
  for (const [fingerprint, at] of parseTimestamps(source.flags, nowMs, AGY_REJECTION_MEMORY_MS)) {
    const nodeName = nodeNameOfFingerprint(fingerprint)
    if (nodeName !== '') {
      rejections.set(nodeName, Math.max(at, rejections.get(nodeName) ?? at))
    }
  }
  return rejections
}

/** 探测手段换了：旧手段得出的这些衍生状态对新手段不成立，作废后新手段下一拍就重测。 */
function forgetProbeDerivedState(state: AgyState): AgyState {
  return {
    ...state,
    lastPinCheckMs: 0,
    phase: 'healthy',
    emptyRounds: 0,
    repairSkipUntilMs: 0,
    pinUnknownStreak: 0,
    attempts: new Map()
  }
}

function isCurrentProbeMethod(raw: unknown): boolean {
  return isRecord(raw) && raw.probeMethod === AGY_PROBE_METHOD
}

function parseState(raw: unknown, nowMs: number): AgyState {
  const source = isRecord(raw) ? raw : {}
  const state: AgyState = {
    pin: parsePin(source.pin),
    lastPinCheckMs: nonNegativeNumber(source.lastPinCheckMs),
    lastUpgradeScanMs: nonNegativeNumber(source.lastUpgradeScanMs),
    phase: PHASES.find((phase) => phase === source.phase) ?? 'healthy',
    emptyRounds: nonNegativeNumber(source.emptyRounds),
    repairSkipUntilMs: nonNegativeNumber(source.repairSkipUntilMs),
    pinUnknownStreak: nonNegativeNumber(source.pinUnknownStreak),
    attempts: parseTimestamps(source.attempts, nowMs, ATTEMPT_RETENTION_MS),
    rejections: parseRejections(source, nowMs),
    evidenceRepairs: Array.isArray(source.evidenceRepairs)
      ? recentEvidenceRepairs(source.evidenceRepairs.filter(isFiniteNumber), nowMs)
      : []
  }
  return isCurrentProbeMethod(raw) ? state : forgetProbeDerivedState(state)
}

function serialize(state: AgyState): string {
  const document: SerializedAgyState = {
    probeMethod: AGY_PROBE_METHOD,
    pin: state.pin,
    lastPinCheckMs: state.lastPinCheckMs,
    lastUpgradeScanMs: state.lastUpgradeScanMs,
    phase: state.phase,
    emptyRounds: state.emptyRounds,
    repairSkipUntilMs: state.repairSkipUntilMs,
    pinUnknownStreak: state.pinUnknownStreak,
    attempts: Object.fromEntries(state.attempts),
    rejections: Object.fromEntries(state.rejections),
    evidenceRepairs: state.evidenceRepairs
  }
  return JSON.stringify(document)
}

/** pin 回到可用 / 修复成功：全灭退避与超时累计都属于旧 pin，作废后下一次出问题从第 1 轮重新计。 */
export function clearAgyRepairBackoff(state: AgyState): void {
  state.emptyRounds = 0
  state.repairSkipUntilMs = 0
  state.pinUnknownStreak = 0
}

/** 存活守卫刚采纳了当前 pin：在真实 agy 请求定性它之前，它只是「连得通」的出口。 */
export function markAgyPinTentative(state: AgyState): void {
  if (state.pin) {
    state.pin.tentative = true
  }
}

/** 真实 agy 请求给了定论（可用或被拒）：pin 不再是未经验证的出口。 */
export function confirmAgyPin(state: AgyState): void {
  if (state.pin) {
    delete state.pin.tentative
  }
}

/**
 * provider 必须留住的出口：已采纳却未经验证的 pin。它不在「已验证可用」的池里，
 * provider 一旦按池重建，组就会从它身上被挤走，守卫刚做的切换白做。
 */
export function retainedExitNames(state: AgyState): string[] {
  return state.pin?.tentative ? [state.pin.name] : []
}

/** 供不经过巡检轮次的 provider 生成流水线读取：只读，不落盘。 */
export async function loadAgyRetainedExits(): Promise<string[]> {
  return retainedExitNames((await openAgyState()).state)
}

async function readRaw(): Promise<unknown> {
  try {
    return JSON.parse(await readFile(statePath(), 'utf8'))
  } catch {
    return undefined
  }
}

/** 文件里有读出时要改写的内容：探测手段对不上（已重置）、或还是旧字段 `flags`（已转成 `rejections`）。 */
function needsRewrite(raw: unknown): boolean {
  return isRecord(raw) && (!isCurrentProbeMethod(raw) || 'flags' in raw)
}

export async function openAgyState(nowMs: number = Date.now()): Promise<AgyStateHandle> {
  const raw = await readRaw()
  const state = parseState(raw, nowMs)
  // 读出时改写过的文件：必须让第一次提交把结果写回去，否则每次读出都重置 / 转换一遍，复测永远「到期」。
  // 文件缺失或损坏时没有旧内容要改写，默认值与读出结果相同，不为它白写一次盘。
  let persisted: string | undefined = needsRewrite(raw) ? undefined : serialize(state)
  return {
    state,
    commit: async () => {
      const current = serialize(state)
      if (current === persisted) {
        return
      }
      await writeFile(statePath(), current, 'utf8')
      persisted = current
    }
  }
}
