/**
 * 普通 HTTP 附件的入站下载（QQ 等平台给的是 CDN 直链，不加密）。
 *
 * 微信走自己的 CDN + AES 流程（`weixin/media.ts`）；这里只处理「GET 一个 URL
 * 拿到字节，落进媒体仓库」的最小路径，给 QQ 用。
 *
 * 纪律：
 * 1. 大小上限先看 `content-length`，再按实际字节复核；超限直接拒绝，不落盘。
 * 2. 扩展名只从文件名/URL 路径/content-type 推断，且必须过媒体仓库的白名单。
 * 3. 失败抛结构化错误，调用方只 warn 并保留不带 localPath 的 ref。
 * 4. 地址先过 `decideCustomApiTarget`：私网、元数据端点、单标签主机一律拒绝，
 *    且 `redirect: 'error'`——平台给的直链不能靠跳转绕到策略没检查过的地方。
 *    loopback 默认也拒绝；只有部署在环境里声明
 *    `DSH_SOULMOJITO_IM_MEDIA_ALLOW_LOOPBACK_ORIGIN=<origin>`（同一变量也认旧
 *    前缀 `DSH_TAVERN_`）且地址与它完全同源时才放行——平台消息不能自己打开
 *    这个开关。非法值在调用时抛错，不静默忽略。
 */

import type { ImMediaKind, ImMediaRef } from './types.js'
import type { ImMediaStore } from './media-store.js'
import { isImMediaExtension } from './media-store.js'
import { decideCustomApiTarget } from '../frontend-target-policy.js'
import { envCompat } from '../env-compat.js'

export type ImMediaFetchErrorCode = 'IM_MEDIA_FETCH_HTTP' | 'IM_MEDIA_FETCH_TOO_LARGE' | 'IM_MEDIA_FETCH_BAD_URL'

export class ImMediaFetchError extends Error {
  readonly code: ImMediaFetchErrorCode

  constructor(code: ImMediaFetchErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ImMediaFetchError'
    this.code = code
  }
}

export interface InboundMediaFetchOptions {
  channel: string
  accountId: string
  media: ImMediaStore
  /** 单文件上限（字节）。 */
  maxBytes: number
  timeoutMs: number
  /**
   * 部署声明的本地桥接 origin（`DSH_SOULMOJITO_IM_MEDIA_ALLOW_LOOPBACK_ORIGIN`）。
   *
   * 入站附件地址来自平台消息，因此 loopback 默认拒绝；只有操作者在宿主环境里
   * 明确声明「这个 origin 是我的本地桥」时才放行，且仅限该 origin——平台消息
   * 无法自己打开这个开关。缺省（undefined）表示不声明，loopback 一律拒绝。
   */
  allowLoopbackOrigin?: URL
  signal?: AbortSignal
}

/**
 * 读取操作者声明的本地桥接 origin。非法值立刻抛错，绝不静默忽略——否则
 * 运维会以为放行已生效。
 */
export function resolveImMediaLoopbackOrigin(): URL | undefined {
  const raw = envCompat('IM_MEDIA_ALLOW_LOOPBACK_ORIGIN')?.trim()
  if (raw === undefined || raw === '') return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch (cause) {
    throw new ImMediaFetchError(
      'IM_MEDIA_FETCH_BAD_URL',
      'DSH_SOULMOJITO_IM_MEDIA_ALLOW_LOOPBACK_ORIGIN is not a valid absolute URL',
      { cause },
    )
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ImMediaFetchError(
      'IM_MEDIA_FETCH_BAD_URL',
      `DSH_SOULMOJITO_IM_MEDIA_ALLOW_LOOPBACK_ORIGIN uses protocol '${url.protocol}'; expected http(s)`,
    )
  }
  if (url.username !== '' || url.password !== '') {
    throw new ImMediaFetchError(
      'IM_MEDIA_FETCH_BAD_URL',
      'DSH_SOULMOJITO_IM_MEDIA_ALLOW_LOOPBACK_ORIGIN must not contain credentials',
    )
  }
  return url
}

const EXTENSION_BY_TYPE: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/amr': 'amr',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'application/json': 'json',
  'application/zip': 'zip',
}

const FALLBACK_EXTENSION: Readonly<Record<ImMediaKind, string>> = {
  image: 'png',
  video: 'mp4',
  voice: 'mp3',
  file: 'txt',
}

/** 下载一条附件并落盘；返回带 `localPath` 的 ref。 */
export async function fetchInboundMedia(
  ref: ImMediaRef,
  options: InboundMediaFetchOptions,
): Promise<ImMediaRef> {
  if (ref.url === undefined) return ref
  const url = parseHttpUrl(ref.url, options.allowLoopbackOrigin)
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, options.timeoutMs)
  timer.unref?.()
  const onAbort = (): void => { controller.abort() }
  if (options.signal !== undefined) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    // `redirect: 'error'` keeps a platform-supplied URL from being steered by a
    // redirect to a destination the policy check never saw.
    const response = await fetch(url, { signal: controller.signal, redirect: 'error' })
    if (!response.ok) {
      throw new ImMediaFetchError(
        'IM_MEDIA_FETCH_HTTP',
        `downloading ${ref.kind} ${url.host} failed with HTTP ${response.status}`,
      )
    }
    const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10)
    if (Number.isSafeInteger(declared) && declared > options.maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new ImMediaFetchError(
        'IM_MEDIA_FETCH_TOO_LARGE',
        `the remote ${ref.kind} declares ${declared} bytes; the cap is ${options.maxBytes} bytes`,
      )
    }
    const bytes = await readBoundedBody(response, options.maxBytes, ref.kind)
    if (bytes.byteLength === 0) {
      throw new ImMediaFetchError('IM_MEDIA_FETCH_HTTP', `the remote ${ref.kind} is empty`)
    }
    const extension = extensionOf(ref, url, response.headers.get('content-type'))
    const localPath = await options.media.save({
      channel: options.channel,
      accountId: options.accountId,
      bytes,
      extension,
      ...(ref.name === undefined ? {} : { originalName: ref.name }),
    })
    return { ...ref, localPath }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 边读边计数的 body 读取：`content-length` 缺失或虚报时也只在内存里留到上限为止。
 * 超限立刻 cancel 并抛错——与微信下载链路的纪律一致。
 */
async function readBoundedBody(response: Response, cap: number, kind: string): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (reader === undefined) {
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.byteLength > cap) {
      throw new ImMediaFetchError('IM_MEDIA_FETCH_TOO_LARGE', `the remote ${kind} is ${buffer.byteLength} bytes; the cap is ${cap} bytes`)
    }
    return buffer
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > cap) {
        await reader.cancel().catch(() => undefined)
        throw new ImMediaFetchError('IM_MEDIA_FETCH_TOO_LARGE', `the remote ${kind} exceeds ${cap} bytes`)
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/**
 * 附件地址唯一校验点：绝对 http(s)，且必须通过出站目标策略。
 *
 * 入站附件是平台给的任意字符串，不是卡内容，因此同样不允许私网、元数据
 * 端点与单标签主机。loopback 只在 `allowLoopbackOrigin` 与地址 origin 完全
 * 相等时放行（操作者声明的本地桥），其余情况——包括任何
 * `destination.loopback === true` 的结果——一律拒绝。错误信息只带
 * `url.host`，不回显原地址（附件 URL 可能带一次性签名参数）。
 */
function parseHttpUrl(raw: string, allowLoopbackOrigin: URL | undefined): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch (cause) {
    throw new ImMediaFetchError('IM_MEDIA_FETCH_BAD_URL', 'media URL is not a valid absolute URL', { cause })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ImMediaFetchError('IM_MEDIA_FETCH_BAD_URL', `media URL uses protocol '${url.protocol}'; expected http(s)`)
  }
  const operatorOrigin = allowLoopbackOrigin !== undefined && url.origin === allowLoopbackOrigin.origin
  // Inbound attachments are read-only fetches of platform-served bytes, and QQ's
  // CDN is frequently plain http. Judge the DESTINATION (address class), not the
  // scheme: `https-required` is a credential-protection rule for card-owned API
  // keys and does not apply here.
  const destination = decideCustomApiTarget(url, { allowLoopback: operatorOrigin })
  if (!destination.allowed && destination.reason !== 'https-required') {
    throw new ImMediaFetchError(
      'IM_MEDIA_FETCH_BAD_URL',
      `media host '${url.host}' is not an allowed attachment destination (${destination.reason}: ${destination.detail})`,
    )
  }
  // `https-required` is only returned for non-loopback hosts, so an allowed
  // decision is the only place `loopback` is present.
  if (destination.allowed && destination.loopback && !operatorOrigin) {
    throw new ImMediaFetchError(
      'IM_MEDIA_FETCH_BAD_URL',
      `media host '${url.host}' is a loopback destination; inbound attachments may target loopback only through the operator-declared bridge origin`,
    )
  }
  return url
}

/** 扩展名：文件名 > URL 路径 > content-type > 按 kind 兜底。 */
function extensionOf(ref: ImMediaRef, url: URL, contentType: string | null): string {
  for (const candidate of [ref.name, decodeURIComponent(url.pathname)]) {
    if (candidate === undefined || candidate === '') continue
    const match = /\.([A-Za-z0-9]{1,8})$/.exec(candidate)
    if (match === null) continue
    const extension = match[1]!.toLowerCase()
    if (isImMediaExtension(extension)) return extension
  }
  const type = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  const byType = EXTENSION_BY_TYPE[type]
  if (byType !== undefined) return byType
  return FALLBACK_EXTENSION[ref.kind]
}
