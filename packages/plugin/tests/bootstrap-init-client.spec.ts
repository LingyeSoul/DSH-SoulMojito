/**
 * Client bootstrap split (2026-12-04): the GET payload is read-only, so the
 * workspace directories and the regex ownership migration moved to
 * `POST bootstrap/init`. The client must fire that POST exactly once per panel
 * session (the bootstrap poll re-runs `refreshBootstrap` every few seconds) and
 * must never let a failing init surface as a panel error: the GET result is
 * already authoritative for rendering.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const storeSource = readFileSync(join(here, '../client-src/50-store-core.js'), 'utf8')

interface RefreshHelpers {
  ensureBootstrapInit(): Promise<void>
  refreshBootstrap(): Promise<Record<string, unknown> | undefined>
}

interface ApiCall {
  path: string
  options: { method?: string; body?: string } | undefined
}

function closingBraceOf(text: string, braceAt: number): number {
  let depth = 0
  for (let index = braceAt; index < text.length; index += 1) {
    const char = text[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** Extracts the init/refresh pair from the shipped fragment, in fragment order. */
function refreshHelpers(options: {
  api: (path: string, request?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Record<string, unknown>>
  warn: (message: string, error: unknown) => void
  update: (patch: Record<string, unknown>) => void
  syncModPanelSections: (payload: Record<string, unknown>) => void
}): RefreshHelpers {
  const start = storeSource.indexOf('let bootstrapInitPromise = null')
  expect(start).toBeGreaterThanOrEqual(0)
  const refreshAt = storeSource.indexOf('async function refreshBootstrap() {', start)
  expect(refreshAt).toBeGreaterThan(start)
  const refreshEnd = closingBraceOf(storeSource, storeSource.indexOf('{', refreshAt))
  expect(refreshEnd).toBeGreaterThan(refreshAt)
  const block = storeSource.slice(start, refreshEnd + 1)
  return new Function(
    'api',
    'jsonHeaders',
    'update',
    'syncModPanelSections',
    'console',
    `${block}\nreturn { ensureBootstrapInit, refreshBootstrap }`,
  )(
    options.api,
    () => ({ 'content-type': 'application/json' }),
    options.update,
    options.syncModPanelSections,
    { warn: options.warn },
  ) as RefreshHelpers
}

describe('client bootstrap init', () => {
  it('keeps the GET call shape and fires the init POST after the read', () => {
    expect(storeSource).toContain("const result = await api('bootstrap')")
    expect(storeSource).toContain("bootstrapInitPromise = api('bootstrap/init', { method: 'POST', headers: jsonHeaders(), body: '{}' })")
    const refreshAt = storeSource.indexOf('const result = await api(\'bootstrap\')')
    // Search after the definition so the `function ensureBootstrapInit()` text
    // cannot satisfy the ordering check.
    const initCallAt = storeSource.indexOf('\n        await ensureBootstrapInit()', refreshAt)
    expect(initCallAt).toBeGreaterThan(refreshAt)
  })

  it('fires the init once across repeated refreshes', async () => {
    const calls: ApiCall[] = []
    const helpers = refreshHelpers({
      api: (path, request) => {
        calls.push({ path, options: request })
        return Promise.resolve(path === 'bootstrap' ? { ok: true, storeRevision: 'r1' } : { ok: true })
      },
      warn: () => {},
      update: () => {},
      syncModPanelSections: () => {},
    })

    await helpers.refreshBootstrap()
    await helpers.refreshBootstrap()
    await helpers.refreshBootstrap()

    expect(calls.filter((call) => call.path === 'bootstrap')).toHaveLength(3)
    expect(calls.filter((call) => call.path === 'bootstrap/init')).toHaveLength(1)
    expect(calls.find((call) => call.path === 'bootstrap/init')?.options?.method).toBe('POST')
  })

  it('treats a missing init route as a host compatibility case, not a panel error', async () => {
    const calls: ApiCall[] = []
    const warnings: string[] = []
    const helpers = refreshHelpers({
      api: (path, request) => {
        calls.push({ path, options: request })
        if (path === 'bootstrap/init') return Promise.reject(Object.assign(new Error('route not found'), { status: 404 }))
        return Promise.resolve({ ok: true, storeRevision: 'r1' })
      },
      warn: (message) => { warnings.push(message) },
      update: () => {},
      syncModPanelSections: () => {},
    })

    await expect(helpers.refreshBootstrap()).resolves.toMatchObject({ storeRevision: 'r1' })
    expect(calls.filter((call) => call.path === 'bootstrap/init')).toHaveLength(1)
    expect(warnings).toEqual([])
  })

  it('logs a real init failure without failing the panel read', async () => {
    const warnings: string[] = []
    const helpers = refreshHelpers({
      api: (path) => {
        if (path === 'bootstrap/init') return Promise.reject(Object.assign(new Error('store busy'), { status: 500 }))
        return Promise.resolve({ ok: true, storeRevision: 'r2' })
      },
      warn: (message) => { warnings.push(message) },
      update: () => {},
      syncModPanelSections: () => {},
    })

    await expect(helpers.refreshBootstrap()).resolves.toMatchObject({ storeRevision: 'r2' })
    expect(warnings).toEqual(['dsh-soulmojito: bootstrap init failed'])
  })
})
