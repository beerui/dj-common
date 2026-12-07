/**
 * SharedWorker 相关类型定义
 * 定义标签页和 Worker 之间的消息协议
 */

import type { WebSocketConfig } from './WebSocketClient'

/**
 * 标签页到 Worker 的消息类型
 */
export enum TabToWorkerMessageType {
  /** 初始化连接 */
  TAB_INIT = 'TAB_INIT',
  /** 发送消息到服务器 */
  TAB_SEND = 'TAB_SEND',
  /** 标签页可见性变化 */
  TAB_VISIBILITY = 'TAB_VISIBILITY',
  /** 注册消息回调 */
  TAB_REGISTER_CALLBACK = 'TAB_REGISTER_CALLBACK',
  /** 取消注册消息回调 */
  TAB_UNREGISTER_CALLBACK = 'TAB_UNREGISTER_CALLBACK',
  /** 断开连接 */
  TAB_DISCONNECT = 'TAB_DISCONNECT',
  /** PING 心跳 */
  TAB_PING = 'TAB_PING',
  /** 强制关闭 Worker（用于退出登录/强制重置连接） */
  TAB_FORCE_SHUTDOWN = 'TAB_FORCE_SHUTDOWN',
  /** 强制重置 Worker 状态（断开 WebSocket 但不终止 Worker） */
  TAB_FORCE_RESET = 'TAB_FORCE_RESET',
  /** 网络已恢复（通知 Worker 重试连接） */
  TAB_NETWORK_ONLINE = 'TAB_NETWORK_ONLINE',
  /** 声明某个 token 已失效（Worker 断开并停止用它重连） */
  TAB_REVOKE = 'TAB_REVOKE',
}

/**
 * Worker 到标签页的消息类型
 */
export enum WorkerToTabMessageType {
  /** Worker 已就绪 */
  WORKER_READY = 'WORKER_READY',
  /** 服务器消息 */
  WORKER_MESSAGE = 'WORKER_MESSAGE',
  /** WebSocket 已连接 */
  WORKER_CONNECTED = 'WORKER_CONNECTED',
  /** WebSocket 已断开 */
  WORKER_DISCONNECTED = 'WORKER_DISCONNECTED',
  /** 连接错误 */
  WORKER_ERROR = 'WORKER_ERROR',
  /** 身份冲突警告 */
  WORKER_AUTH_CONFLICT = 'WORKER_AUTH_CONFLICT',
  /** PONG 响应 */
  WORKER_PONG = 'WORKER_PONG',
  /** 标签页不存在（需要重新初始化） */
  WORKER_TAB_NOT_FOUND = 'WORKER_TAB_NOT_FOUND',
  /** 自动重连已熔断，或当前 token 已被声明失效 */
  WORKER_RECONNECT_HALTED = 'WORKER_RECONNECT_HALTED',
}

/**
 * 标签页到 Worker 的消息
 */
export interface TabToWorkerMessage {
  /** 消息类型 */
  type: TabToWorkerMessageType
  /** 消息负载 */
  payload?: unknown
  /** 标签页ID */
  tabId: string
  /** 时间戳 */
  timestamp: number
}

/**
 * Worker 到标签页的消息
 */
export interface WorkerToTabMessage {
  /** 消息类型 */
  type: WorkerToTabMessageType
  /** 消息负载 */
  payload?: unknown
  /** 时间戳 */
  timestamp: number
}

/**
 * 初始化负载
 */
export interface InitPayload {
  /** WebSocket 服务器地址 */
  url: string
  /** 用户ID */
  userId: string
  /** 认证令牌 */
  token: string
  /** 标签页是否可见 */
  isVisible: boolean
  /** WebSocket 配置 */
  config: WebSocketConfig
  /** SharedWorker 空闲超时时间（毫秒） */
  sharedWorkerIdleTimeout?: number
}

/**
 * 发送消息负载
 */
export interface SendPayload {
  /** 消息数据 */
  data: string | object
}

/**
 * 可见性变化负载
 */
export interface VisibilityPayload {
  /** 是否可见 */
  isVisible: boolean
}

/**
 * 注册回调负载
 */
export interface RegisterCallbackPayload {
  /** 消息类型 */
  type: string
  /** 回调ID（用于取消注册） */
  callbackId: string
  /** 是否跳过历史消息回放 */
  skipHistoryMessage?: boolean
}

/**
 * 取消注册回调负载
 */
export interface UnregisterCallbackPayload {
  /** 消息类型 */
  type: string
  /** 回调ID（可选，如果不传则移除该类型的所有回调） */
  callbackId?: string
}

/**
 * 服务器消息负载
 */
export interface ServerMessagePayload {
  /** 原始消息数据 */
  data: string
  /** 解析后的消息对象 */
  message: {
    type: string
    data: unknown
    meta?: Record<string, unknown>
    timestamp?: number
  }
}

/**
 * 错误负载
 */
export interface ErrorPayload {
  /** 错误消息 */
  message: string
  /** 错误详情 */
  error?: unknown
}

/**
 * 作废 token 负载
 */
export interface RevokePayload {
  /** 已失效的认证令牌 */
  token: string
}

/**
 * 重连熔断信息
 */
export interface ReconnectHaltInfo {
  /** unstable：连续未稳定断开；revoked：token 已被声明失效 */
  reason: 'unstable' | 'revoked'
  /** 连续熔断次数 */
  haltCount: number
  /** 本次冷却时长（毫秒），revoked 时为 0 */
  cooldownMs: number
  /** 最近一次关闭码 */
  code?: number
  /** 最近一次连接存活时长（毫秒），从未打开时为 -1 */
  liveMs?: number
}

/**
 * 身份冲突负载
 */
export interface AuthConflictPayload {
  /** 当前连接的用户ID */
  currentUserId: string
  /** 新标签页尝试连接的用户ID */
  newUserId: string
  /** 警告消息 */
  message: string
}

/**
 * 标签页信息
 */
export interface TabInfo {
  /** MessagePort 实例 */
  port: MessagePort
  /** 标签页ID */
  tabId: string
  /** 是否可见 */
  isVisible: boolean
  /** 注册的消息类型 */
  registeredTypes: Set<string>
  /** 回调ID映射表（callbackId -> type） */
  callbackMap: Map<string, string>
  /** 回调配置映射表（callbackId -> skipHistoryMessage） */
  callbackConfigMap: Map<string, boolean>
}

/**
 * 连接模式
 */
export type ConnectionMode = 'auto' | 'sharedWorker' | 'visibility' | 'normal'

/**
 * SharedWorker 配置
 */
export interface SharedWorkerConfig {
  /** 连接模式，默认 'auto' */
  connectionMode?: ConnectionMode
  /** SharedWorker 空闲超时时间（毫秒），默认 30000 */
  sharedWorkerIdleTimeout?: number
}
