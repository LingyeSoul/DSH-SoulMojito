/**
 * IM 管理面（提案 0024 §6.2）。
 *
 * 只做投影与配置：账号登记/解绑、扫码绑定相位、绑定、访问控制、模式切换。协议
 * 连接在 `im/onebot/` 与 `im/qq/`，这里只负责把账号交给运行时并把状态投影成面板
 * 可读的形状。密钥只经 POST 请求体进入 store，不经过任何读路由。
 */

import type { TavernStore } from '../../../tavern-store/src/index.js'
import { tavernDataRoot } from '../dsh-home.js'
import { invalidateImToolBindingCache } from '../im/agent-mount.js'
import { OneBotError } from '../im/onebot/server.js'
import { QQBindError } from '../im/qq/bind.js'
import { QQChannelError } from '../im/qq/channel.js'
import { installQqRuntime } from '../im/qq/install.js'
import { qqRuntimeStatus, QqRuntimeError } from '../im/qq/sdk.js'
import { applyImSettingsPatch, imAccessAllows, ImSettingsError } from '../im/settings.js'
import { IM_SENDER_HASH_PREFIX, imSenderHash, isImSenderHash } from '../im/owner.js'
import type { ImLogLevel } from '../im/log.js'
import { ImStore, ImStoreError } from '../im/store.js'
import type { ImRuntime } from '../im/runtime.js'
import { imDisabledByEnv, ImChannelUnsupportedError } from '../im/runtime.js'
import { WeixinApiError } from '../im/weixin/api.js'
import { WeixinBindError, type WeixinBindErrorCode } from '../im/weixin/bind.js'
import { WeixinChannelError, type WeixinChannelErrorCode } from '../im/weixin/channel.js'
import type { ImAccountRef, ImChannelId, ImChannelView, ImOwnerEntry, ImPeerBinding, ImPendingPeer, ImScope, ImSenderEntry, ImSettings } from '../im/types.js'
import { DEFAULT_IM_SETTINGS, IM_MAX_TIMESTAMP_MS, IM_SENDERS_MAX_PER_PEER, imAccountKey, imPeerAlias, imPeerKey, imPeerKeyParts } from '../im/types.js'
import { HttpError } from './errors.js'
import { readJson, sendJson, sendRouteNotFound, type HttpRequest, type HttpResponse } from './io.js'
import { INTERNAL_ERROR_MESSAGE, publicErrorMessage } from './public-error.js'

const CHANNELS: readonly ImChannelId[] = ['qq', 'weixin', 'onebot']

/** 同一时刻只允许一次 QQ 运行时安装：并发 pnpm 会互相踩 lockfile。 */
let qqInstallInFlight: Promise<unknown> | undefined

export async function handleImApi(
  req: HttpRequest,
  res: HttpResponse,
  url: URL,
  route: string,
  method: string,
  db: TavernStore,
  runtime: ImRuntime | undefined,
): Promise<void> {
  if (!route.startsWith('im')) return sendRouteNotFound(res, method, route)

  if (method === 'GET' && route === 'im') {
    const state = await db.getState()
    const disabled = imDisabledByEnv()
    const settings = state.imSettings ?? DEFAULT_IM_SETTINGS
    return sendJson(res, 200, {
      ok: true,
      disabled,
      available: !disabled && runtime !== undefined && runtime.capabilities.available,
      reasons: disabled
        ? ['DSH_SOULMOJITO_DISABLE_IM is set']
        : (runtime?.capabilities.reasons ?? ['IM runtime was not mounted in this host process']),
      settings,
      peers: peerRows(state.imPeers).map((peer) => {
        const live = runtime?.isSessionLive?.(peer.sessionId)
        return { ...peer, ...(live === undefined ? {} : { live }) }
      }),
      // 会话主人与最近发言人（决策 2026-10-31-im-owner-designation）：只投影已
      // 绑定 peer。主人/发言人的**值**只有 `snd-<hash>` + 昵称；绑定行沿用既有
      // peerKey 约定（键里含 peerId，本次不迁移）。
      owners: ownerRows(state.imOwners, state.imPeers),
      senders: senderRows(state.imSenders, state.imPeers),
      // 账号级主人与账号级发言人聚合（决策 2026-11-01-im-global-owner-and-commands）：
      // 「行为」页的全局主人选择器只认这两块；微信账号不进投影（不接受指定）。
      accountOwners: accountOwnerRows(state.imAccountOwners),
      accountSenders: accountSenderRows(state.imSenders, state.imPeers),
      // 未绑定对端：进程内待办（决策 2026-11-25-im-group-discovery），面板「待绑定」
      // 表的数据源。对端发过消息但还没绑会话时出现，绑定成功后由 POST im/peers 清掉；
      // 重启即空——未绑定的陌生人不是持久事实，不写 state.json。
      pendingPeers: pendingPeerRows(runtime?.pendingPeers?.(), settings, state.imPeers),
      // 账号清单是 store 的事实、状态是运行时的投影：只列内存通道会让重启前的
      // 账号在面板上凭空消失，也会让「已配置但未连上」显示成不存在。
      channels: await channelViews(runtime, state.imPeers),
      // 出站节奏（决策 2026-10-31-weixin-send-queue）：面板「行为」页的只读数据源。
      sendStatuses: runtime?.sendStatuses?.() ?? [],
      // 两个腾讯包外挂安装：面板据此显示安装指引，而不是把「没装 SDK」显示成通道故障。
      qqRuntime: await qqRuntimeStatus(),
    })
  }

  // 腾讯包自动安装（2026-10-31）：与本地 ONNX 运行时同款一键安装。面板永远
  // 不把 shell 命令甩给用户；安装输出可能带绝对路径，敏感时只留在服务端日志。
  if (method === 'POST' && route === 'im/qq/install') {
    if (qqInstallInFlight !== undefined) {
      return sendJson(res, 409, { ok: false, message: 'a QQ runtime install is already in progress' })
    }
    const install = installQqRuntime({})
    qqInstallInFlight = install
    try {
      const outcome = await install
      const outputTail = safeInstallOutput(outcome.outputTail)
      if (!outcome.ok) {
        const detail = publicErrorMessage(new Error(outcome.message ?? 'the QQ runtime install failed'))
        const base = detail === INTERNAL_ERROR_MESSAGE
          ? 'the QQ runtime install failed; see the IM log for details'
          : detail
        // 输出尾段随失败一起给面板：pnpm 的失败原因多半只在 tail 里（脱敏失败时已置 undefined）。
        return sendJson(res, 400, {
          ok: false,
          message: outputTail === undefined ? base : `${base}\n${outputTail}`,
        })
      }
      return sendJson(res, 200, {
        ok: true,
        alreadyInstalled: outcome.alreadyInstalled,
        ...(outputTail === undefined ? {} : { outputTail }),
      })
    } finally {
      qqInstallInFlight = undefined
    }
  }

  if (method === 'POST' && route === 'im/accounts') {
    if (runtime === undefined) throw new HttpError(503, 'IM runtime is not available in this host process')
    const body = await readJson(req)
    const channel = parseChannel(body.channel)
    const accountId = requireId(body.accountId, 'accountId')
    const secret = parseSecretBag(body.secret)
    const label = optionalLabel(body.label)
    // 更新已有账号时保留原始 createdAt：面板用它的排序与「绑定于」文案不能跳。
    const accounts = await ImStore.open(tavernDataRoot('im')).accounts()
    const existing = accounts.find((entry) => entry.channel === channel && entry.accountId === accountId)
    // 只换 token 时省略 label 不应把已有标签抹掉；显式传 label 才覆盖。
    const effectiveLabel = label ?? existing?.label
    const account: ImAccountRef = {
      channel,
      accountId,
      ...(effectiveLabel === undefined ? {} : { label: effectiveLabel }),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    }
    try {
      await runtime.upsertAccount(account, secret)
    } catch (error) {
      if (error instanceof ImStoreError) throw new HttpError(400, safeHttpMessage(error, 'the IM store rejected the request; see the IM log for details'))
      if (error instanceof ImChannelUnsupportedError) throw new HttpError(501, error.message)
      if (error instanceof OneBotError) throw new HttpError(400, safeHttpMessage(error, 'the OneBot endpoint rejected the request; see the IM log for details'))
      if (error instanceof QQChannelError) throw new HttpError(400, safeHttpMessage(error, 'the QQ channel rejected the request; see the IM log for details'))
      // 微信凭据/参数错误与 QQ 同口径：坏输入 400，通道没在跑/状态读不出来 503。
      if (error instanceof WeixinChannelError) throw new HttpError(weixinChannelErrorStatus(error.code), safeHttpMessage(error, 'the WeChat channel rejected the request; see the IM log for details'))
      // 腾讯包没装是部署事实，不是用户输入错误：503 + 面板口径（不带绝对路径）。
      if (error instanceof QqRuntimeError) throw new HttpError(503, qqRuntimeUnavailableMessage(error))
      throw error
    }
    return sendJson(res, 200, { ok: true, account })
  }

  if (method === 'DELETE' && route === 'im/accounts') {
    if (runtime === undefined) throw new HttpError(503, 'IM runtime is not available in this host process')
    const channel = parseChannel(url.searchParams.get('channel'))
    const accountId = requireId(url.searchParams.get('accountId'), 'accountId')
    const removed = await runtime.removeAccount(channel, accountId)
    if (!removed) {
      return sendJson(res, 404, { ok: false, message: `no IM account ${channel}/${accountId}` })
    }
    return sendJson(res, 200, { ok: true })
  }

  // 扫码绑定（提案 0024 §4.1 / §6.2）：QQ 与微信两条真实通道。OneBot 没有二维码，
  // 请求它时如实 501；微信多一个 verify 相位（POST im/bind/verify）。
  if (method === 'POST' && route === 'im/bind/start') {
    if (runtime === undefined) throw new HttpError(503, 'IM runtime is not available in this host process')
    const body = await readJson(req)
    const channel = parseChannel(body.channel)
    if (channel === 'onebot') {
      throw new HttpError(501, 'QR binding for \'onebot\' is not available: OneBot endpoints are configured with a token, not a QR code')
    }
    if (runtime.startQrBind === undefined) throw new HttpError(501, 'this IM runtime exposes no QR binding')
    try {
      return sendJson(res, 200, { ok: true, ...(await runtime.startQrBind(channel)) })
    } catch (error) {
      // 已有会话在跑不是服务器错误：面板据此提示「先取消上一次扫码」。
      if (error instanceof QQBindError) throw new HttpError(error.code === 'QQ_BIND_BUSY' ? 409 : 503, safeHttpMessage(error, 'the QQ scan could not start; see the IM log for details'))
      if (error instanceof WeixinBindError) throw new HttpError(bindErrorStatus(error.code), safeHttpMessage(error, 'the WeChat scan was rejected; see the IM log for details'))
      // 拉二维码是真实网络请求：上游不可用是部署事实，不是用户输入错误。
      if (error instanceof WeixinApiError) throw new HttpError(503, safeHttpMessage(error, 'the WeChat backend is unavailable; see the IM log for details'))
      if (error instanceof ImChannelUnsupportedError) throw new HttpError(501, error.message)
      // 连接器是运行期加载的：没装腾讯包时如实 503，文案指向面板按钮。
      if (error instanceof QqRuntimeError) throw new HttpError(503, qqRuntimeUnavailableMessage(error))
      throw error
    }
  }

  // 微信验证码（`need_verifycode` 相位）：服务端解析后继续轮询，成功与否都体现在
  // 下一次 `im/bind/status` 的相位上。
  if (method === 'POST' && route === 'im/bind/verify') {
    if (runtime === undefined) throw new HttpError(503, 'IM runtime is not available in this host process')
    if (runtime.submitQrVerifyCode === undefined) {
      throw new HttpError(501, 'this IM runtime exposes no verification-code binding (only the WeChat QR flow needs one)')
    }
    const body = await readJson(req)
    const code = body.code
    if (typeof code !== 'string' || code.trim() === '') {
      throw new HttpError(400, 'code must be a non-empty string (the digits shown in the mobile WeChat app)')
    }
    try {
      return sendJson(res, 200, { ok: true, ...runtime.submitQrVerifyCode(code) })
    } catch (error) {
      if (error instanceof WeixinBindError) throw new HttpError(bindErrorStatus(error.code), error.message)
      throw error
    }
  }

  if (method === 'GET' && route === 'im/bind/status') {
    if (runtime === undefined) throw new HttpError(503, 'IM runtime is not available in this host process')
    const status = runtime.qrBindStatus?.() ?? { phase: 'idle' as const }
    return sendJson(res, 200, { ok: true, ...status })
  }

  if (method === 'POST' && route === 'im/bind/cancel') {
    if (runtime === undefined) throw new HttpError(503, 'IM runtime is not available in this host process')
    const status = runtime.cancelQrBind?.() ?? { phase: 'idle' as const }
    return sendJson(res, 200, { ok: true, ...status })
  }

  // OneBot HTTP POST 入站（提案 §6.2）：鉴权与事件解析都在通道内，这里只按
  // token 找到归属账号；没有任何账号接受就如实 401。
  if (method === 'POST' && route === 'im/onebot/webhook') {
    if (runtime === undefined) throw new HttpError(503, 'IM runtime is not available in this host process')
    const handled = await runtime.handleOneBotWebhook(req, res)
    if (!handled) return sendJson(res, 401, { ok: false, message: 'no OneBot account accepts this token' })
    return
  }

  if (method === 'GET' && route === 'im/logs') {
    if (runtime === undefined) throw new HttpError(503, 'IM runtime is not available in this host process')
    const limit = parseLogLimit(url.searchParams.get('limit'))
    const afterSeq = parseLogAfter(url.searchParams.get('after'))
    const minLevel = parseLogLevel(url.searchParams.get('level'))
    const snapshot = runtime.logs === undefined
      ? { entries: [], nextSeq: 0 }
      : runtime.logs({
        limit,
        ...(afterSeq === undefined ? {} : { afterSeq }),
        ...(minLevel === undefined ? {} : { minLevel }),
      })
    // 时间对面板只用于显示：ISO 字符串比 epoch 更不容易被误当成本地时间。
    return sendJson(res, 200, {
      ok: true,
      nextSeq: snapshot.nextSeq,
      entries: snapshot.entries.map((entry) => ({
        seq: entry.seq,
        at: new Date(entry.at).toISOString(),
        level: entry.level,
        text: entry.text,
      })),
    })
  }

  if (method === 'POST' && route === 'im/settings') {
    const body = await readJson(req)
    let next: ImSettings
    try {
      // patch 必须基于 updateState 回调里的最新设置计算：`/bind` 也会写
      // groupAllow，先 getState 再 patchState 会让面板保存覆盖掉刚加入的群。
      const state = await db.updateState((current) => ({
        imSettings: applyImSettingsPatch(current.imSettings ?? DEFAULT_IM_SETTINGS, body.settings ?? body),
      }))
      next = state.imSettings ?? DEFAULT_IM_SETTINGS
    } catch (error) {
      if (error instanceof ImSettingsError) throw new HttpError(400, error.message)
      throw error
    }
    // 间隔改动要立刻生效：运行中的微信队列换挡，下次发送按新节奏排。
    runtime?.applySettings?.(next)
    return sendJson(res, 200, { ok: true, settings: next })
  }

  if (method === 'POST' && route === 'im/peers') {
    const body = await readJson(req)
    const channel = parseChannel(body.channel)
    const scope = parseScope(body.scope)
    const accountId = requireId(body.accountId, 'accountId')
    const peerId = requireId(body.peerId, 'peerId')
    // 绑定目标是宿主原生会话 id；不创建会话、不改聊天归属。
    const sessionId = requireId(body.sessionId, 'sessionId')
    const key = imPeerKey(channel, accountId, scope, peerId)
    const binding: ImPeerBinding = {
      sessionId,
      scope,
      boundBy: 'manual',
      createdAt: new Date().toISOString(),
    }
    let allowlisted = false
    const next = await db.updateState((current) => {
      // 群聊绑定顺带放行：面板选中的群可能还没进 allowlist；不写这一笔，
      // 绑定完成后入站仍会被访问控制丢掉（与 `/bind` 同口径，幂等）。
      const currentSettings = current.imSettings ?? DEFAULT_IM_SETTINGS
      const writeAllow = scope === 'group' && !currentSettings.groupAllow.includes(peerId)
      allowlisted = writeAllow
      return {
        imPeers: { ...(current.imPeers ?? {}), [key]: binding },
        ...(writeAllow
          ? { imSettings: { ...currentSettings, groupAllow: [...currentSettings.groupAllow, peerId] } }
          : {}),
      }
    })
    // 绑上即从进程内待办移除：待办不落盘，不能靠 updateState 顺带删。
    runtime?.forgetPendingPeer?.(key)
    // The tool surface caches the bound-session set for a single step; drop it
    // so the newly bound session exposes im_* on its very next step.
    await invalidateImToolBindingCache()
    // 绑定成功就把会话切到当前 IM 预设（行为设置 imNativeAgentMode 选择）；会话未打开/正在跑时留待
    // agent/created / agent/status(idle) 的自动重试。
    const presetSwitch = runtime?.applyImPreset === undefined
      ? undefined
      : await runtime.applyImPreset(sessionId)
    return sendJson(res, 200, {
      ok: true,
      peer: { key, ...binding },
      allowlisted,
      pendingPeers: pendingPeerRows(runtime?.pendingPeers?.(), next.imSettings ?? DEFAULT_IM_SETTINGS, next.imPeers),
      ...(presetSwitch === undefined ? {} : { presetSwitch }),
    })
  }

  /**
   * 指定/清除会话主人（决策 2026-10-31-im-owner-designation）。`senderId` 只收
   * `snd-<hash>`（面板投影里来的）或 null（清除）：原始 openid/user_id 永不接受。
   * 群聊主人必须来自该 peer 的最近发言人表；私聊额外允许对端自己的哈希（对端还
   * 没发过消息时也能设主人）。
   */
  if (method === 'POST' && route === 'im/owner') {
    const body = await readJson(req)
    const channel = parseChannel(body.channel)
    // 微信是私聊专用通道，不参与主人指定（决策 2026-11-01-im-global-owner-and-commands）。
    if (channel === 'weixin') throw new HttpError(400, '微信渠道不使用主人')
    const scope = parseScope(body.scope)
    const accountId = requireId(body.accountId, 'accountId')
    const peerId = requireId(body.peerId, 'peerId')
    const key = imPeerKey(channel, accountId, scope, peerId)
    const state = await db.getState()
    if (state.imPeers?.[key] === undefined) {
      return sendJson(res, 404, { ok: false, message: `no IM peer binding for ${imPeerAlias(channel, scope, key)}; bind the peer in the panel before designating its owner` })
    }
    const senderId = parseSenderRef(body.senderId)
    if (senderId === null) {
      const next = await db.updateState((current) => {
        const owners = { ...(current.imOwners ?? {}) }
        delete owners[key]
        return { imOwners: owners }
      })
      return sendJson(res, 200, { ok: true, key, owner: null, owners: ownerRows(next.imOwners, next.imPeers) })
    }
    const known = (state.imSenders?.[key] ?? []).find((entry) => entry.id === senderId)
    const selfId = scope === 'private' ? imSenderHash(channel, accountId, peerId) : undefined
    if (known === undefined && senderId !== selfId) {
      throw new HttpError(400, `sender '${senderId}' is not a recent sender of ${imPeerAlias(channel, scope, key)}; wait for their message first or pick from the panel list`)
    }
    const owner: ImOwnerEntry = { id: senderId, name: known?.name ?? '', setAt: new Date().toISOString() }
    const next = await db.updateState((current) => {
      const owners = { ...(current.imOwners ?? {}) }
      owners[key] = owner
      return { imOwners: owners }
    })
    return sendJson(res, 200, { ok: true, key, owner, owners: ownerRows(next.imOwners, next.imPeers) })
  }

  /**
   * 账号级（全局）主人（决策 2026-11-01-im-global-owner-and-commands）：
   * `{ channel, accountId, senderId: <snd-hash> | null }`。对该账号下所有对话
   * 生效；peer 级 `imOwners` 仍是覆盖项。微信没有主人概念，一律 400。
   * 账号必须已登记（否则全局主人会变成一条永不生效的死配置）。
   */
  if (method === 'POST' && route === 'im/owner/global') {
    const body = await readJson(req)
    const channel = parseChannel(body.channel)
    const accountId = requireId(body.accountId, 'accountId')
    if (channel === 'weixin') throw new HttpError(400, '微信渠道不使用全局主人')
    const accounts = await ImStore.open(tavernDataRoot('im')).accounts()
    if (!accounts.some((entry) => entry.channel === channel && entry.accountId === accountId)) {
      return sendJson(res, 404, { ok: false, message: `no IM account ${channel}/${accountId}; register the account before designating its global owner` })
    }
    const accountKey = imAccountKey(channel, accountId)
    const senderId = parseSenderRef(body.senderId)
    if (senderId === null) {
      const next = await db.updateState((current) => {
        const accountOwners = { ...(current.imAccountOwners ?? {}) }
        delete accountOwners[accountKey]
        return { imAccountOwners: accountOwners }
      })
      return sendJson(res, 200, { ok: true, accountKey, owner: null, accountOwners: accountOwnerRows(next.imAccountOwners) })
    }
    const state = await db.getState()
    const known = (accountSenderRows(state.imSenders, state.imPeers)[accountKey] ?? []).find((entry) => entry.id === senderId)
    const owner: ImOwnerEntry = { id: senderId, name: known?.name ?? '', setAt: new Date().toISOString() }
    const next = await db.updateState((current) => {
      const accountOwners = { ...(current.imAccountOwners ?? {}) }
      accountOwners[accountKey] = owner
      return { imAccountOwners: accountOwners }
    })
    return sendJson(res, 200, { ok: true, accountKey, owner, accountOwners: accountOwnerRows(next.imAccountOwners) })
  }

  if (method === 'DELETE' && route === 'im/peers') {
    const key = url.searchParams.get('key')
    if (key === null || key.trim() === '') throw new HttpError(400, 'key query is required')
    const state = await db.getState()
    if (state.imPeers?.[key] === undefined) return sendJson(res, 404, { ok: false, message: `no IM peer binding for ${key}` })
    // 解绑只删这一条：聊天与会话按产品决定保留，用户可以回到网页继续聊。
    const next = await db.updateState((current) => {
      const peers = { ...(current.imPeers ?? {}) }
      delete peers[key]
      return { imPeers: peers }
    })
    await invalidateImToolBindingCache()
    return sendJson(res, 200, { ok: true, peers: peerRows(next.imPeers) })
  }

  return sendRouteNotFound(res, method, route)
}

/**
 * 绑定行投影：私聊多带一个 `peerSelfId`——对端自己的发言人哈希（决策
 * 2026-10-31-im-owner-designation）。面板拿它当「把对端设为主人」的目标，
 * 对端没发过消息也能设；群聊没有这个字段。
 */
function peerRows(peers: Record<string, ImPeerBinding> | undefined): Array<{ key: string; peerSelfId?: string } & ImPeerBinding> {
  return Object.entries(peers ?? {})
    .map(([key, binding]) => {
      const parts = imPeerKeyParts(key)
      return {
        key,
        ...binding,
        ...(binding.scope === 'private' && parts !== undefined
          ? { peerSelfId: imSenderHash(parts.channel, parts.accountId, parts.peerId) }
          : {}),
      }
    })
    .sort((left, right) => left.key.localeCompare(right.key))
}

/**
 * 主人投影：只列已绑定 peer 的主人。形状与 state 一致（`snd-<hash>` + 昵称 +
 * 设置时间）；值里没有原始平台身份（peerKey 沿用既有 `peerId` 约定）。
 */
function ownerRows(
  owners: Record<string, ImOwnerEntry> | undefined,
  peers: Record<string, ImPeerBinding> | undefined,
): Record<string, ImOwnerEntry> {
  const result: Record<string, ImOwnerEntry> = {}
  for (const key of Object.keys(peers ?? {})) {
    const owner = owners?.[key]
    if (owner !== undefined) result[key] = owner
  }
  return result
}

/**
 * 最近发言人投影：只列已绑定 peer 的条目；`lastAt` 转 ISO 供面板显示。
 * 值里只有哈希与昵称；归一化已丢弃越界时间，这里再挡一层，防止手改/旧数据
 * 让 `new Date(...).toISOString()` 抛 RangeError 把整块 `GET im` 打成 500。
 */
function senderRows(
  senders: Record<string, ImSenderEntry[]> | undefined,
  peers: Record<string, ImPeerBinding> | undefined,
): Record<string, Array<{ id: string; name: string; lastAt: string }>> {
  const result: Record<string, Array<{ id: string; name: string; lastAt: string }>> = {}
  for (const key of Object.keys(peers ?? {})) {
    const list = senders?.[key]
    if (list === undefined || list.length === 0) continue
    const rows = list.flatMap((entry) => {
      if (!Number.isFinite(entry.lastAt) || entry.lastAt < 0 || entry.lastAt > IM_MAX_TIMESTAMP_MS) return []
      return [{ id: entry.id, name: entry.name, lastAt: new Date(entry.lastAt).toISOString() }]
    })
    if (rows.length > 0) result[key] = rows
  }
  return result
}

/**
 * 账号级主人投影（决策 2026-11-01-im-global-owner-and-commands）：只列形状
 * 正确且非微信的条目。微信不接受主人指定，旧 state 里遗留的 weixin 行也不投影。
 */
function accountOwnerRows(owners: Record<string, ImOwnerEntry> | undefined): Record<string, ImOwnerEntry> {
  const result: Record<string, ImOwnerEntry> = {}
  for (const [key, owner] of Object.entries(owners ?? {})) {
    const parts = key.split(':')
    if (parts.length !== 2 || (parts[0] ?? '') === '' || (parts[1] ?? '') === '') continue
    if (parts[0] === 'weixin') continue
    result[key] = owner
  }
  return result
}

/**
 * 账号级发言人聚合（全局主人选择器的数据源）：把一个账号下所有**已绑定** peer
 * 的最近发言人按哈希去重、按时间倒序、截到既有上限。微信账号不聚合——它的
 * 面板没有主人入口。越界时间戳跳过，不让一行坏数据打崩 `GET im`。
 */
function accountSenderRows(
  senders: Record<string, ImSenderEntry[]> | undefined,
  peers: Record<string, ImPeerBinding> | undefined,
): Record<string, Array<{ id: string; name: string; lastAt: string }>> {
  const buckets = new Map<string, Map<string, ImSenderEntry>>()
  for (const peerKey of Object.keys(peers ?? {})) {
    const parts = imPeerKeyParts(peerKey)
    if (parts === undefined || parts.channel === 'weixin') continue
    const accountKey = imAccountKey(parts.channel, parts.accountId)
    const bucket = buckets.get(accountKey) ?? new Map<string, ImSenderEntry>()
    for (const entry of senders?.[peerKey] ?? []) {
      if (!Number.isFinite(entry.lastAt) || entry.lastAt < 0 || entry.lastAt > IM_MAX_TIMESTAMP_MS) continue
      const previous = bucket.get(entry.id)
      if (previous !== undefined && previous.lastAt >= entry.lastAt) continue
      bucket.set(entry.id, entry)
    }
    buckets.set(accountKey, bucket)
  }
  const result: Record<string, Array<{ id: string; name: string; lastAt: string }>> = {}
  for (const [accountKey, bucket] of buckets) {
    if (bucket.size === 0) continue
    result[accountKey] = [...bucket.values()]
      .sort((left, right) => right.lastAt - left.lastAt)
      .slice(0, IM_SENDERS_MAX_PER_PEER)
      .map((entry) => ({ id: entry.id, name: entry.name, lastAt: new Date(entry.lastAt).toISOString() }))
  }
  return result
}

/** 未绑定对端投影：面板按 alias 显示，点击时用 channel/accountId/scope/peerId 提交绑定。 */
function pendingPeerRows(
  pending: Record<string, ImPendingPeer> | undefined,
  settings: ImSettings,
  boundPeers: Record<string, ImPeerBinding> | undefined,
): Array<{
  key: string
  alias: string
  channel: string
  accountId: string
  scope: ImScope
  peerId: string
  lastAt: string
  senderName?: string
  /** 当前访问控制是否放行；未放行的群在面板上会提示绑定后自动入白名单。 */
  accessAllowed: boolean
}> {
  const rows: Array<{
    key: string
    alias: string
    channel: string
    accountId: string
    scope: ImScope
    peerId: string
    lastAt: string
    senderName?: string
    accessAllowed: boolean
  }> = []
  for (const [key, entry] of Object.entries(pending ?? {})) {
    // 绑定的读写之间存在窗口：投影以绑定为准，绝不再列一条「未绑定」。
    if (boundPeers?.[key] !== undefined) continue
    // 归一化已丢弃越界时间；这里再挡一层，手改/旧数据不能让 toISOString() 抛错。
    if (!Number.isFinite(entry.lastAt) || entry.lastAt < 0 || entry.lastAt > IM_MAX_TIMESTAMP_MS) continue
    const parts = imPeerKeyParts(key)
    if (parts === undefined) continue
    const scope: ImScope = parts.scope === 'group' ? 'group' : 'private'
    rows.push({
      key,
      alias: imPeerAlias(parts.channel, scope, key),
      channel: parts.channel,
      accountId: parts.accountId,
      scope,
      peerId: parts.peerId,
      lastAt: new Date(entry.lastAt).toISOString(),
      ...(entry.senderName === undefined ? {} : { senderName: entry.senderName }),
      accessAllowed: imAccessAllows(settings, scope, parts.peerId),
    })
  }
  return rows.sort((left, right) => right.lastAt.localeCompare(left.lastAt))
}

/**
 * store 账号 × 运行时状态的并集。账号是配置事实，通道状态是进程事实：
 * 重启后账号还在但通道尚未接回时，面板必须显示 idle 而不是「不存在」。
 */
async function channelViews(
  runtime: ImRuntime | undefined,
  peers: Record<string, ImPeerBinding> | undefined,
): Promise<ImChannelView[]> {
  const accounts = await ImStore.open(tavernDataRoot('im')).accounts()
  const live = new Map<string, ImChannelView>()
  for (const view of runtime?.views() ?? []) live.set(imAccountKey(view.channel, view.accountId), view)
  const rows: ImChannelView[] = []
  for (const account of accounts) {
    const key = imAccountKey(account.channel, account.accountId)
    const view = live.get(key)
    live.delete(key)
    rows.push({
      channel: account.channel,
      accountId: account.accountId,
      ...(account.label === undefined ? {} : { label: account.label }),
      status: view?.status ?? { state: 'idle' },
      peers: peerCount(peers, account.channel, account.accountId),
    })
  }
  // 运行时里活着但 store 里没有的通道照实带上，别名路径不隐藏异常状态。
  rows.push(...live.values())
  return rows
}

function peerCount(
  peers: Record<string, ImPeerBinding> | undefined,
  channel: ImChannelId,
  accountId: string,
): number {
  let count = 0
  for (const key of Object.keys(peers ?? {})) {
    const parts = imPeerKeyParts(key)
    if (parts !== undefined && parts.channel === channel && parts.accountId === accountId) count += 1
  }
  return count
}

/**
 * HTTP 错误面收口：内部错误消息可能带绝对路径（store 游标文件、媒体本地路径），
 * 先过 `publicErrorMessage` 的分类器，敏感时换成不含路径的固定文案。状态码语义
 * 不变——400/503 的分工仍由调用点决定。
 */
function safeHttpMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return publicErrorMessage(new Error(message)) === INTERNAL_ERROR_MESSAGE ? fallback : message
}

function parseSecretBag(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'secret must be an object of string values')
  }
  const bag: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') throw new HttpError(400, `secret.${key} must be a string`)
    bag[key] = entry
  }
  return bag
}

function optionalLabel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new HttpError(400, 'label must be a non-empty string')
  return value.trim()
}

function parseChannel(value: unknown): ImChannelId {
  if (typeof value !== 'string' || !CHANNELS.includes(value as ImChannelId)) {
    throw new HttpError(400, `channel must be one of ${CHANNELS.join(' | ')}`)
  }
  return value as ImChannelId
}

/**
 * 微信通道错误 → HTTP 状态：坏凭据/坏参数是用户输入（400）；通道没在跑、
 * 持久化状态读不出来、发送失败属运行时事实（503）。与 `QQChannelError → 400`、
 * `QqRuntimeError → 503` 同口径。
 */
function weixinChannelErrorStatus(code: WeixinChannelErrorCode): number {
  if (code === 'WEIXIN_BAD_SECRET' || code === 'WEIXIN_BAD_TARGET' || code === 'WEIXIN_BAD_MESSAGE') return 400
  return 503
}

/**
 * 微信绑定错误 → HTTP 状态：验证码本身坏是 400；「不是现在能做的事」
 * （忙碌、不在 verify 相位、没有会话、刷新额度用完）是 409；其余按不可用 503。
 */
function bindErrorStatus(code: WeixinBindErrorCode): number {
  if (code === 'WEIXIN_BIND_BAD_CODE') return 400
  if (
    code === 'WEIXIN_BIND_BUSY'
    || code === 'WEIXIN_BIND_NOT_VERIFYING'
    || code === 'WEIXIN_BIND_IDLE'
    || code === 'WEIXIN_BIND_REFRESH_EXHAUSTED'
  ) return 409
  return 503
}

function parseScope(value: unknown): ImScope {
  if (value !== 'private' && value !== 'group') throw new HttpError(400, "scope must be 'private' or 'group'")
  return value
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new HttpError(400, `${field} must be a non-empty string`)
  return value.trim()
}

/**
 * `senderId` 只接受服务端产出的 `snd-<10 hex>` 哈希或 null（清除）：面板从不
 * 提交原始 id，服务器也不接受任何平台身份当输入（决策 2026-10-31-im-owner-designation）。
 */
function parseSenderRef(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(400, `senderId must be a '${IM_SENDER_HASH_PREFIX}<10 hex>' sender hash, or null to clear the owner`)
  }
  const trimmed = value.trim()
  if (!isImSenderHash(trimmed)) {
    throw new HttpError(400, `senderId must be a '${IM_SENDER_HASH_PREFIX}<10 hex>' sender hash; raw platform ids are never accepted`)
  }
  return trimmed
}

/**
 * 安装输出可能含绝对路径与用户名，只回传「看起来不敏感」的文本；其余写服务端
 * 日志（与 memory/embed 的一键安装同口径）。
 */
function safeInstallOutput(outputTail: string): string | undefined {
  if (outputTail === '') return undefined
  if (publicErrorMessage(new Error(outputTail)) !== INTERNAL_ERROR_MESSAGE) return outputTail
  console.warn('dsh-soulmojito qq runtime install output withheld', {
    operation: 'qq-runtime-install',
    outputTail,
  })
  return undefined
}

/** 日志读取窗口：缺省 200，硬上限 500（与环形缓冲容量一致）。 */
function parseLogLimit(value: string | null): number {
  if (value === null || value === '') return 200
  const parsed = Number.parseInt(value, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 500) {
    throw new HttpError(400, 'limit must be an integer in 1..500')
  }
  return parsed
}

function parseLogAfter(value: string | null): number | undefined {
  if (value === null || value === '') return undefined
  const parsed = Number.parseInt(value, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HttpError(400, 'after must be a non-negative integer (the nextSeq of the previous page)')
  }
  return parsed
}

function parseLogLevel(value: string | null): ImLogLevel | undefined {
  if (value === null || value === '') return undefined
  if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') return value
  throw new HttpError(400, "level must be one of 'debug' | 'info' | 'warn' | 'error'")
}

/**
 * QQ 运行时不可用的用户可见文案：`QqRuntimeError.message` 带入口绝对路径，
 * 那是服务端排障信息，不进 HTTP 响应（与媒体/安装输出同一条隐私纪律）。
 */
function qqRuntimeUnavailableMessage(error: QqRuntimeError): string {
  const detail = error.code === 'QQ_RUNTIME_MISSING'
    ? 'is not installed or cannot be loaded'
    : 'is installed but does not expose the expected exports'
  return `the QQ runtime ${detail}; open the IM panel and press 安装 QQ 依赖 to install or repair it`
}
