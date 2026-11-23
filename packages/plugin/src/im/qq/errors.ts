/**
 * QQ 通道的结构化错误。独立成文件：出站媒体模块与通道共用同一个错误类，
 * 又不让 `channel.ts` 与媒体模块互相 import（会形成运行期环）。
 */

export type QQChannelErrorCode =
  | 'QQ_BAD_SECRET'
  | 'QQ_BAD_MESSAGE'
  | 'QQ_BAD_TARGET'
  | 'QQ_CLOSED'
  | 'QQ_START_FAILED'
  | 'QQ_START_TIMEOUT'
  | 'QQ_SEND_FAILED'

/** 通道级错误：code 让路由层区分「凭据坏了」与「连接断了」，message 必须可排障。 */
export class QQChannelError extends Error {
  readonly code: QQChannelErrorCode
  /** True for a platform-call failure worth retrying; validation errors stay false. */
  readonly retryable: boolean

  constructor(
    code: QQChannelErrorCode,
    message: string,
    options?: { cause?: unknown; retryable?: boolean },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'QQChannelError'
    this.code = code
    this.retryable = options?.retryable === true
  }
}
