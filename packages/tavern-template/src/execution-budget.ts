/**
 * Execution budget for one sandboxed template render.
 *
 * A card template is untrusted input, and `Script.runInContext` alone bounds only
 * the synchronous span it is currently evaluating: a `while (true) {}` that
 * starts after a host-resolved `await` runs outside any vm frame, so a `timeout`
 * option never sees it (measured: such a render had to be killed externally).
 *
 * The render therefore runs in two cooperating bounds:
 * 1. an in-context settle driver keeps the `await` chain inside the vm, so every
 *    continuation is evaluated by a `runInContext` call carrying the REMAINING
 *    budget — a synchronous loop in a continuation is interrupted by the vm;
 * 2. the host-side loop refuses another span once the wall clock passes the
 *    deadline, so a render that merely waits on the host also ends.
 *
 * Both paths raise `TemplateExecutionTimeoutError`; a render never degrades into
 * returning the template source.
 */

import vm from 'node:vm'

/** Wall-clock budget for one sandboxed render (synchronous span, every awaited
 *  continuation, and the time spent waiting for the host). */
export const TEMPLATE_EXEC_TIMEOUT_MS = 2_000

/** Upper bound on drain iterations; a context that only queues microtasks hits this. */
const MAX_RENDER_CONTINUATIONS = 10_000

/**
 * Raised when a render exhausts {@link TEMPLATE_EXEC_TIMEOUT_MS}. It is never
 * softened into the template source: the caller sees a failure.
 */
export class TemplateExecutionTimeoutError extends Error {
  readonly limitMs: number

  constructor(limitMs: number, detail: string) {
    super(`template execution exceeded the ${limitMs}ms wall-clock budget (${detail})`)
    this.name = 'TemplateExecutionTimeoutError'
    this.limitMs = limitMs
  }
}

/**
 * Settles inside the context realm: the `await` chain stays in the vm, so a
 * synchronous loop that starts after a host-resolved `await` still runs inside
 * a vm frame and stays interruptible through `timeout`.
 */
const SETTLE_DRIVER_SOURCE = `(function () {
  var job = __dshTemplateJob
  var env = __dshTemplateEnv
  var report = __dshTemplateReport
  delete __dshTemplateJob
  delete __dshTemplateEnv
  delete __dshTemplateReport
  var settled = false
  function finish(ok, value, error) {
    if (settled) return
    settled = true
    report(ok ? 1 : 0, value, error)
  }
  try {
    var result = job(env)
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
      result.then(
        function (value) { finish(1, value, null) },
        function (error) { finish(0, null, error) },
      )
    } else {
      finish(1, result, null)
    }
  } catch (error) {
    finish(0, null, error)
  }
})()`

const SETTLE_DRIVER = new vm.Script(SETTLE_DRIVER_SOURCE, { filename: 'tavern-template-driver.js' })

/** Evaluated only to drain the context queue under the remaining budget. */
const DRAIN_SCRIPT = new vm.Script('void 0', { filename: 'tavern-template-drain.js' })

const TEMPLATE_JOB_KEY = '__dshTemplateJob'
const TEMPLATE_ENV_KEY = '__dshTemplateEnv'
const TEMPLATE_REPORT_KEY = '__dshTemplateReport'

function isVmTimeout(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || !('code' in error)) return false
  return error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
}

/**
 * Runs a compiled template factory and drains its continuations inside the vm
 * until it settles or the wall-clock budget runs out.
 *
 * Every `runInContext` call carries the remaining budget as `timeout`
 * (interrupting a synchronous loop in the current span or in a microtask the
 * drain runs), and the loop refuses another span once the deadline passes so a
 * render that merely waits on the host also ends.
 */
export async function runFactoryBounded(
  context: vm.Context,
  factory: unknown,
  env: Record<string, unknown>,
  detail: string,
): Promise<unknown> {
  // Single-slot latch: a settlement that lands before the wait is not lost.
  // lib is ES2022, so `Promise.withResolvers` is unavailable here.
  let resolveSettled: () => void = () => {}
  const settled = new Promise<void>((resolve) => { resolveSettled = resolve })
  let signalled = false

  const outcome: { done: boolean; ok: boolean; value: unknown; error: unknown } = {
    done: false,
    ok: false,
    value: undefined,
    error: undefined,
  }
  context[TEMPLATE_JOB_KEY] = factory
  context[TEMPLATE_ENV_KEY] = env
  Object.defineProperty(context, TEMPLATE_REPORT_KEY, {
    value: (ok: unknown, value: unknown, error: unknown): void => {
      if (outcome.done) return
      outcome.done = true
      outcome.ok = ok === 1
      outcome.value = value
      outcome.error = error
      if (!signalled) {
        signalled = true
        resolveSettled()
      }
    },
    writable: true,
    enumerable: false,
    configurable: true,
  })

  const deadline = Date.now() + TEMPLATE_EXEC_TIMEOUT_MS
  const expire = (reason: string): TemplateExecutionTimeoutError =>
    new TemplateExecutionTimeoutError(TEMPLATE_EXEC_TIMEOUT_MS, `${detail}; ${reason}`)

  const runSpan = (script: vm.Script, budget: number): void => {
    try {
      script.runInContext(context, { timeout: budget })
    } catch (error) {
      if (isVmTimeout(error)) throw expire('the template kept running past the deadline')
      throw error
    }
  }

  runSpan(SETTLE_DRIVER, deadline - Date.now())
  for (let round = 0; !outcome.done; round += 1) {
    if (round >= MAX_RENDER_CONTINUATIONS) throw expire('the template never settled')
    if (deadline - Date.now() <= 0) throw expire('the template was still waiting on the host')
    // A host-settled promise only becomes runnable after the host had a turn, so
    // yield host-side before draining. `setImmediate` is enough for a host
    // microtask to land, and costs nothing when the gate already resolved.
    await Promise.race([settled, new Promise<void>((resolve) => { setImmediate(resolve) })])
    const left = deadline - Date.now()
    if (left <= 0) throw expire('the template was still waiting on the host')
    runSpan(DRAIN_SCRIPT, left)
  }
  if (!outcome.ok) throw outcome.error
  return outcome.value
}
