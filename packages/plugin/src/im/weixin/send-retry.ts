/**
 * Which Weixin send failures the outbound queue may retry automatically.
 *
 * The rule is transport-only: timeouts, network errors, HTTP 408/425/429 and
 * 5xx are worth another attempt. Business `ret`/`errcode` rejections, stale
 * tokens, protocol-shape errors and media upload failures are deterministic
 * (media upload has its own bounded retry) and must surface to the caller.
 *
 * Retrying a part is at-least-once at the platform boundary: a response may be
 * lost after iLink accepted the message, so a retry can duplicate that part.
 * The alternative (handing every transport blip to the model) produced the
 * 57-call resend storm recorded in 2026-10-31-weixin-send-throttle.
 */

import { WeixinApiError } from './api.js'
import { WeixinMediaError } from './media.js'

/** True for transient transport failures only. */
export function isRetryableWeixinSendFailure(error: unknown): boolean {
  if (error instanceof WeixinMediaError) return false
  if (!(error instanceof WeixinApiError)) return false
  if (error.code !== 'WEIXIN_HTTP') return false
  if (error.timedOut) return true
  if (error.status === undefined) return true
  return error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500
}
