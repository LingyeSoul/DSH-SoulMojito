/**
 * Inbound download destination policy (WeChat media).
 *
 * `media.full_url` arrives from the platform, unlike the operator-configured
 * `cdnBaseUrl`, so it is untrusted input: private, link-local, metadata and
 * single-label hosts are rejected by the shared address policy. Loopback is
 * admitted only when the deployment declares its local bridge origin and the
 * URL is exactly same-origin with it.
 *
 * Errors name only the host and the policy reason: the raw URL carries
 * `encrypted_query_param`, which must not reach a log.
 */

import { envCompat } from '../../env-compat.js'
import { decideCustomApiTarget } from '../../frontend-target-policy.js'
import { WeixinMediaError } from './media.js'

/** Same knob the OneBot/QQ bridge uses: one operator declaration for every IM channel. */
const LOOPBACK_ORIGIN_ENV = 'IM_MEDIA_ALLOW_LOOPBACK_ORIGIN'

function operatorLoopbackOrigin(): URL | undefined {
  const raw = envCompat(LOOPBACK_ORIGIN_ENV)?.trim()
  if (raw === undefined || raw === '') return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch (cause) {
    throw new WeixinMediaError(
      'WEIXIN_MEDIA_DOWNLOAD_FAILED',
      `${LOOPBACK_ORIGIN_ENV} is not a valid absolute URL`,
      { cause },
    )
  }
  return url
}

export function requireDownloadableUrl(raw: string, label: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch (cause) {
    throw new WeixinMediaError(
      'WEIXIN_MEDIA_DOWNLOAD_FAILED',
      `${label} carries a media.full_url that is not an absolute URL`,
      { cause },
    )
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WeixinMediaError(
      'WEIXIN_MEDIA_DOWNLOAD_FAILED',
      `${label} media.full_url uses protocol '${url.protocol}'; expected http(s)`,
    )
  }
  const declared = operatorLoopbackOrigin()
  const operatorOrigin = declared !== undefined && url.origin === declared.origin
  const destination = decideCustomApiTarget(url, { allowLoopback: operatorOrigin })
  // Platform bytes over plain http are still a legitimate CDN download: the
  // `https-required` rule protects operator API keys, not inbound attachments.
  if (!destination.allowed && destination.reason !== 'https-required') {
    throw new WeixinMediaError(
      'WEIXIN_MEDIA_DOWNLOAD_FAILED',
      `${label} media.full_url host '${url.host}' is not an allowed download destination (${destination.reason}: ${destination.detail})`,
    )
  }
  // `https-required` never applies to loopback, so `loopback` exists only here.
  if (destination.allowed && destination.loopback && !operatorOrigin) {
    throw new WeixinMediaError(
      'WEIXIN_MEDIA_DOWNLOAD_FAILED',
      `${label} media.full_url host '${url.host}' is a loopback destination; inbound media may target loopback only through the operator-declared bridge origin`,
    )
  }
  return url
}

