import { Logger, LogLevel } from './logger'
import type { ReconnectHaltInfo } from './types'

/**
 * WebSocket 配置选项
 */
export interface WebSocketConfig {
  /** WebSocket 服务器地址（可选，可以在 connect 时指定） */
  url?: string
  /** 心跳间隔（毫秒），默认 25000 */
  heartbeatInterval?: number
  /** 最大重连次数，默认 10 */
  maxReconnectAttempts?: number
  /** 重连延迟（毫秒），默认 3000 */
  reconnectDelay?: number
  /** 最大重连延迟（毫秒），默认 10000 */
  reconnectDelayMax?: number
  /** 心跳消息生成器 */
  heartbeatMessage?: () => string | object
  /** 是否自动重连，默认 true */
  autoReconnect?: boolean
  /** 日志输出等级 */
  logLevel?: LogLevel
  /** 是否启用网络状态监听（网络恢复时自动重连），默认 true */
  enableNetworkListener?: boolean
  /** 连接打开后存活多久（毫秒）才算稳定，默认 10000。只看存活时长，收到消息不算 */
  stableAfterMs?: number
  /** 连续未稳定断开（含握手失败）多少次后熔断，默认 3 */
  failThreshold?: number
  /** 首次熔断冷却（毫秒），之后翻倍，默认 30000 */
  haltCooldownMs?: number
  /** 熔断冷却上限（毫秒），默认 300000 */
  haltCooldownMaxMs?: number
  /** 熔断回调（页面据此校验登录态） */
  onReconnectHalted?: (info: ReconnectHaltInfo) => void
  /** 连接达到稳定的回调 */
  onConnectionStable?: () => void
}

/** ±20% 抖动，避免服务端发版后大量客户端同频重连 */
const jitter = (ms: number) => Math.round(ms * (0.8 + Math.random() * 0.4))

/**
 * 消息数据结构
 */
export interface MessageData<T = unknown> {
  /** 消息类型 */
  type: string
  /** 消息数据 */
  data: T
  /** 元数据 */
  meta?: Record<string, unknown>
  /** 时间戳 */
  timestamp?: number
}

/**
 * 消息回调函数
 */
export type MessageCallback<T = unknown> = (data: T, message?: MessageData<T>) => void

/**
 * 消息回调配置
 */
export interface MessageCallbackEntry<T = unknown> {
  /** 消息类型 */
  type: string
  /** 回调函数 */
  callback: MessageCallback<T>
  /** 是否跳过历史消息回放（仅接收实时推送的消息），默认 false */
  skipHistoryMessage?: boolean
}

/**
 * WebSocket 基础封装类
 * 提供连接管理、心跳、自动重连、消息回调等基础功能
 */
export class WebSocketClient {
  /** WebSocket 连接实例 */
  protected socket: WebSocket | null = null

  /** 心跳定时器 */
  protected heartbeatTimer: number | null = null

  /** 重连定时器 */
  protected reconnectTimer: number | null = null

  /** 消息回调列表 */
  protected callbackList: MessageCallbackEntry<unknown>[] = []

  /** 当前连接的 URL */
  protected currentUrl: string | null = null

  /** 现有 socket 使用的地址 */
  private socketUrl: string | null = null

  /** 配置选项 */
  protected config: Required<WebSocketConfig>

  /** 重连次数 */
  protected reconnectAttempts = 0

  /** 是否手动关闭 */
  protected manualClose = false

  /** 是否已初始化网络监听 */
  protected networkListenerInitialized = false

  /** 当前连接是否已达到稳定 */
  protected stable = false

  /** 稳定判定定时器 */
  protected stableTimer: number | null = null

  /** 连续未稳定断开次数（含握手失败，不区分关闭码） */
  protected failStreak = 0

  /** 连续熔断次数（决定冷却时长） */
  protected haltCount = 0

  /** 熔断冷却到期时间戳（ms），期间不建连 */
  protected haltedUntil = 0

  /** 熔断冷却定时器 */
  protected haltTimer: number | null = null

  /** 日志器 */
  protected readonly logger: Logger

  /**
   * 默认配置
   */
  protected static readonly DEFAULT_CONFIG: Required<WebSocketConfig> = {
    url: '',
    heartbeatInterval: 25000,
    maxReconnectAttempts: 10,
    reconnectDelay: 3000,
    reconnectDelayMax: 10000,
    autoReconnect: true,
    heartbeatMessage: () => ({
      type: 'PING',
      timestamp: Date.now(),
    }),
    logLevel: 'warn',
    enableNetworkListener: true,
    stableAfterMs: 10000,
    failThreshold: 3,
    haltCooldownMs: 30000,
    haltCooldownMaxMs: 300000,
    onReconnectHalted: () => {},
    onConnectionStable: () => {},
  }

  /**
   * 构造函数
   * @param config 配置选项
   */
  constructor(config: WebSocketConfig = {}) {
    this.config = { ...WebSocketClient.DEFAULT_CONFIG, ...config }
    this.logger = new Logger('WebSocketClient', this.config.logLevel)
  }

  /**
   * 更新配置
   * @param config 新的配置选项
   */
  public updateConfig(config: Partial<WebSocketConfig>): void {
    this.config = { ...this.config, ...config }
    this.logger.setLevel(this.config.logLevel ?? WebSocketClient.DEFAULT_CONFIG.logLevel)
  }

  /**
   * 连接到 WebSocket 服务器
   * @param url WebSocket 地址（可选，如果不传则使用配置中的 url）
   */
  public connect(url?: string): void {
    const targetUrl = url || this.config.url
    if (!targetUrl) {
      this.logger.error('[WebSocketClient] 缺少 WebSocket URL')
      return
    }

    this.currentUrl = targetUrl
    this.manualClose = false

    // 熔断冷却期内任何路径（可见性、网络恢复、重复调用）都不得建连
    if (Date.now() < this.haltedUntil) return
    this.clearHaltTimer()

    // 避免重复建连；换地址时先摘掉旧连接，它的事件不再作用于当前实例
    if (this.socket) {
      const state = this.socket.readyState
      if (this.socketUrl === targetUrl && (state === WebSocket.CONNECTING || state === WebSocket.OPEN)) return
      this.closeSocket()
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    // 初始化网络状态监听
    this.initNetworkListener()

    try {
      const socket = new WebSocket(targetUrl)
      this.socket = socket
      this.socketUrl = targetUrl
      this.stable = false

      socket.onopen = () => {
        if (socket !== this.socket) return
        this.logger.info('[WebSocketClient] 连接成功')
        this.startHeartbeat()
        // 握手成功不代表可用（服务端可能在 101 之后才鉴权），存活足够久才清零重连计数
        this.clearStableTimer()
        this.stableTimer = window.setTimeout(() => this.markStable(), this.config.stableAfterMs)
        this.onOpen()
      }

      socket.onmessage = (event: MessageEvent) => {
        if (socket !== this.socket) return
        this.handleIncoming(event.data)
      }

      socket.onclose = (event: CloseEvent) => {
        if (socket !== this.socket) return
        const wasStable = this.stable
        this.socket = null
        this.stable = false
        this.clearStableTimer()
        this.logger.info('[WebSocketClient] 连接关闭', event.code, event.reason)
        this.stopHeartbeat()
        this.onClose(event)
        if (this.manualClose || !this.config.autoReconnect) return
        if (wasStable) {
          this.reconnectAttempts = 0
        } else if (++this.failStreak >= this.config.failThreshold) {
          this.halt(event.code)
          return
        }
        this.scheduleReconnect()
      }

      socket.onerror = (event: Event) => {
        if (socket !== this.socket) return
        this.logger.error('[WebSocketClient] 连接错误', event)
        this.stopHeartbeat()
        this.onError(event)
      }
    } catch (error) {
      this.logger.error('[WebSocketClient] 连接失败', error)
      if (this.config.autoReconnect && !this.manualClose) {
        if (++this.failStreak >= this.config.failThreshold) this.halt()
        else this.scheduleReconnect()
      }
    }
  }

  /** 连接存活达到 stableAfterMs：清零重连与熔断计数 */
  protected markStable(): void {
    this.clearStableTimer()
    if (this.stable || !this.socket || this.socket.readyState !== WebSocket.OPEN) return
    this.stable = true
    this.reconnectAttempts = 0
    this.failStreak = 0
    this.haltCount = 0
    this.config.onConnectionStable()
  }

  protected clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer)
      this.stableTimer = null
    }
  }

  protected clearHaltTimer(): void {
    if (this.haltTimer) {
      clearTimeout(this.haltTimer)
      this.haltTimer = null
    }
  }

  /** 熔断：冷却期后只放行 1 次试探连接，失败则冷却翻倍 */
  protected halt(code?: number): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.clearHaltTimer()
    this.haltCount += 1
    const cooldownMs = jitter(
      Math.min(this.config.haltCooldownMs * 2 ** (this.haltCount - 1), this.config.haltCooldownMaxMs)
    )
    this.haltedUntil = Date.now() + cooldownMs
    this.logger.warn('[WebSocketClient] 连续未稳定断开，暂停自动重连', {
      haltCount: this.haltCount,
      cooldownMs,
      code,
    })
    this.haltTimer = window.setTimeout(() => this.releaseHalt(), cooldownMs)
    this.config.onReconnectHalted({ reason: 'unstable', haltCount: this.haltCount, cooldownMs, code })
  }

  protected releaseHalt(): void {
    this.clearHaltTimer()
    this.haltedUntil = 0
    this.failStreak = this.config.failThreshold - 1
    this.reconnectAttempts = 0
    if (!this.manualClose && this.currentUrl) this.connect(this.currentUrl)
  }

  /** 新建实例时继承同一 token 的熔断状态（MessageSocket 重新 start 时使用） */
  public deferConnect(until: number, haltCount: number, url?: string): void {
    this.currentUrl = url || this.config.url
    this.manualClose = false
    this.haltCount = haltCount
    this.haltedUntil = until
    this.initNetworkListener()
    this.clearHaltTimer()
    this.haltTimer = window.setTimeout(() => this.releaseHalt(), Math.max(0, until - Date.now()))
  }

  /**
   * 计划重连
   */
  protected scheduleReconnect(): void {
    if (this.reconnectAttempts >= this.config.maxReconnectAttempts || !this.currentUrl || this.manualClose) {
      if (this.reconnectAttempts >= this.config.maxReconnectAttempts) {
        this.logger.warn('[WebSocketClient] 已达到最大重连次数')
      }
      return
    }

    this.reconnectAttempts += 1
    const delay = jitter(Math.min(this.config.reconnectDelay * this.reconnectAttempts, this.config.reconnectDelayMax))

    this.logger.debug(`[WebSocketClient] 将在 ${delay}ms 后进行第 ${this.reconnectAttempts} 次重连`)

    this.reconnectTimer = window.setTimeout(() => {
      this.connect(this.currentUrl!)
    }, delay)
  }

  /**
   * 断开连接
   */
  public disconnect(): void {
    this.manualClose = true
    this.stopHeartbeat()
    this.removeNetworkListener()
    this.clearStableTimer()
    this.clearHaltTimer()

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    this.closeSocket()

    this.currentUrl = null
    this.reconnectAttempts = 0
  }

  /** 摘除并关闭当前连接（先置空再 close，旧连接的事件会被忽略） */
  protected closeSocket(): void {
    const socket = this.socket
    this.socket = null
    this.stable = false
    this.clearStableTimer()
    socket?.close()
  }

  /**
   * 发送消息
   * @param data 消息数据
   */
  public send(data: string | object): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      this.logger.warn('[WebSocketClient] WebSocket 未连接，无法发送消息')
      return
    }

    const message = typeof data === 'string' ? data : JSON.stringify(data)
    this.socket.send(message)
  }

  /**
   * 处理接收的消息
   * @param data 接收到的数据
   */
  protected handleIncoming(data: string): void {
    if (!data) return

    let message: MessageData
    try {
      message = JSON.parse(data)
    } catch {
      this.logger.warn('[WebSocketClient] 无法解析消息', data)
      return
    }

    if (!message?.type) {
      return
    }

    // 触发匹配的回调
    const matched = this.callbackList.filter((entry) => entry.type === message.type)
    matched.forEach(({ callback }) => {
      try {
        callback(message.data, message)
      } catch (error) {
        this.logger.error('[WebSocketClient] 回调执行失败', error)
      }
    })

    // 调用钩子
    this.onMessage(message)
  }

  /**
   * 启动心跳
   */
  protected startHeartbeat(): void {
    this.stopHeartbeat()

    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return
    }

    this.heartbeatTimer = window.setInterval(() => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        return
      }

      const heartbeatData = this.config.heartbeatMessage()
      this.send(heartbeatData)
    }, this.config.heartbeatInterval)
  }

  /**
   * 停止心跳
   */
  protected stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  /**
   * 注册消息回调
   * @param entry 回调配置
   */
  public on<T = unknown>(type: string, callback: MessageCallback<T>): void
  public on<T = unknown>(entry: MessageCallbackEntry<T>): void
  public on<T = unknown>(typeOrEntry: string | MessageCallbackEntry<T>, callback?: MessageCallback<T>): void {
    const entry: MessageCallbackEntry<T> =
      typeof typeOrEntry === 'string' ? { type: typeOrEntry, callback: callback! } : typeOrEntry

    if (!entry.type || typeof entry.callback !== 'function') {
      this.logger.warn('[WebSocketClient] 无效的回调配置', entry)
      return
    }

    this.callbackList.push(entry as MessageCallbackEntry<unknown>)
  }

  /**
   * 取消注册消息回调
   * @param type 消息类型
   * @param callback 回调函数（可选，如果不传则移除该类型的所有回调）
   */
  public off<T = unknown>(type: string, callback?: MessageCallback<T>): void {
    if (callback) {
      this.callbackList = this.callbackList.filter((entry) => !(entry.type === type && entry.callback === callback))
    } else {
      this.callbackList = this.callbackList.filter((entry) => entry.type !== type)
    }
  }

  /**
   * 清空所有回调
   */
  public clearCallbacks(): void {
    this.callbackList = []
  }

  /**
   * 获取当前连接状态
   */
  public getReadyState(): number {
    return this.socket?.readyState ?? WebSocket.CLOSED
  }

  /**
   * 是否已连接
   */
  public isConnected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN
  }

  // ========== 钩子方法（子类可以重写） ==========

  /**
   * 连接打开时的钩子
   */
  protected onOpen(): void {
    // 子类可以重写
    this.logger.info('[WebSocketClient] 连接打开')
  }

  /**
   * 连接关闭时的钩子
   */
  protected onClose(_event: CloseEvent): void {
    // 子类可以重写
    this.logger.info('[WebSocketClient] 连接打开')
  }

  /**
   * 连接错误时的钩子
   */
  protected onError(_event: Event): void {
    // 子类可以重写
    this.logger.error('[WebSocketClient] 连接错误', _event)
  }

  /**
   * 收到消息时的钩子
   */
  protected onMessage(_message: MessageData): void {
    // 子类可以重写
    this.logger.debug('[WebSocketClient] 收到消息', _message)
  }

  // ========== 网络状态监听 ==========

  /**
   * 网络恢复时的处理函数
   */
  protected handleOnline = (): void => {
    this.logger.info('[WebSocketClient] 网络已恢复')

    // 如果是手动关闭的，不自动重连
    if (this.manualClose) {
      return
    }

    // 如果已连接，无需重连
    if (this.isConnected()) {
      return
    }

    // 熔断中：只放行 1 次试探（不清空熔断计数）
    if (Date.now() < this.haltedUntil) {
      this.releaseHalt()
      return
    }

    // 重置重连计数，立即重连
    this.reconnectAttempts = 0

    // 清除可能存在的重连定时器
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    // 立即尝试重连
    if (this.currentUrl && this.config.autoReconnect) {
      this.logger.info('[WebSocketClient] 网络恢复，立即尝试重连')
      this.connect(this.currentUrl)
    }
  }

  /**
   * 网络断开时的处理函数
   */
  protected handleOffline = (): void => {
    this.logger.info('[WebSocketClient] 网络已断开')

    // 清除重连定时器，避免在无网络时浪费重连尝试
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  /**
   * 初始化网络状态监听
   */
  protected initNetworkListener(): void {
    if (typeof window === 'undefined' || this.networkListenerInitialized) {
      return
    }

    if (!this.config.enableNetworkListener) {
      return
    }

    window.addEventListener('online', this.handleOnline)
    window.addEventListener('offline', this.handleOffline)
    this.networkListenerInitialized = true
    this.logger.debug('[WebSocketClient] 已初始化网络状态监听')
  }

  /**
   * 移除网络状态监听
   */
  protected removeNetworkListener(): void {
    if (typeof window === 'undefined' || !this.networkListenerInitialized) {
      return
    }

    window.removeEventListener('online', this.handleOnline)
    window.removeEventListener('offline', this.handleOffline)
    this.networkListenerInitialized = false
    this.logger.debug('[WebSocketClient] 已移除网络状态监听')
  }
}
