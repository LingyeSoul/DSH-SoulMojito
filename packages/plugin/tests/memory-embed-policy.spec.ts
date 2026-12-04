/**
 * `PUT memory/embed` destination policy (2026-12).
 *
 * This row is the one place where a caller-supplied URL is later paired with the
 * operator's own credential: `memory-embed.ts` attaches
 * `Authorization: Bearer ${env[apiKeyEnv]}` to whatever `baseURL` was stored.
 * A key-bearing endpoint must therefore be a public HTTPS host; loopback stays
 * available only for the keyless local-proxy form. The test drives the real
 * route handler against a temporary data root (no network).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TavernStore } from '../../tavern-store/src/index.js'
import { handleMemoryEmbedApi } from '../src/http/memory.js'

let home: string
let priorDshHome: string | undefined
let store: TavernStore

function requestDouble(body: unknown) {
  const listeners = new Map<string, (value?: unknown) => void>()
  return {
    headers: { 'content-type': 'application/json' },
    on(event: string, listener: (value?: unknown) => void) {
      listeners.set(event, listener)
      if (event === 'end') {
        if (body !== undefined) listeners.get('data')?.(Buffer.from(JSON.stringify(body)))
        listener()
      }
      return undefined
    },
    destroy: () => undefined,
  }
}

function responseDouble() {
  const chunks: string[] = []
  const response = {
    statusCode: 0,
    writableEnded: false,
    setHeader: () => undefined,
    end: (body?: string) => {
      if (body !== undefined) chunks.push(body)
      response.writableEnded = true
    },
    json: () => JSON.parse(chunks.join('')) as Record<string, unknown>,
  }
  return response
}

async function putEmbedding(body: unknown) {
  const response = responseDouble()
  await handleMemoryEmbedApi(requestDouble(body) as never, response as never, 'memory/embed', 'PUT', store)
  return { status: response.statusCode, body: response.json() }
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'memory-embed-policy-'))
  priorDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  store = await TavernStore.open(path.join(home, 'soulmojito'))
})

afterEach(async () => {
  if (priorDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = priorDshHome
  await rm(home, { recursive: true, force: true })
})

describe('memory/embed destination policy', () => {
  it('rejects a private address that would receive the operator key', async () => {
    const result = await putEmbedding({
      baseURL: 'https://192.168.10.20/v1',
      apiKeyEnv: 'EMBED_API_KEY',
      model: 'text-embedding',
    })
    expect(result.status).toBe(400)
    expect(result.body).toMatchObject({ ok: false, reason: 'private-address' })
    expect(String(result.body.message)).toContain('192.168.10.20')
  })

  it('rejects a loopback endpoint when a key is configured', async () => {
    const result = await putEmbedding({
      baseURL: 'http://127.0.0.1:9999/v1',
      apiKeyEnv: 'EMBED_API_KEY',
      model: 'text-embedding',
    })
    expect(result.status).toBe(400)
    expect(result.body).toMatchObject({ ok: false, reason: 'loopback-blocked' })
  })

  it('keeps the keyless loopback proxy form working', async () => {
    const result = await putEmbedding({
      baseURL: 'http://127.0.0.1:9999/v1',
      apiKeyEnv: '',
      model: 'local-proxy-model',
    })
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ ok: true })
    expect((await store.getState()).memoryEmbedding).toMatchObject({
      baseURL: 'http://127.0.0.1:9999/v1',
      apiKeyEnv: '',
    })
  })

  it('accepts a public HTTPS endpoint and persists it', async () => {
    const result = await putEmbedding({
      baseURL: 'https://embed.example.com/v1',
      apiKeyEnv: 'EMBED_API_KEY',
      model: 'text-embedding',
    })
    expect(result.status).toBe(200)
    expect((await store.getState()).memoryEmbedding).toMatchObject({
      baseURL: 'https://embed.example.com/v1',
      apiKeyEnv: 'EMBED_API_KEY',
    })
  })

  it('rejects a baseURL that is not an absolute URL', async () => {
    const result = await putEmbedding({ baseURL: 'not a url', apiKeyEnv: '', model: 'm' })
    expect(result.status).toBe(400)
    expect(String(result.body.message)).toContain('invalid baseURL')
  })
})
