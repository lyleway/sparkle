// [INPUT] @renderer/utils/proxy-delay-sample-age（POS: 延迟样本年龄/提示文案） · @renderer/hooks/use-sample-age-now（POS: 全局单例样本年龄时钟） ·
//         @sparkle-core/proxyDelayVerdictCore（POS: 延迟判定） · @sparkle-core/proxyTransportCore（POS: 节点底层传输协议 TCP/UDP 判定） ·
//         ./agy-delay-control（POS: agy 真实延迟 Chip） · ./grok-delay-control（POS: grok 真实请求 Chip） · ./cursor-uptime-badge（POS: Cursor 专用组激活节点连续运行时长徽章） · ./cursor-loss-badge（POS: Cursor 专用组节点近 72h 实损行内徽标）
// [OUTPUT] ProxyItem: 节点卡片（选择、手动测速、固定、TCP/UDP 底层传输标识、详情弹窗、Cursor 连续运行时长与近 72h 实损徽标、agy/grok 实测 Chip）
// [POS] 代理页节点卡片：普通组走 mihomo 延迟样本并按协议底层传输层展示 TCP/UDP 标识（双行与单行布局均展示，区分于 UDP 转发开关）；三组 Cursor 专用组激活节点附带连续运行时长徽章，全部 Cursor 池节点附带近 72h 实损徽标与详情时间线；`🎯 agy 专用` / `grok 专用` 走主进程真实请求快照，且不渲染 mihomo 详情弹窗。
import { Button, Card, CardBody, Tooltip } from '@heroui/react'
import { notify } from '@renderer/utils/notification'
import { formatUnknownErrorForUi } from '@renderer/utils/format-unknown-error'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FaMapPin } from 'react-icons/fa6'
import {
  formatCursorProbeTimeoutCaption,
  formatFlakyDelayCaption,
  formatFlakyDelayTooltip,
  formatProxyDelaySampleAge,
  formatProxyDelayTooltip
} from '@renderer/utils/proxy-delay-sample-age'
import { useSampleAgeNow } from '@renderer/hooks/use-sample-age-now'
import { isCursorDedicatedGroupName } from '@sparkle-core/cursorProxyGroup'
import { effectiveProxyDelay, judgeProxyForUrl } from '@sparkle-core/proxyDelayVerdictCore'
import { resolveProxyTransport, type ProxyTransport } from '@sparkle-core/proxyTransportCore'
import { mihomoUnfixedProxy } from '@renderer/utils/ipc'
import AgyDelayControl from './agy-delay-control'
import CursorLossBadge from './cursor-loss-badge'
import CursorUptimeBadge from './cursor-uptime-badge'
import GrokDelayControl from './grok-delay-control'
import ProxyDetailTooltip from './proxy-detail-tooltip'

interface Props {
  mutateProxies: () => void
  onProxyDelay: (proxy: string, group?: ControllerMixedGroup) => Promise<ControllerProxiesDelay>
  proxyDisplayLayout: 'hidden' | 'single' | 'double'
  showGroupSelectedProxy: boolean
  showProxyDetailTooltip: boolean
  proxy: ControllerProxiesDetail | ControllerGroupDetail
  group: ControllerMixedGroup
  /** 该组实际使用的探测地址：延迟与超时判定只看这个地址上的样本。 */
  probeUrl: string
  onSelect: (group: string, proxy: string) => void
  selected: boolean
  /** agy 组专用：undefined = 不是 agy 组；null = agy 组但尚无实测样本。 */
  agyProbe?: AgyProbeSample | null
  /** grok 组专用：undefined = 不是 grok 组；null = grok 组但尚无实测样本。 */
  grokProbe?: GrokProbeSample | null
  /** `🎯 Cursor 专用` 当前激活出口的连续运行时长与缓存台账实绩。 */
  cursorStatus?: CursorPoolStatus
  /** Cursor 专用组叶节点近 72h 实损摘要：undefined = 非 Cursor 组；null = Cursor 组暂无台账记录。 */
  cursorNodeLoss?: CursorPoolNodeLossSummary | null
}

const isGroup = (
  proxy: ControllerProxiesDetail | ControllerGroupDetail
): proxy is ControllerGroupDetail => {
  return 'now' in proxy && typeof (proxy as ControllerGroupDetail).now === 'string'
}

function delayColor(delay: number, flaky: boolean): 'primary' | 'success' | 'warning' | 'danger' {
  if (delay === -1) return 'primary'
  if (delay === 0) return flaky ? 'warning' : 'danger'
  if (delay < 500) return 'success'
  return 'warning'
}

function delayText(delay: number): string {
  if (delay === -1) return '测试'
  if (delay === 0) return '超时'
  return delay.toString()
}

interface ProxyDelayControlProps {
  delay: number
  historicalDelay?: number
  sampleTime?: string
  /** 最近一次测速失败的 ISO 时间（仅 flaky 状态提供）。 */
  failedAt?: string
  loading: boolean
  /** 不稳定：最近一次失败但近期成功过，如实显示「超时」并同时标明超时时刻与上次成功样本。 */
  flaky: boolean
  /** Cursor 专用组：延迟样本是 api2.cursor.sh 探针，文案明确写「探针超时」而非业务断连。 */
  cursorProbe?: boolean
  onDelay: () => void
  buttonClassName: string
  textClassName?: string
}

const ProxyDelayControl: React.FC<ProxyDelayControlProps> = ({
  delay,
  historicalDelay,
  sampleTime,
  failedAt,
  loading,
  flaky,
  cursorProbe = false,
  onDelay,
  buttonClassName,
  textClassName = 'text-xs'
}) => {
  const ageNowMs = useSampleAgeNow(delay !== -1)

  const ageLabel = useMemo(() => {
    if (cursorProbe && delay === 0) {
      const age = formatProxyDelaySampleAge(flaky ? failedAt : sampleTime, ageNowMs, 'zh')
      return formatCursorProbeTimeoutCaption(age)
    }
    if (flaky) return formatFlakyDelayCaption(failedAt, ageNowMs)
    return delay === -1 ? undefined : formatProxyDelaySampleAge(sampleTime, ageNowMs, 'zh')
  }, [ageNowMs, cursorProbe, delay, failedAt, flaky, sampleTime])
  const tooltip = useMemo(() => {
    const base = flaky
      ? formatFlakyDelayTooltip(historicalDelay ?? delay, sampleTime, failedAt, ageNowMs)
      : formatProxyDelayTooltip(delay, sampleTime, ageNowMs, 'zh')
    return cursorProbe && delay === 0 && base
      ? `${base} · 延迟探针（api2.cursor.sh）样本，不代表实时业务状态`
      : base
  }, [ageNowMs, cursorProbe, delay, failedAt, flaky, historicalDelay, sampleTime])

  const button = (
    <Button
      isIconOnly
      isLoading={loading}
      color={delayColor(delay, flaky)}
      onPress={onDelay}
      variant="light"
      className={buttonClassName}
    >
      <span className={textClassName}>{delayText(delay)}</span>
    </Button>
  )

  const wrappedButton = (
    <div
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {button}
    </div>
  )

  return (
    <div className="flex flex-col items-center shrink-0">
      {tooltip ? (
        <Tooltip content={tooltip} placement="left" delay={200}>
          {wrappedButton}
        </Tooltip>
      ) : (
        wrappedButton
      )}
      {ageLabel ? (
        <span
          className={`text-[9px] text-foreground-400 leading-none mt-0.5 truncate ${
            cursorProbe && delay === 0 ? 'max-w-[84px]' : 'max-w-[56px]'
          }`}
          title={tooltip}
        >
          {ageLabel}
        </span>
      ) : null}
    </div>
  )
}

const ProxyTransportBadge: React.FC<{ transport: ProxyTransport }> = ({ transport }) => (
  <span
    className={`ml-1 px-1 rounded text-[10px] font-medium align-[1px] ${
      transport === 'udp'
        ? 'bg-warning/15 text-warning-600 dark:text-warning-400'
        : 'bg-primary/10 text-primary-600 dark:text-primary-400'
    }`}
    title={transport === 'udp' ? '底层传输：UDP / QUIC' : '底层传输：TCP'}
  >
    {transport === 'udp' ? 'UDP' : 'TCP'}
  </span>
)

const ProxyItem: React.FC<Props> = (props) => {
  const {
    mutateProxies,
    proxyDisplayLayout,
    showGroupSelectedProxy,
    showProxyDetailTooltip,
    group,
    probeUrl,
    proxy,
    selected,
    onSelect,
    onProxyDelay,
    agyProbe,
    grokProbe,
    cursorStatus,
    cursorNodeLoss
  } = props
  const shouldShowGroupSelectedProxy =
    showGroupSelectedProxy && isGroup(proxy) && Boolean(proxy.now)
  const transport = isGroup(proxy) ? undefined : resolveProxyTransport(proxy.type)
  const cursorProbe = isCursorDedicatedGroupName(group.name)

  const verdict = judgeProxyForUrl(isGroup(proxy) ? {} : proxy, probeUrl)
  const delay = effectiveProxyDelay(verdict)
  const delaySampleTime = verdict.kind === 'untested' ? undefined : verdict.sampledAt
  const delayFailedAt = verdict.kind === 'flaky' ? verdict.failedAt : undefined
  const flaky = verdict.kind === 'flaky'

  const [loading, setLoading] = useState(false)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchStartPos = useRef<{ x: number; y: number } | null>(null)
  const touchTriggeredRef = useRef(false)
  const lastTouchTime = useRef(0)
  const [showTooltip, setShowTooltip] = useState(false)

  const handleMouseEnter = useCallback(() => {
    if (Date.now() - lastTouchTime.current < 1000) return
    hoverTimerRef.current = setTimeout(() => {
      setShowTooltip(true)
    }, 600)
  }, [])

  const handleMouseLeave = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    if (!touchTriggeredRef.current) {
      setShowTooltip(false)
    }
  }, [])

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    lastTouchTime.current = Date.now()
    const touch = e.touches[0]
    touchStartPos.current = { x: touch.clientX, y: touch.clientY }
    touchTriggeredRef.current = false
    touchTimerRef.current = setTimeout(() => {
      touchTriggeredRef.current = true
      setShowTooltip(true)
    }, 600)
  }, [])

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (!touchStartPos.current) return
    const touch = e.touches[0]
    const dx = Math.abs(touch.clientX - touchStartPos.current.x)
    const dy = Math.abs(touch.clientY - touchStartPos.current.y)
    if (dx > 8 || dy > 8) {
      if (touchTimerRef.current !== null) {
        clearTimeout(touchTimerRef.current)
        touchTimerRef.current = null
      }
      if (touchTriggeredRef.current) {
        setShowTooltip(false)
        touchTriggeredRef.current = false
      }
    }
  }, [])

  const handleTouchEnd = useCallback(() => {
    if (touchTimerRef.current !== null) {
      clearTimeout(touchTimerRef.current)
      touchTimerRef.current = null
    }
    touchStartPos.current = null
  }, [])

  useEffect(() => {
    if (!showTooltip) return
    const handleOutsideTouch = (e: TouchEvent): void => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setShowTooltip(false)
        touchTriggeredRef.current = false
      }
    }
    document.addEventListener('touchstart', handleOutsideTouch, { passive: true })
    return () => document.removeEventListener('touchstart', handleOutsideTouch)
  }, [showTooltip])

  useEffect(() => {
    if (!showTooltip || touchTriggeredRef.current) return
    const handleMouseMove = (e: MouseEvent): void => {
      if (!wrapperRef.current) return
      const rect = wrapperRef.current.getBoundingClientRect()
      if (
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      ) {
        setShowTooltip(false)
      }
    }
    document.addEventListener('mousemove', handleMouseMove)
    return () => document.removeEventListener('mousemove', handleMouseMove)
  }, [showTooltip])

  const onDelay = (): void => {
    if (loading) return
    setLoading(true)
    onProxyDelay(proxy.name, group)
      .then((result) => {
        if (result.delay === 0 && result.message) {
          notify(`测速失败：${formatUnknownErrorForUi(result.message)}`, {
            forceToast: true,
            variant: 'warning',
            timeout: 5000
          })
        }
      })
      .catch((error: unknown) => {
        notify(`测速失败：${formatUnknownErrorForUi(error)}`, {
          forceToast: true,
          variant: 'warning',
          timeout: 6000
        })
      })
      .finally(() => {
        mutateProxies()
        setLoading(false)
      })
  }

  const fixed = group.fixed && group.fixed === proxy.name

  return (
    <div
      ref={wrapperRef}
      onMouseEnter={showProxyDetailTooltip ? handleMouseEnter : undefined}
      onMouseLeave={showProxyDetailTooltip ? handleMouseLeave : undefined}
      onTouchStart={showProxyDetailTooltip ? handleTouchStart : undefined}
      onTouchMove={showProxyDetailTooltip ? handleTouchMove : undefined}
      onTouchEnd={showProxyDetailTooltip ? handleTouchEnd : undefined}
    >
      <Card
        as="div"
        onPress={() => {
          if (touchTriggeredRef.current) {
            touchTriggeredRef.current = false
            return
          }
          if (fixed) {
            void mihomoUnfixedProxy(group.name)
              .catch(() => undefined)
              .finally(() => mutateProxies())
            return
          }
          onSelect(group.name, proxy.name)
        }}
        isPressable
        fullWidth
        shadow="sm"
        className={`${fixed ? 'bg-secondary/30' : selected ? 'bg-primary/30' : 'bg-content2'}`}
        radius="sm"
      >
        <CardBody className="py-1.5 px-2">
          <div
            className={`flex ${proxyDisplayLayout === 'double' ? 'gap-1' : 'justify-between items-center'}`}
          >
            {proxyDisplayLayout === 'double' ? (
              <>
                <div className="flex flex-col gap-0 flex-1 min-w-0">
                  <div className="text-ellipsis overflow-hidden whitespace-nowrap">
                    <div className="flag-emoji inline">{proxy.name}</div>
                  </div>
                  <div className="text-[12px] text-foreground-500 leading-snug mt-0.5 overflow-hidden whitespace-nowrap text-ellipsis">
                    <span>{proxy.type}</span>
                    {transport && !shouldShowGroupSelectedProxy && (
                      <ProxyTransportBadge transport={transport} />
                    )}
                    {cursorNodeLoss && <CursorLossBadge summary={cursorNodeLoss} />}
                    {cursorStatus && <CursorUptimeBadge status={cursorStatus} />}
                    {shouldShowGroupSelectedProxy && (
                      <>
                        <span className="mx-1">→</span>
                        <span className="flag-emoji">{proxy.now}</span>
                      </>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-center gap-0.5 shrink-0">
                  {fixed && (
                    <Button
                      isIconOnly
                      color="danger"
                      onPress={async () => {
                        await mihomoUnfixedProxy(group.name)
                        mutateProxies()
                      }}
                      variant="light"
                      className="h-6 w-6 min-w-6 p-0 text-xs"
                    >
                      <FaMapPin className="text-xs le" />
                    </Button>
                  )}
                  {agyProbe !== undefined ? (
                    <AgyDelayControl sample={agyProbe} />
                  ) : grokProbe !== undefined ? (
                    <GrokDelayControl sample={grokProbe} />
                  ) : (
                    <ProxyDelayControl
                      delay={delay}
                      historicalDelay={verdict.kind === 'flaky' ? verdict.delay : undefined}
                      sampleTime={delaySampleTime}
                      failedAt={delayFailedAt}
                      loading={loading}
                      flaky={flaky}
                      cursorProbe={cursorProbe}
                      onDelay={onDelay}
                      buttonClassName="h-8 w-8 min-w-8 p-0 text-xs"
                    />
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="text-ellipsis overflow-hidden whitespace-nowrap">
                  <div className="flag-emoji inline">{proxy.name}</div>
                  {proxyDisplayLayout === 'single' && (
                    <>
                      <div className="inline ml-2 text-foreground-500">{proxy.type}</div>
                      {transport && !shouldShowGroupSelectedProxy && (
                        <ProxyTransportBadge transport={transport} />
                      )}
                      {cursorNodeLoss && <CursorLossBadge summary={cursorNodeLoss} />}
                      {cursorStatus && <CursorUptimeBadge status={cursorStatus} />}
                      {shouldShowGroupSelectedProxy && (
                        <div className="inline ml-2 text-foreground-500 flag-emoji">
                          → {proxy.now}
                        </div>
                      )}
                    </>
                  )}
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  {fixed && (
                    <div className="flex items-center">
                      <Button
                        isIconOnly
                        color="danger"
                        onPress={async () => {
                          await mihomoUnfixedProxy(group.name)
                          mutateProxies()
                        }}
                        variant="light"
                        className="h-6 w-6 min-w-6 p-0 text-xs"
                      >
                        <FaMapPin className="text-xs le" />
                      </Button>
                    </div>
                  )}
                  <div className="flex items-center">
                    {agyProbe !== undefined ? (
                      <AgyDelayControl sample={agyProbe} />
                    ) : grokProbe !== undefined ? (
                      <GrokDelayControl sample={grokProbe} />
                    ) : (
                      <ProxyDelayControl
                        delay={delay}
                        historicalDelay={verdict.kind === 'flaky' ? verdict.delay : undefined}
                        sampleTime={delaySampleTime}
                        failedAt={delayFailedAt}
                        loading={loading}
                        flaky={flaky}
                        cursorProbe={cursorProbe}
                        onDelay={onDelay}
                        buttonClassName="h-full w-8 min-w-8 p-0 text-sm"
                        textClassName="text-sm"
                      />
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </CardBody>
      </Card>
      {showProxyDetailTooltip && agyProbe === undefined && grokProbe === undefined && (
        <ProxyDetailTooltip
          proxy={proxy}
          probeUrl={probeUrl}
          anchorEl={showTooltip ? wrapperRef.current : null}
          visible={showTooltip}
          cursorNodeLoss={cursorNodeLoss}
        />
      )}
    </div>
  )
}

export default React.memo(ProxyItem)
