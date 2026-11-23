import { describe, expect, it } from 'vitest'
import { IM_SEND_ATTEMPTS, imSendRetryDelayMs, withImSendRetry } from '../src/im/send-retry.js'

interface RetryHarness {
  waits: number[]
  retries: Array<{ failedAttempt: number; delayMs: number }>
}

function runWith(
  results: ReadonlyArray<{ ok: true; value: string } | { ok: false; error: Error }>,
  isRetryable: (error: unknown) => boolean,
): { result: Promise<string>; harness: RetryHarness } {
  const harness: RetryHarness = { waits: [], retries: [] }
  let index = 0
  const result = withImSendRetry({
    attempts: IM_SEND_ATTEMPTS,
    baseDelayMs: 10,
    run: async () => {
      const entry = results[Math.min(index, results.length - 1)]
      index += 1
      if (entry === undefined) throw new Error('the synthetic result list is empty')
      if (entry.ok) return entry.value
      throw entry.error
    },
    isRetryable,
    sleep: async (ms) => { harness.waits.push(ms) },
    onRetry: (_error, failedAttempt, delayMs) => { harness.retries.push({ failedAttempt, delayMs }) },
  })
  return { result, harness }
}

describe('outbound IM send retry', () => {
  it('returns the first success without waiting', async () => {
    const { result, harness } = runWith([{ ok: true, value: 'sent' }], () => true)
    await expect(result).resolves.toBe('sent')
    expect(harness.waits).toEqual([])
    expect(harness.retries).toEqual([])
  })

  it('retries a transient failure twice with exponential backoff and keeps the success', async () => {
    const error = new Error('synthetic transient')
    const { result, harness } = runWith([
      { ok: false, error },
      { ok: false, error },
      { ok: true, value: 'sent-after-retries' },
    ], () => true)
    await expect(result).resolves.toBe('sent-after-retries')
    expect(harness.waits).toEqual([10, 20])
    expect(harness.retries).toEqual([
      { failedAttempt: 1, delayMs: 10 },
      { failedAttempt: 2, delayMs: 20 },
    ])
  })

  it('throws a non-retryable error on the first attempt', async () => {
    const error = new Error('synthetic bad target')
    const { result, harness } = runWith([{ ok: false, error }], () => false)
    await expect(result).rejects.toBe(error)
    expect(harness.waits).toEqual([])
  })

  it('stops after the configured attempts and rethrows the last error', async () => {
    const first = new Error('synthetic first')
    const last = new Error('synthetic last')
    const { result, harness } = runWith([
      { ok: false, error: first },
      { ok: false, error: last },
    ], () => true)
    await expect(result).rejects.toBe(last)
    expect(harness.waits).toEqual([10, 20])
  })

  it('computes the documented backoff sequence', () => {
    expect(imSendRetryDelayMs(500, 1)).toBe(500)
    expect(imSendRetryDelayMs(500, 2)).toBe(1000)
  })
})
