// ${api}/configs
interface ControllerConfigs {
  port: number
  'socks-port': number
  'redir-port': number
  'tproxy-port': number
  'mixed-port': number
  tun: ControllerTunDetail
  authentication: string[] | null
  'skip-auth-prefixes': string[]
  'lan-allowed-ips': string[]
  'lan-disallowed-ips': string[]
  'allow-lan': boolean
  'bind-address': string
  'inbound-tfo': boolean
  'inbound-mptcp': boolean
  mode: OutboundMode
  'unified-delay': boolean
  'log-level': LogLevel
  ipv6: boolean
  'interface-name': string
  'routing-mark': number
  'geox-url': {
    mmdb: string
    asn: string
    'geo-ip': string
    'geo-site': string
  }
  'geo-auto-update': boolean
  'geo-update-interval': number
  'geodata-mode': boolean
  'geodata-loader': string
  'geosite-matcher': string
  'tcp-concurrent': boolean
  'find-process-mode': string
  sniffing: true
  'global-client-fingerprint': string
  'global-ua': string
  'etag-support': boolean
  'keep-alive-idle': number
  'keep-alive-interval': number
  'disable-keep-alive': boolean
}

interface ControllerTunDetail {
  enable: boolean
  device: string
  stack: TunStack
  'dns-hijack': string[]
  'auto-route': boolean
  'auto-redirect'?: boolean
  'auto-detect-interface': boolean
  mtu: number
  'inet4-address': string[]
  'inet6-address': string[]
  'file-descriptor': number
}

// ${api}/connections
interface ControllerConnections {
  downloadTotal: number
  uploadTotal: number
  connections?: ControllerConnectionDetail[]
  memory: number
}

// ${api}/connections/:id
interface ControllerConnectionDetail {
  id: string
  metadata: {
    network: 'tcp' | 'udp'
    type: string
    sourceIP: string
    destinationIP: string
    sourceGeoIP: string[]
    destinationGeoIP: string[]
    sourceIPASN: string
    destinationIPASN: string
    sourcePort: string
    destinationPort: string
    inboundIP: string
    inboundPort: string
    inboundName: string
    inboundUser: string
    host: string
    dnsMode: string
    uid: number
    process: string
    processPath: string
    specialProxy: string
    specialRules: string
    remoteDestination: string
    dscp: number
    sniffHost: string
  }
  upload: number
  download: number
  start: string
  chains: string[]
  rule: string
  rulePayload: string

  // 自定义内容
  isActive: boolean
  uploadSpeed?: number
  downloadSpeed?: number
}

interface ControllerLog {
  type: LogLevel
  payload: string
  time?: string
}

// ${api}/memory
interface ControllerMemory {
  inuse: number
  oslimit: number
}

// ${api}/proxies
interface ControllerProxies {
  proxies: Record<string, ControllerProxiesDetail | ControllerGroupDetail>
}

interface ControllerProxiesHistory {
  time: string
  delay: number
}

interface ControllerProxiesDetail {
  alive: boolean
  extra: Record<string, { alive: boolean; history: ControllerProxiesHistory[] }>
  history: ControllerProxiesHistory[]
  id: string
  name: string
  tfo?: boolean
  type: MihomoProxyType
  udp?: boolean
  xudp?: boolean
  'dialer-proxy': string
  interface: string
  mptcp?: boolean
  'routing-mark': number
  smux?: boolean
  uot?: boolean
}

interface ControllerGroupDetail {
  alive: boolean
  all: string[]
  extra: Record<string, { alive: boolean; history: ControllerProxiesHistory[] }>
  hidden: boolean
  history: ControllerProxiesHistory[]
  icon: string
  interface: string
  mptcp: boolean
  name: string
  now: string
  smux: boolean
  testUrl?: string
  tfo: boolean
  type: MihomoProxyType
  udp: boolean
  uot: boolean
  xudp: boolean
  expectedStatus?: string
  fixed?: string
}

// 自定义 group 内容
interface ControllerMixedGroup extends ControllerGroupDetail {
  all: (ControllerProxiesDetail | ControllerGroupDetail)[]
}

// ${api}/proxies/:name/delay
interface ControllerProxiesDelay {
  delay?: number
  message?: string
}

// ${api}/group/:name/delay
interface ControllerGroupDelay {
  [key: string]: number
}

interface ControllerTraffic {
  up: number
  down: number
}

// ${api}/rules
interface ControllerRules {
  rules: ControllerRulesDetail[]
}

interface ControllerRulesDetail {
  index: number
  type: string
  payload: string
  proxy: string
  size: number
  extra: {
    disabled: boolean
    hitCount: number
    hitAt: string
    missCount: number
    missAt: string
  }
}

// ${api}/version
interface ControllerVersion {
  version: string
  meta: boolean
}

// ${api}/providers/proxies
interface ControllerProxyProviders {
  providers: Record<string, ControllerProxyProviderDetail>
}

interface ControllerProxyProviderDetail {
  name: string
  type: string
  proxies?: ControllerProxiesDetail[]
  subscriptionInfo?: ControllerSubscriptionUserInfoUpper
  expectedStatus: string
  testUrl?: string
  updatedAt?: string
  vehicleType: string
}

interface ControllerSubscriptionUserInfoUpper {
  Upload: number
  Download: number
  Total: number
  Expire: number
}

// ${api}/providers/rules
interface ControllerRuleProviders {
  providers: Record<string, ControllerRuleProviderDetail>
}

interface ControllerRuleProviderDetail {
  behavior: string
  format: string
  name: string
  ruleCount: number
  type: string
  updatedAt: string
  vehicleType: string
}

/** agy 真实请求实测快照：节点名 → 最近一次探测的真实状态（成功 / 锁区 / 失败）。 */
interface AgyProbeSample {
  rttMs: number
  checkedAt: number
  /** usable=真实 200；unusable=地区不支持；failed=本轮未通过（超时/网络/未知）；缺省按 usable 处理。 */
  state?: 'usable' | 'unusable' | 'failed'
  /** 失败/锁区的简短原因，UI tooltip 展示，避免"未测"歧义。 */
  reason?: string
}

type AgyProbeSnapshot = Record<string, AgyProbeSample>

/** grok 真实请求实测快照：节点名 → 最近一次 grok.com HEAD 请求的真实结论。 */
interface GrokProbeSample {
  /** state=usable 时为 grok.com 真实响应耗时；失败时固定 0。 */
  rttMs: number
  checkedAt: number
  /** usable=HTTP 200 且无 Cloudflare 挑战；failed=超时/403 挑战/其它非 200。 */
  state: 'usable' | 'failed'
  /** HTTP 状态码；0 表示没有拿到响应（超时/连接失败）。 */
  status?: number
  /** 失败原因（如 `HTTP 403 cf-mitigated=challenge`），UI tooltip 展示。 */
  reason?: string
}

type GrokProbeSnapshot = Record<string, GrokProbeSample>

/** 单个 Cursor 专用组当前激活出口的纯内存运行状态（连续在位时长 + 缓存台账实绩）。 */
interface CursorPoolStatus {
  /** 当前激活成员名（池内带前缀名或原名）；未观测到时为空串。 */
  activeNode: string
  /** 当前成员对应的订阅原名；未观测到时为空串。 */
  originalName: string
  /** 本次连续在位起始时间戳（毫秒）；0 表示尚未建立观测。 */
  sinceMs: number
  /** 台账加权尝试次数（无记录时省略）。 */
  attempts?: number
  /** 台账加权失败次数（无记录时省略）。 */
  failures?: number
  /** 台账加权失败率（0..1，无记录时省略）。 */
  failureRate?: number
  /** 台账稳定度分档（无记录时省略）。 */
  tier?: 'proven' | 'unknown' | 'bad'
  /** 滚动 24 小时内经真实业务故障佐证的稳定池强换次数（无记录时省略）。 */
  evictions24h?: number
  /** 滚动 24 小时内单节点孤立真实客户端断连次数（无记录时省略）。 */
  clientDisconnects24h?: number
  /** 滚动 24 小时内全系统代理传输层宕机波段或稳定池 3 轮连死踢出次数（为 0 时省略）。 */
  outages24h?: number
  /** 池状态里该成员连续判死轮次（无池记录时省略）。 */
  deadStrikes?: number
  /** 池状态里淘汰所需的连续判死轮次（无池记录时省略）。 */
  deadStrikesToEvict?: number
}

/** 各 Cursor 专用组名 → 当前激活出口运行状态。 */
type CursorPoolStatusMap = Record<string, CursorPoolStatus>

/** Cursor 节点单次真实损失或宕机记录类型：真实故障强切、单节点孤立真实断流、全系统节点传输层宕机/连死踢出。 */
type CursorNodeLossKind = 'eviction' | 'disconnect' | 'outage'

interface CursorNodeLossEvent {
  /** 事件发生时刻（毫秒时间戳）。 */
  atMs: number
  /** 事件类型。 */
  kind: CursorNodeLossKind
}

/** 单个节点近 72 小时的 Cursor 真实业务损失与全系统宕机摘要（供代理页 Cursor 组节点卡片与悬停时间线展示）。 */
interface CursorPoolNodeLossSummary {
  /** 台账稳定度分档。 */
  tier: 'proven' | 'unknown' | 'bad'
  /** 是否处于准稳健档（Bucket 1）。 */
  solid: boolean
  /** 是否达到在位安全淘汰确凿劣化门槛（isFrequentDeadEvidence）。 */
  degraded: boolean
  /** 滚动 24 小时真实业务损失次数（强换 + 孤立真实断连，绝不混入传输宕机波段）。 */
  count24h: number
  /** 滚动 72 小时真实业务损失次数（强换 + 孤立真实断连）。 */
  count72h: number
  /** 滚动 24 小时全系统代理传输层宕机波段或稳定池 3 轮连死踢出次数。 */
  outageCount24h?: number
  /** 滚动 72 小时全系统代理传输层宕机波段或稳定池 3 轮连死踢出次数。 */
  outageCount72h?: number
  /** 近 72 小时最近最多 5 条真实损失/宕机事件（按时间倒序）。 */
  recentLosses: CursorNodeLossEvent[]
}

/** `getCursorPoolStatus` 零磁盘读内存快照：三组连续运行时长 + 按订阅原名索引的 72h 实损摘要。 */
interface CursorPoolSnapshot {
  groups: CursorPoolStatusMap
  nodes: Record<string, CursorPoolNodeLossSummary>
}
