/**
 * 未绑定对端的进程内待办（决策 2026-11-25-im-group-discovery）。
 *
 * 只活在运行时内存：重启即空，不写 `state.json`；只有绑定（`imPeers`）是
 * 持久事实。条目按最近入站裁剪到上限，面板只读快照，绑定/解绑/删账号后由
 * 调用方移除。闭包持有 `Map`，不引入类。
 */

import type { ImChannelId, ImInbound, ImPendingPeer } from './types.js'
import { imPeerKeyParts } from './types.js'
import { displaySenderNameOf } from './relay.js'

export interface PendingPeerStore {
  /** 记一条待办；群聊只保留安全昵称（私聊绝不拿 openid 充数）。 */
  remember(peerKey: string, message: ImInbound, now: number): void
  /** 面板投影快照；返回副本，调用方改不到内部表。 */
  list(): Record<string, ImPendingPeer>
  has(peerKey: string): boolean
  forget(peerKey: string): void
  /** 账号解绑时清掉该账号的全部待办；其他账号不受影响。 */
  forgetAccount(channel: ImChannelId, accountId: string): void
}

export function createPendingPeerStore(limit: number): PendingPeerStore {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`pending peer limit must be a positive integer, received ${String(limit)}`)
  }
  const peers = new Map<string, ImPendingPeer>()
  return {
    remember: (peerKey, message, now) => {
      const senderName = message.scope === 'group' ? displaySenderNameOf(message) : undefined
      peers.set(peerKey, {
        lastAt: now,
        ...(senderName === undefined ? {} : { senderName }),
      })
      if (peers.size <= limit) return
      const recent = [...peers.entries()]
        .sort((left, right) => right[1].lastAt - left[1].lastAt)
        .slice(0, limit)
      peers.clear()
      for (const [key, entry] of recent) peers.set(key, entry)
    },
    list: () => Object.fromEntries(peers),
    has: (peerKey) => peers.has(peerKey),
    forget: (peerKey) => { peers.delete(peerKey) },
    forgetAccount: (channel, accountId) => {
      for (const key of [...peers.keys()]) {
        const parts = imPeerKeyParts(key)
        if (parts?.channel === channel && parts.accountId === accountId) peers.delete(key)
      }
    },
  }
}