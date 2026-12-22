// [INPUT] @renderer/utils/cursor-proxy-groups（POS: 探测地址显示名解析） · @renderer/utils/proxy-delay-sample-age（POS: 详情弹窗状态栏唯一真值判定） ·
//         @sparkle-core/proxyDelayVerdictCore（POS: 延迟与跨探测地址判定） · @sparkle-core/proxyProbeHistoryCore（POS: 节点探测样本唯一取数口径） ·
//         @sparkle-core/proxyTransportCore（POS: 节点底层传输协议 TCP/UDP 判定） · ./cursor-node-loss-section（POS: Cursor 专用组近 72h 实损时间线分区）
// [OUTPUT] ProxyDetailTooltip: 节点悬停详情浮窗（完整节点名、协议与底层传输层、测速柱图、跨探测地址表现、状态栏与 Cursor 72h 实损分区）
// [POS] 代理页节点卡片的 Portal 悬停详情浮层：展示 mihomo 探测柱图与能力标签，并对三组 Cursor 专用组叶节点追加 `Cursor 72h 实损` 分区。
import { Chip, Separator, Surface } from '@heroui-v3/react'
import { formatDelayTestUrlDisplay } from '@renderer/utils/cursor-proxy-groups'
import { resolveProxyTooltipStatus } from '@renderer/utils/proxy-delay-sample-age'
import {
  judgeOtherProbeUrls,
  judgeProxyDelay,
  type OtherProbeVerdict,
  type ProxyDelayVerdict
} from '@sparkle-core/proxyDelayVerdictCore'
import { resolveProbeRecord } from '@sparkle-core/proxyProbeHistoryCore'
import { resolveProxyTransport } from '@sparkle-core/proxyTransportCore'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import CursorNodeLossSection from './cursor-node-loss-section'

interface Props {
  proxy: ControllerProxiesDetail | ControllerGroupDetail
  /** 该组实际使用的探测地址：柱图与状态只取这个地址上的样本。 */
  probeUrl: string
  anchorEl: HTMLElement | null
  visible: boolean
  /** Cursor 专用组叶节点专属：undefined = 非 Cursor 组；null = Cursor 组但暂无台账记录。 */
  cursorNodeLoss?: CursorPoolNodeLossSummary | null
}

const TOOLTIP_WIDTH = 264
const SPARK_W = 216
const BAR_H = 28
const LABEL_H = 14
const CHART_H = BAR_H + LABEL_H

const isGroupProxy = (
  p: ControllerProxiesDetail | ControllerGroupDetail
): p is ControllerGroupDetail => 'now' in p

type DelayColor = 'default' | 'accent' | 'success' | 'warning' | 'danger'

function getDelayChipColor(delay: number): DelayColor {
  if (delay === -1) return 'default'
  if (delay === 0) return 'danger'
  if (delay < 500) return 'success'
  return 'warning'
}

function getDelayLabel(delay: number): string {
  if (delay === -1) return '?'
  if (delay === 0) return '×'
  if (delay >= 1000) return '>1s'
  return String(delay)
}

function describeVerdict(verdict: ProxyDelayVerdict): { text: string; color: DelayColor } {
  switch (verdict.kind) {
    case 'ok':
      return { text: `${verdict.delay}ms`, color: getDelayChipColor(verdict.delay) }
    case 'flaky':
      // 本次已失败：当前状态如实写「超时」，历史成功值明确标注为「上次成功」，不与当前状态混淆
      return { text: `超时 · 上次成功 ${verdict.delay}ms`, color: 'warning' }
    case 'failed':
      return { text: '超时', color: 'danger' }
    case 'untested':
      return { text: '未测试', color: 'default' }
  }
}

function getDelaySvgColor(delay: number): string {
  if (delay === -1) return 'var(--color-default)'
  if (delay === 0) return 'var(--color-danger)'
  if (delay < 500) return 'var(--color-success)'
  return 'var(--color-warning)'
}

const ProxyDetailTooltip: React.FC<Props> = ({
  proxy,
  probeUrl,
  anchorEl,
  visible,
  cursorNodeLoss
}) => {
  const [pos, setPos] = useState<{ top: number; left: number; side: 'left' | 'right' } | null>(null)
  const [finalTop, setFinalTop] = useState<number | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!anchorEl || !visible) {
      setPos(null)
      setFinalTop(null)
      return
    }
    const rect = anchorEl.getBoundingClientRect()
    const vw = window.innerWidth
    const side: 'right' | 'left' = rect.right + TOOLTIP_WIDTH + 14 <= vw ? 'right' : 'left'
    const left = side === 'right' ? rect.right + 6 : rect.left - TOOLTIP_WIDTH - 6
    setPos({ top: rect.top, left, side })
    setFinalTop(null)
  }, [anchorEl, visible])

  useLayoutEffect(() => {
    if (!pos || !panelRef.current || !anchorEl) return
    const vh = window.innerHeight
    const h = panelRef.current.offsetHeight
    const clamped = Math.min(pos.top, vh - h - 8)
    setFinalTop(Math.max(8, clamped))
  }, [pos, anchorEl, cursorNodeLoss])

  if (!visible || !pos || !anchorEl) return null

  const isPositioned = finalTop !== null
  const displayTop = finalTop ?? pos.top
  const { side } = pos

  const anchorRect = anchorEl.getBoundingClientRect()
  const anchorMidRelative = anchorRect.top + anchorRect.height / 2 - displayTop
  const tooltipH = panelRef.current?.offsetHeight ?? 120
  const arrowTop = Math.max(10, Math.min(anchorMidRelative - 6, tooltipH - 22))

  const probeRecord = resolveProbeRecord(proxy, probeUrl)
  const history = probeRecord.history.slice(-8)
  const isGroup = isGroupProxy(proxy)
  const transport = isGroup ? undefined : resolveProxyTransport(proxy.type)
  const verdict: ProxyDelayVerdict = isGroup
    ? { kind: 'untested' }
    : judgeProxyDelay(probeRecord.history)
  const headerChip = describeVerdict(verdict)
  const otherProbes: OtherProbeVerdict[] = isGroup ? [] : judgeOtherProbeUrls(proxy, probeUrl)
  const statusChip = isGroup
    ? undefined
    : resolveProxyTooltipStatus(verdict, probeRecord.alive ?? proxy.alive)
  const validDelays = history.filter((h) => h.delay > 0).map((h) => h.delay)
  const maxDelay = validDelays.length > 0 ? Math.max(...validDelays) : 500

  const group = isGroupProxy(proxy) ? proxy : null

  const n = history.length
  const barWidth = Math.min(10, n > 0 ? (SPARK_W - 8) / n - 2 : 10)

  const arrowBorderColor = 'var(--color-separator)'
  const arrowFillColor = 'var(--color-surface-secondary)'

  return createPortal(
    <div
      className="fixed pointer-events-none"
      style={{
        top: displayTop,
        left: pos.left,
        zIndex: 9999,
        width: TOOLTIP_WIDTH,
        visibility: isPositioned ? 'visible' : 'hidden',
        transformOrigin: side === 'right' ? 'left center' : 'right center',
        animation: isPositioned
          ? `proxy-tooltip-in-${side} 0.18s cubic-bezier(0.16,1,0.3,1) both`
          : 'none'
      }}
    >
      <div
        className="absolute"
        style={{
          top: arrowTop,
          [side === 'right' ? 'left' : 'right']: -7,
          width: 0,
          height: 0,
          borderTop: '7px solid transparent',
          borderBottom: '7px solid transparent',
          ...(side === 'right'
            ? { borderRight: `7px solid ${arrowBorderColor}` }
            : { borderLeft: `7px solid ${arrowBorderColor}` })
        }}
      />
      <div
        className="absolute"
        style={{
          top: arrowTop + 1,
          [side === 'right' ? 'left' : 'right']: -5,
          width: 0,
          height: 0,
          zIndex: 1,
          borderTop: '6px solid transparent',
          borderBottom: '6px solid transparent',
          ...(side === 'right'
            ? { borderRight: `6px solid ${arrowFillColor}` }
            : { borderLeft: `6px solid ${arrowFillColor}` })
        }}
      />

      <Surface
        ref={panelRef}
        variant="secondary"
        className="relative z-1 overflow-hidden rounded-lg shadow-overlay border border-separator/30"
      >
        <div className="flex items-start justify-between gap-2 px-3 pt-2.5 pb-2">
          <span
            className="text-xs font-semibold flag-emoji break-words [overflow-wrap:anywhere] flex-1 leading-snug"
            title={proxy.name}
          >
            {proxy.name}
          </span>
          <Chip color={headerChip.color} variant="soft" size="sm" className="shrink-0">
            {headerChip.text}
          </Chip>
        </div>

        <Separator variant="tertiary" />

        <div className="px-3 py-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1.5 items-center">
          <span className="text-[10px] text-muted">类型</span>
          <Chip className="justify-self-end" variant="soft" size="sm">
            {proxy.type}
          </Chip>

          {transport && (
            <>
              <span className="text-[10px] text-muted">传输</span>
              <Chip
                className="justify-self-end"
                color={transport === 'udp' ? 'warning' : 'accent'}
                variant="soft"
                size="sm"
              >
                {transport === 'udp' ? 'UDP' : 'TCP'}
              </Chip>
            </>
          )}

          <span className="text-[10px] text-muted">探测</span>
          <Chip className="justify-self-end" variant="soft" size="sm">
            {formatDelayTestUrlDisplay(probeUrl)}
          </Chip>

          {otherProbes.map(({ url, verdict: otherVerdict }) => {
            const { text, color } = describeVerdict(otherVerdict)
            return (
              <React.Fragment key={url}>
                <span className="text-[10px] text-muted truncate" title={url}>
                  {formatDelayTestUrlDisplay(url)}
                </span>
                <Chip className="justify-self-end" color={color} variant="soft" size="sm">
                  {text}
                </Chip>
              </React.Fragment>
            )
          })}

          {statusChip && (
            <>
              <span className="text-[10px] text-muted">状态</span>
              <Chip className="justify-self-end" color={statusChip.color} variant="soft" size="sm">
                {statusChip.text}
              </Chip>
            </>
          )}

          {proxy.udp !== undefined && (
            <>
              <span className="text-[10px] text-muted">UDP 转发</span>
              <Chip
                className="justify-self-end"
                color={proxy.udp ? 'success' : 'danger'}
                variant="soft"
                size="sm"
              >
                {proxy.udp ? '开启' : '关闭'}
              </Chip>
            </>
          )}
          {proxy.tfo !== undefined && (
            <>
              <span className="text-[10px] text-muted">TFO</span>
              <Chip
                className="justify-self-end"
                color={proxy.tfo ? 'success' : 'danger'}
                variant="soft"
                size="sm"
              >
                {proxy.tfo ? '开启' : '关闭'}
              </Chip>
            </>
          )}
          {proxy.xudp !== undefined && (
            <>
              <span className="text-[10px] text-muted">XUDP</span>
              <Chip
                className="justify-self-end"
                color={proxy.xudp ? 'success' : 'danger'}
                variant="soft"
                size="sm"
              >
                {proxy.xudp ? '开启' : '关闭'}
              </Chip>
            </>
          )}
          {proxy.mptcp !== undefined && (
            <>
              <span className="text-[10px] text-muted">MPTCP</span>
              <Chip
                className="justify-self-end"
                color={proxy.mptcp ? 'success' : 'danger'}
                variant="soft"
                size="sm"
              >
                {proxy.mptcp ? '开启' : '关闭'}
              </Chip>
            </>
          )}
          {proxy.smux !== undefined && (
            <>
              <span className="text-[10px] text-muted">SING-MUX</span>
              <Chip
                className="justify-self-end"
                color={proxy.smux ? 'success' : 'danger'}
                variant="soft"
                size="sm"
              >
                {proxy.smux ? '开启' : '关闭'}
              </Chip>
            </>
          )}
          {proxy.uot !== undefined && (
            <>
              <span className="text-[10px] text-muted">UDP over TCP</span>
              <Chip
                className="justify-self-end"
                color={proxy.uot ? 'success' : 'danger'}
                variant="soft"
                size="sm"
              >
                {proxy.uot ? '开启' : '关闭'}
              </Chip>
            </>
          )}
          {proxy.interface && (
            <>
              <span className="text-[10px] text-muted">出站接口</span>
              <span className="text-[10px] text-muted justify-self-end truncate">
                {proxy.interface}
              </span>
            </>
          )}
          {group?.now && !group?.fixed && (
            <>
              <span className="text-[10px] text-muted">当前选择</span>
              <span
                className="text-[10px] flag-emoji text-muted justify-self-end text-right break-words [overflow-wrap:anywhere]"
                title={group.now}
              >
                {group.now}
              </span>
            </>
          )}
          {group?.fixed && (
            <>
              <span className="text-[10px] text-muted">固定选择</span>
              <span
                className="text-[10px] flag-emoji text-muted justify-self-end text-right break-words [overflow-wrap:anywhere]"
                title={group.fixed}
              >
                {group.fixed}
              </span>
            </>
          )}
        </div>

        <Separator variant="tertiary" />
        <div className="px-3 pt-2 pb-2.5">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="text-[10px] text-muted">测速记录（mihomo）</span>
          </div>
          {history.length > 0 ? (
            <svg width={SPARK_W} height={CHART_H}>
              {history.map((h, i) => {
                const x = n === 1 ? SPARK_W / 2 : 4 + (i / (n - 1)) * (SPARK_W - 8)
                const barH =
                  h.delay > 0
                    ? Math.max(3, (h.delay / maxDelay) * BAR_H)
                    : h.delay === 0
                      ? BAR_H
                      : 3
                const y = BAR_H - barH
                const isLatest = i === n - 1
                const color = getDelaySvgColor(h.delay)
                return (
                  <g key={i}>
                    <rect
                      x={x - barWidth / 2}
                      y={y}
                      width={barWidth}
                      height={barH}
                      rx={2}
                      fill={color}
                      opacity={isLatest ? 1 : 0.38}
                    />
                    <text
                      x={x}
                      y={BAR_H + LABEL_H - 1}
                      textAnchor="middle"
                      fontSize={isLatest ? 8 : 7}
                      fontFamily="monospace"
                      fill={color}
                      opacity={isLatest ? 1 : 0.55}
                    >
                      {getDelayLabel(h.delay)}
                    </text>
                  </g>
                )
              })}
            </svg>
          ) : (
            <span className="text-[10px] text-muted/50">暂无记录</span>
          )}
        </div>
        {!isGroup && cursorNodeLoss !== undefined && (
          <CursorNodeLossSection summary={cursorNodeLoss} />
        )}
      </Surface>
    </div>,
    document.body
  )
}

export default ProxyDetailTooltip
