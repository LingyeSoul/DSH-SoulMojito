/**
 * Bounded retry policy for outbound IM parts.
 *
 * Retrying is the plugin's job: the model must not resend a message after a
 * transient transport failure (decision 2026-11-23-im-send-auto-retry). Each
 * adapter retries one already-split part at a time, so parts that were already
 * delivered are never sent twice by this layer.
 *
 * Only failures classified as transient by the channel may be retried. Bad
 * targets, unsupported media, platform business rejections and throttling are
 * deterministic and surface immediately.
 */

/** Send attempts per part, including the first attempt. */
export const IM_SEND_ATTEMPTS = 3

/** First retry waits this long; the next waits twice as long. */
export const IM_SEND_RETRY_BASE_DELAY_MS = 500

export interface ImSendRetryOptions<T> {
  attempts: number
  baseDelayMs: number
  run: () => Promise<T>
  /** Channel-specific transient classification; non-retryable errors throw at once. */
  isRetryable: (error: unknown) => boolean
  sleep: (ms: number) => Promise<void>
  /** Called before every retry so the failure and the backoff stay visible. */
  onRetry: (error: unknown, failedAttempt: number, delayMs: number) => void
}

/** Delay after failure number `failedAttempt` (1-based): base, 2×base, … */
export function imSendRetryDelayMs(baseDelayMs: number, failedAttempt: number): number {
  return baseDelayMs * 2 ** Math.max(0, failedAttempt - 1)
}

/** Run an outbound send part at most `attempts` times, retrying transient errors. */
export async function withImSendRetry<T>(options: ImSendRetryOptions<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await options.run()
    } catch (error) {
      if (attempt >= options.attempts || !options.isRetryable(error)) throw error
      const delayMs = imSendRetryDelayMs(options.baseDelayMs, attempt)
      options.onRetry(error, attempt, delayMs)
      await options.sleep(delayMs)
    }
  }
}

/** Default backoff sleep; callers under test inject an immediate or clock-driven sleep. */
export function imSendRetrySleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}
