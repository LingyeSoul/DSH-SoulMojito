/**
 * Frontend generation bridge (2026-10-22): JSR cards may own an OpenAI-compatible
 * API source (URL + key + model) and call `TavernHelper.generate` / `getModelList`
 * from the sandboxed frontend iframe. JSR proxies those calls through the
 * SillyTavern backend; this module provides the same server-side proxy so the API
 * key never has to travel to an arbitrary page or depend on browser CORS.
 *
 * The bridge is deliberately narrow: /models (GET) and /chat/completions (POST,
 * non-streaming), no redirects, no credentials in the URL, HTTPS only. Literal
 * private/link-local/metadata destinations are rejected by
 * frontend-target-policy.ts, and loopback is denied unless the OPERATOR enables
 * it through the environment — a card supplies its own URL and can never flip
 * that flag for itself. The key is used only in the outgoing request and is
 * redacted from every error message.
 */
import { envCompat } from './env-compat.js'
import {
  decideCustomApiTarget,
  type CustomApiTargetBlockReason,
} from './frontend-target-policy.js'

const REQUEST_TIMEOUT_MS = 180_000
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_PROMPT_CHARS = 2_000_000
const MAX_MESSAGES = 256
const MAX_API_KEY_CHARS = 8192

// The HTTP helper request is the only handle the sandbox has on a generation.
// The client cannot abort its own fetch through postMessage, so the server keeps
// a chat-scoped controller table and resolves stop requests against it.
const activeGenerationControllers = new Map<string, AbortController>()

export function frontendGenerationKey(character: string, chatId: string, generationId: string): string {
  return `${character}\u0000${chatId}\u0000${generationId}`
}

export function registerFrontendGeneration(character: string, chatId: string, generationId: string, controller: AbortController): void {
  activeGenerationControllers.set(frontendGenerationKey(character, chatId, generationId), controller)
}

export function finishFrontendGeneration(character: string, chatId: string, generationId: string, controller: AbortController): void {
  const key = frontendGenerationKey(character, chatId, generationId)
  if (activeGenerationControllers.get(key) === controller) activeGenerationControllers.delete(key)
}

export function abortFrontendGeneration(character: string, chatId: string, generationId: string): boolean {
  const key = frontendGenerationKey(character, chatId, generationId)
  const controller = activeGenerationControllers.get(key)
  if (controller === undefined) return false
  activeGenerationControllers.delete(key)
  controller.abort()
  return true
}

export function abortAllFrontendGenerations(character: string, chatId: string): number {
  const prefix = `${character}\u0000${chatId}\u0000`
  let stopped = 0
  for (const [key, controller] of activeGenerationControllers) {
    if (!key.startsWith(prefix)) continue
    activeGenerationControllers.delete(key)
    controller.abort()
    stopped += 1
  }
  return stopped
}

type ChatRole = 'system' | 'user' | 'assistant'

interface ChatMessage {
  role: ChatRole
  content: string
}

interface CustomApiTarget {
  baseUrl: string
  key: string
  model: string
}

export class FrontendGenerationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FrontendGenerationError'
  }
}

/**
 * Structured destination-policy rejection. Callers may branch on `code` /
 * `reason`; the message is client-visible and never contains the API key.
 */
export class FrontendTargetBlockedError extends FrontendGenerationError {
  readonly code = 'TAVERN_FRONTEND_TARGET_BLOCKED'
  readonly reason: CustomApiTargetBlockReason
  readonly host: string

  constructor(reason: CustomApiTargetBlockReason, host: string, detail: string) {
    super(`custom API target ${host} is blocked: ${reason} [TAVERN_FRONTEND_TARGET_BLOCKED] (${detail})`)
    this.name = 'FrontendTargetBlockedError'
    this.reason = reason
    this.host = host
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function requireText(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string') throw new FrontendGenerationError(`${field} must be a string`)
  const text = value.trim()
  if (text === '') throw new FrontendGenerationError(`${field} must not be empty`)
  if (text.length > maxChars) throw new FrontendGenerationError(`${field} is too long (${text.length} > ${maxChars})`)
  return text
}

function normalizeBaseUrl(url: URL): string {
  if (url.search !== '' || url.hash !== '') {
    throw new FrontendGenerationError('custom_api.apiurl must be a base URL without query or hash parameters')
  }
  let base = url.toString().replace(/\/+$/, '')
  base = base.replace(/\/chat\/completions$/i, '')
  base = base.replace(/\/models$/i, '')
  if (base === '') throw new FrontendGenerationError('custom_api.apiurl must include a host')
  return base
}

/**
 * Operator-only loopback opt-in for the card generation bridge.
 *
 * A card supplies both the URL and the key, so it must never be able to point
 * the host at an arbitrary local port (an unprivileged page could read the
 * response body back). Loopback therefore stays denied unless the DEPLOYMENT
 * declares its local proxy here — the card cannot set a process environment
 * variable. When declared, only that exact origin is reachable, so a key-bearing
 * request can never travel to a different loopback host.
 */
function operatorLoopbackOrigin(): URL | undefined {
  const raw = envCompat('FRONTEND_LOOPBACK_ORIGIN')?.trim()
  if (raw === undefined || raw === '') return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new FrontendGenerationError(`DSH_SOULMOJITO_FRONTEND_LOOPBACK_ORIGIN is not a valid URL: ${raw}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new FrontendGenerationError('DSH_SOULMOJITO_FRONTEND_LOOPBACK_ORIGIN must be an http(s) origin')
  }
  if (url.username !== '' || url.password !== '') {
    throw new FrontendGenerationError('DSH_SOULMOJITO_FRONTEND_LOOPBACK_ORIGIN must not contain credentials')
  }
  return url
}

function parseApiTarget(value: unknown, requireModel: boolean): CustomApiTarget {
  const record = asRecord(value)
  if (record === undefined) throw new FrontendGenerationError('custom_api must be an object')
  const rawUrl = requireText(record.apiurl, 'custom_api.apiurl', 2048)
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new FrontendGenerationError(`custom_api.apiurl is not a valid URL: ${rawUrl}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new FrontendGenerationError('custom_api.apiurl must use https:// (http:// is allowed only for loopback proxies)')
  }
  if (url.username !== '' || url.password !== '') {
    throw new FrontendGenerationError('custom_api.apiurl must not contain credentials; put the key in the API key field')
  }
  if (record.key !== undefined && typeof record.key !== 'string') {
    throw new FrontendGenerationError('custom_api.key must be a string when present')
  }
  const key = typeof record.key === 'string' ? record.key : ''
  if (key.length > MAX_API_KEY_CHARS) {
    throw new FrontendGenerationError(`custom_api.key is too long (${key.length} > ${MAX_API_KEY_CHARS})`)
  }
  if (/[\r\n\u0000]/.test(key)) {
    throw new FrontendGenerationError('custom_api.key must not contain line breaks or NUL characters')
  }
  // Loopback is reachable only through the operator-declared origin; every other
  // destination is judged by the string-only address policy. A key-bearing
  // request therefore cannot reach a loopback host the operator did not declare.
  const loopbackOrigin = operatorLoopbackOrigin()
  const destination = decideCustomApiTarget(url, {
    allowLoopback: loopbackOrigin !== undefined && url.origin === loopbackOrigin.origin,
  })
  if (!destination.allowed) {
    throw new FrontendTargetBlockedError(destination.reason, destination.hostname, destination.detail)
  }
  const model = requireModel
    ? requireText(record.model, 'custom_api.model', 256)
    : (typeof record.model === 'string' ? record.model.trim() : '')
  return { baseUrl: normalizeBaseUrl(url), key, model }
}

function authHeaders(target: CustomApiTarget): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (target.key !== '') headers.authorization = `Bearer ${target.key}`
  return headers
}

function redactSecret(value: string, secret: string): string {
  return secret === '' ? value : value.split(secret).join('[redacted]')
}

function bodySnippet(value: string, secret: string): string {
  const text = redactSecret(value, secret).replace(/\s+/g, ' ').trim()
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

async function requestJson(
  endpoint: string,
  init: RequestInit,
  label: string,
  secret: string,
): Promise<unknown> {
  let response: Response
  const externalSignal = init.signal instanceof AbortSignal ? init.signal : undefined
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  try {
    response = await fetch(endpoint, {
      ...init,
      redirect: 'error',
      signal: externalSignal === undefined ? timeoutSignal : AbortSignal.any([externalSignal, timeoutSignal]),
    })
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw new FrontendGenerationError(`custom API ${label} request failed: ${redactSecret(reason, secret)}`)
  }
  const declaredLength = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    if (response.body !== null) await response.body.cancel().catch(() => undefined)
    throw new FrontendGenerationError(`custom API ${label} response is too large (${declaredLength} bytes)`)
  }
  const text = await response.text()
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new FrontendGenerationError(`custom API ${label} response is too large (${text.length} characters)`)
  }
  if (!response.ok) {
    throw new FrontendGenerationError(
      `custom API ${label} failed: HTTP ${response.status} ${response.statusText}: ${bodySnippet(text, secret)}`,
    )
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new FrontendGenerationError(`custom API ${label} returned invalid JSON: ${bodySnippet(text, secret)}`)
  }
}

function modelIds(payload: unknown): string[] {
  const record = asRecord(payload)
  const list = record === undefined
    ? []
    : (Array.isArray(record.data) ? record.data : (Array.isArray(record.models) ? record.models : []))
  const ids: string[] = []
  for (const entry of list) {
    if (typeof entry === 'string') {
      const id = entry.trim()
      if (id !== '') ids.push(id)
      continue
    }
    const item = asRecord(entry)
    if (item === undefined) continue
    const id = typeof item.id === 'string' ? item.id.trim() : (typeof item.name === 'string' ? item.name.trim() : '')
    if (id !== '') ids.push(id)
  }
  return [...new Set(ids)].sort()
}

/** GET /models against the card-owned API source. */
export async function listCustomApiModels(value: unknown): Promise<string[]> {
  const target = parseApiTarget(value, false)
  const payload = await requestJson(
    `${target.baseUrl}/models`,
    { method: 'GET', headers: authHeaders(target) },
    'models',
    target.key,
  )
  const models = modelIds(payload)
  if (models.length === 0) {
    throw new FrontendGenerationError('custom API /models returned no model ids; check the API URL and key')
  }
  return models.slice(0, 500)
}

function parseRole(value: unknown, fallback: ChatRole): ChatRole {
  return value === 'system' || value === 'user' || value === 'assistant' ? value : fallback
}

function buildMessages(config: Record<string, unknown>): ChatMessage[] {
  const messages: ChatMessage[] = []
  const injects = Array.isArray(config.injects) ? config.injects : []
  for (const entry of injects) {
    const inject = asRecord(entry)
    if (inject === undefined) continue
    if (inject.position === 'none') continue
    if (typeof inject.content !== 'string' || inject.content.trim() === '') continue
    messages.push({ role: parseRole(inject.role, 'system'), content: inject.content })
  }
  const overrides = asRecord(config.overrides)
  const history = asRecord(overrides?.chat_history)
  const prompts = history !== undefined && Array.isArray(history.prompts) ? history.prompts : []
  for (const entry of prompts) {
    const prompt = asRecord(entry)
    if (prompt === undefined) continue
    if (typeof prompt.content !== 'string') {
      throw new FrontendGenerationError('overrides.chat_history.prompts[].content must be a string')
    }
    messages.push({ role: parseRole(prompt.role, 'user'), content: prompt.content })
  }
  const userInput = typeof config.user_input === 'string' ? config.user_input : ''
  if (userInput.trim() !== '') messages.push({ role: 'user', content: userInput })
  if (messages.length === 0) {
    throw new FrontendGenerationError('TavernHelper.generate needs user_input or chat history prompts')
  }
  if (messages.length > MAX_MESSAGES) {
    throw new FrontendGenerationError(`too many prompt messages (${messages.length} > ${MAX_MESSAGES})`)
  }
  const totalChars = messages.reduce((sum, message) => sum + message.content.length, 0)
  if (totalChars > MAX_PROMPT_CHARS) {
    throw new FrontendGenerationError(`prompt is too large (${totalChars} > ${MAX_PROMPT_CHARS} characters)`)
  }
  return messages
}

/**
 * Some OpenAI-compatible providers answer a structured-output prompt with a
 * tool call and `content: null` (finish_reason=tool_calls). JSR cards expect the
 * generated text, so the call arguments are the usable payload; returning them
 * keeps the bridge compatible instead of failing the whole decree plan.
 */
function toolCallArgumentsText(message: Record<string, unknown> | undefined): string {
  if (message === undefined) return ''
  const parts: string[] = []
  const collect = (value: unknown): void => {
    const call = asRecord(value)
    if (call === undefined) return
    const fn = asRecord(call.function)
    const raw = fn?.arguments ?? call.arguments
    if (typeof raw === 'string') {
      if (raw.trim() !== '') parts.push(raw)
      return
    }
    if (raw !== undefined && raw !== null) {
      try {
        const text = JSON.stringify(raw)
        if (text !== undefined) parts.push(text)
      } catch {}
    }
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  for (const call of calls) collect(call)
  collect(message.function_call)
  return parts.join('\n')
}

function completionText(payload: unknown): string {
  const record = asRecord(payload)
  const choices = record !== undefined && Array.isArray(record.choices) ? record.choices : []
  const first = choices.length > 0 ? asRecord(choices[0]) : undefined
  if (first === undefined) {
    throw new FrontendGenerationError('custom API /chat/completions returned no choices')
  }
  const message = asRecord(first.message)
  const content = message?.content
  if (typeof content === 'string' && content.trim() !== '') return content
  if (Array.isArray(content)) {
    const joined = content.map((part) => {
      if (typeof part === 'string') return part
      const item = asRecord(part)
      return item !== undefined && typeof item.text === 'string' ? item.text : ''
    }).join('')
    if (joined.trim() !== '') return joined
  }
  if (typeof first.text === 'string' && first.text.trim() !== '') return first.text
  const toolText = toolCallArgumentsText(message)
  if (toolText.trim() !== '') return toolText
  const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : 'unknown'
  throw new FrontendGenerationError(`custom API /chat/completions returned no text or tool arguments (finish_reason=${finishReason})`)
}

/**
 * Non-streaming `TavernHelper.generate` equivalent. `value` is the card's
 * GenerateConfig; only `custom_api`, `user_input`, `injects` and
 * `overrides.chat_history.prompts` participate. `should_stream` is accepted and
 * served as one final response (the card's default setting is off).
 */
export async function generateWithCustomApi(value: unknown, signal?: AbortSignal): Promise<string> {
  const config = asRecord(value)
  if (config === undefined) throw new FrontendGenerationError('generate config must be an object')
  const target = parseApiTarget(config.custom_api, true)
  const messages = buildMessages(config)
  const payload = await requestJson(
    `${target.baseUrl}/chat/completions`,
    {
      method: 'POST',
      headers: authHeaders(target),
      body: JSON.stringify({ model: target.model, messages, stream: false }),
      ...(signal === undefined ? {} : { signal }),
    },
    'chat/completions',
    target.key,
  )
  const text = completionText(payload)
  if (text.trim() === '') {
    throw new FrontendGenerationError('custom API /chat/completions returned an empty response')
  }
  return text
}

type StreamDelta = (text: string) => void

function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map((part) => {
    if (typeof part === 'string') return part
    const item = asRecord(part)
    return item !== undefined && typeof item.text === 'string' ? item.text : ''
  }).join('')
}

function deltaText(payload: unknown): string {
  const record = asRecord(payload)
  const choices = record !== undefined && Array.isArray(record.choices) ? record.choices : []
  if (choices.length === 0) return ''
  const first = asRecord(choices[0])
  if (first === undefined) return ''
  const delta = asRecord(first.delta)
  if (delta !== undefined) {
    const content = textFromContent(delta.content)
    if (content !== '') return content
  }
  const message = asRecord(first.message)
  if (message !== undefined) {
    const content = textFromContent(message.content)
    if (content !== '') return content
  }
  return typeof first.text === 'string' ? first.text : ''
}

function streamChunkText(line: string, secret: string): string {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed === '[DONE]') return ''
  if (trimmed.startsWith(':') || trimmed.startsWith('event:') || trimmed.startsWith('id:') || trimmed.startsWith('retry:')) return ''
  const raw = trimmed.startsWith('data:') ? trimmed.slice('data:'.length).trim() : trimmed
  if (raw === '' || raw === '[DONE]') return ''
  let payload: unknown
  try {
    payload = JSON.parse(raw) as unknown
  } catch {
    throw new FrontendGenerationError(`custom API stream returned invalid JSON: ${bodySnippet(raw, secret)}`)
  }
  return deltaText(payload)
}

/**
 * Streaming `TavernHelper.generate` equivalent. Returns the final text while
 * forwarding every text delta. The caller owns the abort signal; an aborted
 * request is reported as an explicit error rather than an empty success.
 */
export async function generateWithCustomApiStream(
  value: unknown,
  onDelta: StreamDelta,
  signal: AbortSignal,
): Promise<string> {
  const config = asRecord(value)
  if (config === undefined) throw new FrontendGenerationError('generate config must be an object')
  const target = parseApiTarget(config.custom_api, true)
  const messages = buildMessages(config)
  let response: Response
  try {
    response = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(target),
      body: JSON.stringify({ model: target.model, messages, stream: true }),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
  } catch (cause) {
    if (signal.aborted) throw new FrontendGenerationError('custom API generation was aborted')
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw new FrontendGenerationError(`custom API chat/completions request failed: ${redactSecret(reason, target.key)}`)
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new FrontendGenerationError(
      `custom API chat/completions failed: HTTP ${response.status} ${response.statusText}: ${bodySnippet(text, target.key)}`,
    )
  }
  if (!contentType.includes('text/event-stream')) {
    const text = await response.text()
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new FrontendGenerationError(`custom API chat/completions response is too large (${text.length} characters)`)
    }
    let payload: unknown
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      throw new FrontendGenerationError(`custom API chat/completions returned invalid JSON: ${bodySnippet(text, target.key)}`)
    }
    const finalText = completionText(payload)
    if (finalText.trim() === '') {
      throw new FrontendGenerationError('custom API /chat/completions returned an empty response')
    }
    onDelta(finalText)
    return finalText
  }
  if (response.body === null) {
    throw new FrontendGenerationError('custom API stream has no response body')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        const delta = streamChunkText(line, target.key)
        if (delta !== '') {
          text += delta
          if (text.length > MAX_RESPONSE_BYTES) {
            throw new FrontendGenerationError(`custom API stream is too large (${text.length} characters)`)
          }
          onDelta(delta)
        }
        newline = buffer.indexOf('\n')
      }
    }
    if (buffer.trim() !== '') {
      const delta = streamChunkText(buffer, target.key)
      if (delta !== '') {
        text += delta
        onDelta(delta)
      }
    }
  } finally {
    reader.releaseLock()
  }
  if (signal.aborted) throw new FrontendGenerationError('custom API generation was aborted')
  if (text.trim() === '') {
    throw new FrontendGenerationError('custom API /chat/completions stream returned no text')
  }
  return text
}
