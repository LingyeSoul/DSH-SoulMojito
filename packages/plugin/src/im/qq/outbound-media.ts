/**
 * QQ 出站媒体的源解析与 SDK 方法分派。
 *
 * 从 `channel.ts` 抽出：通道预算只留给连接、入站与出站编排；媒体校验和
 * 「哪个 build 缺哪个方法」的报文放在这里。平台调用本身的重试仍在通道的
 * 发送方法里（决策 2026-11-23-im-send-auto-retry）。
 */

import type { OutboundMediaPart } from '../types.js'
import { QQChannelError } from './errors.js'
import type { QqBotLike, QqMediaSendResult, QqMediaSource, QqReplyTarget } from './sdk.js'

/** Trim, then treat an all-whitespace string as absent. */
export function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 媒体源：localPath 优先；url 只给图片/视频，由平台自己抓取，本插件不下载。 */
export function mediaSourceOf(part: OutboundMediaPart): QqMediaSource {
  const localPath = nonEmpty(part.localPath)
  if (localPath !== undefined) return { localPath }
  const url = nonEmpty(part.url)
  if (url === undefined) {
    throw new QQChannelError(
      'QQ_SEND_FAILED',
      `qq ${part.kind} part ${part.index + 1}/${part.total} carries neither localPath nor url`,
    )
  }
  if (part.kind !== 'image' && part.kind !== 'video') {
    throw new QQChannelError(
      'QQ_SEND_FAILED',
      `qq ${part.kind} parts must be sent from a local file; this adapter never downloads remote urls`,
    )
  }
  return { url }
}

/** 按 kind 调对应的便捷方法；方法缺失是 build 差异，报文直接点名并指向面板。 */
export async function qqSendMedia(
  bot: QqBotLike,
  reply: QqReplyTarget,
  part: OutboundMediaPart,
  source: QqMediaSource,
): Promise<QqMediaSendResult> {
  switch (part.kind) {
    case 'image':
      if (bot.sendImage === undefined) throw qqMissingMediaMethod('sendImage')
      return await bot.sendImage(reply, source)
    case 'video':
      if (bot.sendVideo === undefined) throw qqMissingMediaMethod('sendVideo')
      return await bot.sendVideo(reply, source)
    case 'voice':
      // 官方 d.ts 的 sendVoice 只认 onProgress，没有 content 参数；说明文字
      // 由 planDeliveries 单独发一条。
      if (bot.sendVoice === undefined) throw qqMissingMediaMethod('sendVoice')
      return await bot.sendVoice(reply, source)
    case 'file': {
      if (bot.sendFile === undefined) throw qqMissingMediaMethod('sendFile')
      const name = nonEmpty(part.name)
      return await bot.sendFile(reply, source, name === undefined ? {} : { fileName: name })
    }
  }
}

function qqMissingMediaMethod(method: string): QQChannelError {
  return new QQChannelError(
    'QQ_SEND_FAILED',
    `this qqbot-nodejs build exposes no ${method}(); reinstall the runtime from the IM panel`,
  )
}
