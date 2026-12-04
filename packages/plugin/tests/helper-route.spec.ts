/**
 * TavernHelper 兼容面（2026-10-20，用户需求「深度兼容酒馆助手行为」）的
 * HTTP e2e：真实 Tavern store + 真实路由。覆盖快照、变量四作用域、楼层
 * 增删改、事件数据源（快照比对所依赖的 message_id/role 形状）与明确的
 * 不支持错误。独立文件：index.ts 的 apply memoization 绑定首个 DSH_HOME。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { HELPER_TOKEN_HEADER, createHelperBinding, expireHelperBindingsForTests, resetHelperBindingsForTests } from '../src/helper-bindings.js'
import { apply } from '../src/index.js'
import { setTemplatesEnabledFlag } from '../src/runtime.js'
import { modEvents } from '../src/mods/events.js'
import { TavernStore } from '../../tavern-store/src/index.js'

const CHARACTER = 'Helper Probe'
const HEADER = { user_name: 'User', character_name: CHARACTER, chat_metadata: {} }

describe('helper route e2e (TavernHelper compatibility surface)', () => {
  let home: string
  let store: TavernStore
  let apiHandler: (req: unknown, res: unknown) => Promise<void>
  let chatId: string

  function makeRequest(body: unknown, url: string, method = 'POST', headers?: Record<string, string>) {
    const listeners = new Map<string, (value?: unknown) => void>()
    return {
      method,
      url,
      headers: headers ?? {},
      on: (event: string, listener: (value?: unknown) => void) => {
        listeners.set(event, listener)
        if (event === 'end') {
          if (body !== undefined) listeners.get('data')?.(Buffer.from(JSON.stringify(body)))
          listener()
        }
        return undefined
      },
      destroy: () => {},
    }
  }

  function makeResponse() {
    const chunks: string[] = []
    const response = {
      chunks,
      statusCode: 0,
      writableEnded: false,
      headersSent: false,
      setHeader: () => {},
      write: (chunk: string) => { chunks.push(chunk); return true },
      end: (chunk?: string) => {
        if (chunk) chunks.push(chunk)
        response.writableEnded = true
      },
      on: () => {},
    }
    return response
  }

  async function post(route: string, body: unknown, headers?: Record<string, string>) {
    const res = makeResponse()
    await apiHandler(makeRequest(body, `/api/dsh-soulmojito/${route}`, 'POST', headers), res)
    return { status: res.statusCode, body: res.chunks.length > 0 ? JSON.parse(res.chunks.join('')) as Record<string, unknown> : null }
  }

  const tokens = new Map<string, string>()

  async function issueToken(forCharacter: string, forChatId: string): Promise<string> {
    const bind = await post('helper/bind', { character: forCharacter, chatId: forChatId })
    const issued = bind.body?.token
    if (bind.status !== 200 || typeof issued !== 'string' || issued === '') {
      throw new Error(`helper/bind failed for '${forCharacter}/${forChatId}': ${JSON.stringify(bind.body)}`)
    }
    tokens.set(`${forCharacter}\u0000${forChatId}`, issued)
    return issued
  }

  async function tokenFor(forCharacter: string, forChatId: string): Promise<string> {
    const cached = tokens.get(`${forCharacter}\u0000${forChatId}`)
    return cached === undefined ? issueToken(forCharacter, forChatId) : cached
  }

  function callWithToken(body: unknown, token: string) {
    return post('helper', body, { [HELPER_TOKEN_HEADER]: token })
  }

  async function call(body: unknown, headers?: Record<string, string>) {
    if (headers?.[HELPER_TOKEN_HEADER] !== undefined) return post('helper', body, headers)
    return callWithToken(body, await tokenFor(CHARACTER, chatId))
  }

  async function callFor(forChatId: string, body: unknown) {
    return callWithToken(body, await tokenFor(CHARACTER, forChatId))
  }

  beforeAll(async () => {
    resetHelperBindingsForTests()
    home = mkdtempSync(join(tmpdir(), 'dsh-soulmojito-helper-e2e-'))
    process.env.DSH_HOME = home
    store = await TavernStore.open(join(home, 'soulmojito'))
    await store.importCharacter({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: CHARACTER, description: 'Helper probe card', personality: '', scenario: '',
        first_mes: 'Hello from the card', mes_example: 'Example dialogue', creator_notes: 'Creator notes',
        system_prompt: '', post_history_instructions: '', alternate_greetings: [], tags: [], creator: '',
        character_version: '',
      },
    })
    chatId = await store.createChat(CHARACTER, HEADER, [
      { name: CHARACTER, is_user: false, is_system: false, send_date: '', mes: 'greeting' },
      { name: 'User', is_user: true, is_system: false, send_date: '', mes: 'hello' },
      { name: CHARACTER, is_user: false, is_system: false, send_date: '', mes: 'reply', extra: { mood: 'calm' } },
    ])
    await store.importWorldFile('Helper Lore', {
      entries: {
        '0': { uid: 0, key: [], keysecondary: [], comment: 'base', content: 'base lore', constant: true, selective: false, order: 100, position: 0, disable: false },
      },
    })
    apply({
      systemPrompt: { section: () => {}, context: () => {} },
      commands: { register: () => {} },
      webServer: { register: (def: { handler: (req: unknown, res: unknown) => Promise<void> }) => { apiHandler = def.handler; return () => {} } },
      agentPresets: {
        mount: async () => ({ id: 'agent-tavern' }),
        recompose: async (_agent: unknown, presetId: string) => ({ id: presetId }),
        compositionInventory: async () => [{ id: 'standard' }, { id: 'agent-tavern' }, { id: 'agent-novel' }, { id: 'card-workbench' }],
      },
      tools: { register: () => {} },
      llm: { stream: async function* () {} },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      agents: { get: () => undefined },
      effect: (fn) => { fn(); return () => {} },
    } as never)
    expect(apiHandler).toBeDefined()
    // apply() derives the flag from profile config; another change makes the
    // default off, so re-enable after wiring for the template surface test.
    setTemplatesEnabledFlag(true)
    // Bind once for the default chat; per-chat tokens are issued on demand.
    await issueToken(CHARACTER, chatId)
  })

  afterAll(() => {
    delete process.env.DSH_HOME
    rmSync(home, { recursive: true, force: true })
  })

  it('resolves the soulmojito data root on a fresh home', () => {
    // 2026-10-21 存储目录迁移：干净 home 只有一个 soulmojito/ 库，旧目录不生成。
    expect(existsSync(join(home, 'soulmojito', 'characters'))).toBe(true)
    expect(existsSync(join(home, 'tavern'))).toBe(false)
  })

  it('snapshots the bound chat in TavernHelper message shape', async () => {
    const result = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect(result.status).toBe(200)
    const value = result.body?.value as Record<string, unknown>
    expect(value.characterName).toBe(CHARACTER)
    expect(value.lastMessageId).toBe(2)
    const messages = value.messages as Array<Record<string, unknown>>
    expect(messages.map((message) => message.role)).toEqual(['assistant', 'user', 'assistant'])
    expect(messages[2]).toMatchObject({ message_id: 2, message: 'reply', data: { mood: 'calm' } })
  })

  it('getchar exposes imported card text under TavernHelper field names', async () => {
    const result = await call({
      op: 'template.render',
      character: CHARACTER,
      chatId,
      code: '<%= getchar().first_message %>|<%= getchar().message_example %>|<%= getchar().creator_notes %>',
    })
    expect(result.status).toBe(200)
    const text = String((result.body?.value as { text?: unknown } | undefined)?.text)
    expect(text).toBe('Hello from the card|Example dialogue|Creator notes')
  })

  it('binds helper identity to a server-issued token and ignores spoofed payload identity', async () => {
    const malformed = await post('helper/bind', { character: ' ', chatId })
    expect(malformed.status).toBe(400)
    expect(String(malformed.body?.message)).toContain('character and chatId are required')

    const bind = await post('helper/bind', { character: CHARACTER, chatId })
    expect(bind.status).toBe(200)
    const token = bind.body?.token
    if (typeof token !== 'string' || token === '') throw new Error('helper/bind did not return a token')

    const stored = await store.getChatSnapshot(CHARACTER, chatId)
    // 'other-chat' does not exist, so falling back to the payload would fail;
    // a 200 here proves the server resolved the bound character/chat instead.
    const snapshot = await call(
      { op: 'snapshot', character: 'Spoofed Card', chatId: 'other-chat' },
      { [HELPER_TOKEN_HEADER]: token },
    )
    expect(snapshot.status).toBe(200)
    const value = snapshot.body?.value as Record<string, unknown>
    expect(value.characterName).toBe(CHARACTER)
    expect(value.chatId).toBe(chatId)
    expect(value.messageCount).toBe(stored?.chat.messages.length)

    const forged = await call(
      { op: 'snapshot', character: CHARACTER, chatId },
      { [HELPER_TOKEN_HEADER]: 'not-a-issued-token' },
    )
    expect(forged.status).toBe(401)
    expect(String(forged.body?.message)).toContain('invalid or expired helper binding token')

    const unbind = await post('helper/unbind', { token })
    expect(unbind.status).toBe(200)
    const afterUnbind = await call(
      { op: 'snapshot', character: CHARACTER, chatId },
      { [HELPER_TOKEN_HEADER]: token },
    )
    expect(afterUnbind.status).toBe(401)
  })

  it('rejects helper/bind for a chat that does not belong to the character', async () => {
    const emptyChat = await post('helper/bind', { character: CHARACTER, chatId: ' ' })
    expect(emptyChat.status).toBe(400)

    const missingChat = await post('helper/bind', { character: CHARACTER, chatId: 'missing-chat' })
    expect(missingChat.status).toBe(404)
    expect(String(missingChat.body?.message)).toContain("chat 'missing-chat' not found")

    const foreignOwner = await post('helper/bind', { character: 'Other Character', chatId })
    expect(foreignOwner.status).toBe(404)
    expect(String(foreignOwner.body?.message)).toContain(`chat '${chatId}' not found for character 'Other Character'`)
  })

  it('binds character.get to the token identity and lists names only', async () => {
    await store.importCharacter({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Other Probe', description: 'other card body', personality: '', scenario: '',
        first_mes: 'Other greeting', mes_example: '', creator_notes: '', system_prompt: '',
        post_history_instructions: '', alternate_greetings: [], tags: [], creator: '', character_version: '',
      },
    })

    const own = await call({ op: 'character.get', character: CHARACTER, chatId })
    expect(own.status).toBe(200)
    expect((own.body?.value as { character?: { name?: string } }).character?.name).toBe(CHARACTER)

    for (const name of ['Other Probe', 'current']) {
      const foreign = await call({ op: 'character.get', name, character: CHARACTER, chatId })
      if (name === 'current') {
        expect(foreign.status).toBe(200)
        expect((foreign.body?.value as { character?: { name?: string } }).character?.name).toBe(CHARACTER)
      } else {
        expect(foreign.status).toBe(403)
        expect(String(foreign.body?.message)).toContain('limited to character')
      }
    }

    const list = await call({ op: 'character.list', character: CHARACTER, chatId })
    expect(list.status).toBe(200)
    const listed = list.body?.value as Record<string, unknown>
    expect(listed.names).toEqual(expect.arrayContaining([CHARACTER, 'Other Probe']))
    expect(Object.keys(listed)).toEqual(['names'])
  })

  it('writes global and chat variables, and mirrors the chat scope for AgentTavern', async () => {
    const global = await call({
      op: 'variables.replace',
      character: CHARACTER,
      chatId,
      scope: 'global',
      variables: { 神乐光: { 好感度: 5 } },
    })
    expect(global.body?.value).toEqual({ 神乐光: { 好感度: 5 } })

    const chat = await call({
      op: 'variables.replace',
      character: CHARACTER,
      chatId,
      scope: 'chat',
      variables: { 商品: [{ 内容: '药水' }], 回合: 3 },
    })
    expect(chat.status).toBe(200)
    const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
    expect(snapshot?.chat.header.chat_metadata.variables).toEqual({ 商品: [{ 内容: '药水' }], 回合: 3 })
    const readBack = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect((readBack.body?.value as Record<string, unknown>).variables).toMatchObject({
      global: { 神乐光: { 好感度: 5 } },
      chat: { 商品: [{ 内容: '药水' }], 回合: 3 },
    })
  })

  it('writes MVU stat_data through the message and chat authority tree', async () => {
    const statData = {
      系统状态: { 主角创建完毕: true },
      主角: { 个人信息: { '身份&职业': '学生' } },
      进程: { 阶段: '幕间休息' },
    }
    const written = await call({
      op: 'mvu.replace',
      character: CHARACTER,
      chatId,
      statData,
      messageId: 2,
    })
    expect(written.status).toBe(200)
    expect(written.body?.value).toMatchObject({ stat_data: statData, messageId: 2 })
    const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
    expect(snapshot?.chat.header.chat_metadata.variables).toMatchObject({ stat_data: statData, 商品: [{ 内容: '药水' }] })
    expect(snapshot?.chat.messages[2]?.variables).toMatchObject({ stat_data: statData })
    const readBack = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect((readBack.body?.value as Record<string, unknown>).variables).toMatchObject({ chat: { stat_data: statData } })
  })

  it('reads and writes message-scoped variables', async () => {
    const written = await call({
      op: 'variables.replace',
      character: CHARACTER,
      chatId,
      scope: 'message',
      messageId: 2,
      variables: { stage: 'rising' },
    })
    expect(written.body?.value).toEqual({ stage: 'rising' })
    const snapshot = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect((snapshot.body?.value as Record<string, unknown>).variables).toMatchObject({ message: { stage: 'rising' } })
  })

  it('writes character scope as an overlay and keeps unknown scopes explicit', async () => {
    const character = await call({
      op: 'variables.replace',
      character: CHARACTER,
      chatId,
      scope: 'character',
      variables: { avatar: 'A', affinity: { snapshot: 1 } },
    })
    expect(character.status).toBe(200)
    const snapshot = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect((snapshot.body?.value as Record<string, unknown>).variables).toMatchObject({
      character: { avatar: 'A', affinity: { snapshot: 1 } },
    })
    expect((await store.getState()).characterVariables?.[CHARACTER]).toEqual({ avatar: 'A', affinity: { snapshot: 1 } })
    const bogus = await call({ op: 'variables.replace', character: CHARACTER, chatId, scope: 'script', variables: {} })
    expect(String(bogus.body?.message)).toContain('unsupported variable scope')
  })

  it('gets a message range with role filter and negative depth', async () => {
    const latest = await call({ op: 'messages.get', character: CHARACTER, chatId, range: -1 })
    expect((latest.body?.value as Array<Record<string, unknown>>).map((message) => message.message_id)).toEqual([2])
    const range = await call({ op: 'messages.get', character: CHARACTER, chatId, range: '0-{{lastMessageId}}' })
    expect((range.body?.value as unknown[]).length).toBe(3)
    const userOnly = await call({ op: 'messages.get', character: CHARACTER, chatId, range: '0-2', role: 'user' })
    expect(userOnly.body?.value).toMatchObject([{ message_id: 1, message: 'hello' }])
  })

  it('sets, creates and deletes messages', async () => {
    const edited = await call({ op: 'messages.set', character: CHARACTER, chatId, messages: [{ message_id: 1, message: 'edited hello' }] })
    expect(edited.status).toBe(200)
    const created = await call({
      op: 'messages.create',
      character: CHARACTER,
      chatId,
      messages: [{ role: 'user', message: 'inserted', insert_before: 0 }],
      insertBefore: 0,
    })
    expect(created.status).toBe(200)
    const afterCreate = await call({ op: 'snapshot', character: CHARACTER, chatId })
    const texts = ((afterCreate.body?.value as Record<string, unknown>).messages as Array<Record<string, unknown>>).map((message) => message.message)
    expect(texts).toEqual(['inserted', 'greeting', 'edited hello', 'reply'])
    const deleted = await call({ op: 'messages.delete', character: CHARACTER, chatId, messageIds: [0] })
    expect(deleted.status).toBe(200)
    const afterDelete = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect((afterDelete.body?.value as Record<string, unknown>).lastMessageId).toBe(2)
  })

  it('emits chat-saved once with the persisted revision after a helper write', async () => {
    const eventChatId = await store.createChat(CHARACTER, HEADER, [
      { name: CHARACTER, is_user: false, is_system: false, send_date: '', mes: 'event floor' },
    ])
    const seen: Array<{ revision: string; floorCount: number }> = []
    const off = modEvents.on('chat-saved', (payload) => {
      if (payload.chatId === eventChatId) seen.push({ revision: payload.revision, floorCount: payload.floorCount })
    })
    try {
      const created = await callFor(eventChatId, {
        op: 'messages.create',
        character: CHARACTER,
        chatId: eventChatId,
        messages: [{ role: 'user', message: 'added' }],
      })
      expect(created.status).toBe(200)
      const value = created.body?.value as { revision: string; messageCount: number }
      expect(seen).toEqual([{ revision: value.revision, floorCount: value.messageCount }])
      expect((await store.getChatSnapshot(CHARACTER, eventChatId))?.revision).toBe(value.revision)

      const failed = await callFor(eventChatId, {
        op: 'messages.set',
        character: CHARACTER,
        chatId: eventChatId,
        messages: [{ message_id: 99, message: 'out of range' }],
      })
      expect(failed.status).toBe(500)
      expect(seen).toHaveLength(1)
    } finally {
      off()
    }
  })

  it('selects a swipe and writes the replacement text into that slot', async () => {
    // Cards switch to an alternate greeting with setChatMessage(text, 0, {swipe_id: 1}).
    // The update must write the new text into that swipe slot and select it;
    // selecting only the previous slot would drop the text the card supplied.
    const swipeChatId = await store.createChat(CHARACTER, HEADER, [{
      name: CHARACTER,
      is_user: false,
      is_system: false,
      send_date: '',
      mes: 'first greeting',
      swipes: ['first greeting', 'second greeting'],
      swipe_id: 0,
    }])
    const result = await callFor(swipeChatId, {
      op: 'messages.set',
      character: CHARACTER,
      chatId: swipeChatId,
      messages: [{ message_id: 0, message: 'second greeting', swipe_id: 1 }],
    })
    expect(result.status).toBe(200)
    const snapshot = await store.getChatSnapshot(CHARACTER, swipeChatId)
    expect(snapshot?.chat.messages[0]).toMatchObject({
      mes: 'second greeting',
      swipe_id: 1,
      swipes: ['first greeting', 'second greeting'],
    })
  })

  it('runs an STscript subset and persists variable writes', async () => {
    const result = await call({ op: 'slash', character: CHARACTER, chatId, command: '/setvar 心情 平静 | /getvar 心情' })
    expect(result.body?.value).toMatchObject({ output: '平静' })
    const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
    expect(snapshot?.chat.header.chat_metadata.variables).toMatchObject({ 心情: '平静' })
  })

  it('expands character card macros inside STscript', async () => {
    // 卡作者的快捷回复/脚本高频依赖 {{description}}/{{mesExamples}}；helper 必须与
    // 生成面同值，否则同一份卡脚本在两个通道里读到不同文本。
    const macroChatId = await store.createChat(CHARACTER, HEADER)
    const expanded = async (macro: string) => {
      const result = await callFor(macroChatId, {
        op: 'slash',
        character: CHARACTER,
        chatId: macroChatId,
        command: `/send ${macro}|/trigger`,
      })
      expect(result.status).toBe(200)
      return (result.body?.value as Record<string, unknown>).sentText
    }
    expect(await expanded('{{description}}')).toBe('Helper probe card')
    expect(await expanded('{{mesExamplesRaw}}')).toBe('Example dialogue')
    // /send trim 掉尾部换行，ST 清洗后的块仍带 <START> 标题
    expect(await expanded('{{mesExamples}}')).toBe('<START>\nExample dialogue')
  })

  it('reports /trigger in a slash pipeline as a host generation request', async () => {
    // Cards send with `/send …|/trigger` in one STscript call. Generation stays
    // with the host loop: the helper keeps the floor and reports the request,
    // the client bridge hands that floor to the composer.
    const triggerChatId = await store.createChat(CHARACTER, HEADER)
    const result = await callFor(triggerChatId, {
      op: 'slash',
      character: CHARACTER,
      chatId: triggerChatId,
      command: '/send 开局的地板|/trigger',
    })
    expect(result.status).toBe(200)
    expect(result.body?.value).toMatchObject({ triggerRequested: true, sentText: '开局的地板' })
    const snapshot = await callFor(triggerChatId, { op: 'snapshot', character: CHARACTER, chatId: triggerChatId })
    const messages = (snapshot.body?.value as Record<string, unknown>).messages as Array<Record<string, unknown>>
    expect(messages[messages.length - 1]).toMatchObject({ role: 'user', message: '开局的地板' })

    const plain = await callFor(triggerChatId, { op: 'slash', character: CHARACTER, chatId: triggerChatId, command: '/send 普通一句' })
    expect(plain.body?.value).toMatchObject({ triggerRequested: false, sentText: null })
  })

  it('inserts a system floor through /sys', async () => {
    const sysChatId = await store.createChat(CHARACTER, HEADER)
    const result = await callFor(sysChatId, { op: 'slash', character: CHARACTER, chatId: sysChatId, command: '/sys 状态已同步' })
    expect(result.status).toBe(200)
    expect(result.body?.value).toMatchObject({ output: '', chatChanged: true })
    const snapshot = await callFor(sysChatId, { op: 'snapshot', character: CHARACTER, chatId: sysChatId })
    const messages = (snapshot.body?.value as Record<string, unknown>).messages as Array<Record<string, unknown>>
    expect(messages[messages.length - 1]).toMatchObject({
      role: 'system',
      name: 'System',
      message: '状态已同步',
      extra: { type: 'system' },
    })
  })

  it('fails explicitly on unsupported ops instead of pretending success', async () => {
    const result = await call({ op: 'not-a-helper-op', character: CHARACTER, chatId })
    expect(result.status).toBe(500)
    expect(String(result.body?.message)).toContain('unsupported helper op')
  })

  it('lists virtual IndexedDB keys through the helper control plane', async () => {
    const opened = await call({ op: 'idb.open', character: CHARACTER, chatId, name: 'keys-db', version: 1 })
    expect(opened.status).toBe(200)
    const created = await call({ op: 'idb.store.create', character: CHARACTER, chatId, db: 'keys-db', store: 'rows', keyPath: 'id' })
    expect(created.status).toBe(200)
    const keys = await call({ op: 'idb.keys', character: CHARACTER, chatId, db: 'keys-db', store: 'rows' })
    expect(keys.status).toBe(200)
    expect(keys.body?.value).toEqual({ keys: [] })
  })

  it('persists frontend localStorage per character', async () => {
    const storage = { 'card:setting': '{"theme":"dark"}', 'card:api': 'ciphertext' }
    const set = await call({ op: 'storage.set', character: CHARACTER, chatId, storage })
    expect(set.status).toBe(200)
    expect(set.body?.value).toMatchObject({ storage })
    const get = await call({ op: 'storage.get', character: CHARACTER, chatId })
    expect(get.body?.value).toMatchObject({ storage })
    expect((await store.getState()).frontendStorage?.[CHARACTER]).toEqual(storage)
    // Non-string values and missing chat scope are rejected explicitly.
    const bad = await call({ op: 'storage.set', character: CHARACTER, chatId, storage: { x: 1 } })
    expect(bad.status).toBe(500)
    expect(String(bad.body?.message)).toContain('must be a string')
    // Payload identity is never authoritative: a blank/foreign payload scope
    // still reads the token's chat/character binding.
    const tokenBound = await call({ op: 'storage.get', character: 'Spoofed Card', chatId: '' })
    expect(tokenBound.status).toBe(200)
    expect(tokenBound.body?.value).toMatchObject({ storage })
  })

  it('opens, creates and deletes virtual IndexedDB through helper control ops', async () => {
    const open = await call({ op: 'idb.open', character: CHARACTER, chatId, name: 'probe-db', version: 1 })
    expect(open.status).toBe(200)
    expect(open.body?.value).toMatchObject({ version: 1, previousVersion: 0, stores: [] })
    const store = await call({ op: 'idb.store.create', character: CHARACTER, chatId, db: 'probe-db', store: 'records', keyPath: 'key' })
    expect(store.body?.value).toMatchObject({ stores: ['records'] })
    const reopened = await call({ op: 'idb.open', character: CHARACTER, chatId, name: 'probe-db', version: 1 })
    expect(reopened.body?.value).toMatchObject({ version: 1, previousVersion: 1, stores: ['records'] })
    const deleted = await call({ op: 'idb.delete-db', character: CHARACTER, chatId, db: 'probe-db' })
    expect(deleted.body?.value).toMatchObject({ deleted: true })
  })

  it('lorebook.get 优先会话副本，lorebook.put 只写副本，基础资产不变', async () => {
    const base = await call({ op: 'lorebook.get', character: CHARACTER, chatId, name: 'Helper Lore' })
    expect(base.status).toBe(200)
    const baseValue = base.body?.value as { name: string; entries: Array<Record<string, unknown>> }
    expect(baseValue.entries[0]).toMatchObject({ world: 'Helper Lore', content: 'base lore' })

    const written = await call({
      op: 'lorebook.put',
      character: CHARACTER,
      chatId,
      name: 'Helper Lore',
      entries: [{ uid: 0, key: [], content: 'script lore', world: 'Helper Lore' }],
    })
    expect(written.status).toBe(200)
    const writtenValue = written.body?.value as { name: string; entries: Array<Record<string, unknown>> }
    expect(writtenValue.name).toBe('Helper Lore')
    // `world` is stripped before normalization and re-attached for the reader.
    expect(writtenValue.entries[0]).toMatchObject({ world: 'Helper Lore', content: 'script lore' })

    // 基础世界书资产保持只读
    expect((await store.getWorld('Helper Lore'))?.entries[0]?.content).toBe('base lore')
    // 会话副本成为本聊天的读取源
    const copy = await call({ op: 'lorebook.get', character: CHARACTER, chatId, name: 'Helper Lore' })
    expect((copy.body?.value as { entries: Array<Record<string, unknown>> }).entries[0]?.content).toBe('script lore')
    // 其它聊天仍读基础资产
    const otherChatId = await store.createChat(CHARACTER, HEADER)
    const other = await callFor(otherChatId, { op: 'lorebook.get', character: CHARACTER, chatId: otherChatId, name: 'Helper Lore' })
    expect((other.body?.value as { entries: Array<Record<string, unknown>> }).entries[0]?.content).toBe('base lore')
  })

  it('lorebook.reset 丢弃会话副本并回到角色卡原版世界书', async () => {
    const reset = await call({ op: 'lorebook.reset', character: CHARACTER, chatId, name: 'Helper Lore' })
    expect(reset.status).toBe(200)
    expect(reset.body?.value).toEqual({ name: 'Helper Lore', reset: true })
    const readBack = await call({ op: 'lorebook.get', character: CHARACTER, chatId, name: 'Helper Lore' })
    expect((readBack.body?.value as { entries: Array<Record<string, unknown>> }).entries[0]?.content).toBe('base lore')
    // 重复重置是幂等的
    const again = await call({ op: 'lorebook.reset', character: CHARACTER, chatId, name: 'Helper Lore' })
    expect(again.body?.value).toEqual({ name: 'Helper Lore', reset: true })
  })

  it('lorebook.get 以 JSR 形状读回，lorebook.put 接受 JSR 形状且只写会话副本', async () => {
    const base = await call({ op: 'lorebook.get', character: CHARACTER, chatId, name: 'Helper Lore' })
    const baseEntry = (base.body?.value as { entries: Array<Record<string, unknown>> }).entries[0]
    expect(baseEntry).toMatchObject({
      world: 'Helper Lore',
      name: 'base',
      enabled: true,
      strategy: { keys: [] },
    })

    const written = await call({
      op: 'lorebook.put',
      character: CHARACTER,
      chatId,
      name: 'Helper Lore',
      entries: [{
        uid: 0,
        name: 'session entry',
        enabled: false,
        strategy: { type: 'selective', keys: ['[TAG:EXAMPLE]'], keys_secondary: [] },
        content: 'session lore',
      }],
    })
    const writtenEntry = (written.body?.value as { entries: Array<Record<string, unknown>> }).entries[0]
    expect(writtenEntry).toMatchObject({
      world: 'Helper Lore',
      name: 'session entry',
      enabled: false,
      strategy: { keys: ['[TAG:EXAMPLE]'] },
      content: 'session lore',
    })

    const copy = await call({ op: 'lorebook.get', character: CHARACTER, chatId, name: 'Helper Lore' })
    expect((copy.body?.value as { entries: Array<Record<string, unknown>> }).entries[0]).toMatchObject({
      name: 'session entry',
      enabled: false,
      strategy: { keys: ['[TAG:EXAMPLE]'] },
      content: 'session lore',
    })

    // Shared asset stays untouched: JSR aliases are converted before the write.
    const baseAsset = await store.getWorld('Helper Lore')
    expect(baseAsset?.entries[0]).toMatchObject({ comment: 'base', content: 'base lore', key: [], disable: false })
    const storedCopy = await store.getChatWorld(CHARACTER, chatId, 'Helper Lore')
    expect(storedCopy?.entries[0]).toMatchObject({
      comment: 'session entry',
      content: 'session lore',
      key: ['[TAG:EXAMPLE]'],
      disable: true,
    })
    expect(storedCopy?.entries[0]).not.toHaveProperty('strategy')
  })

  it('lorebook.put 拒绝形状非法的 entries 并忽略 payload 身份', async () => {
    const payloadScope = await call({ op: 'lorebook.get', character: 'Spoofed Card', chatId: '', name: 'Helper Lore' })
    expect(payloadScope.status).toBe(200)

    const notArray = await call({ op: 'lorebook.put', character: CHARACTER, chatId, name: 'Helper Lore', entries: 'nope' })
    expect(String(notArray.body?.message)).toContain('entries must be an array')

    const badEntry = await call({ op: 'lorebook.put', character: CHARACTER, chatId, name: 'Helper Lore', entries: [1] })
    expect(String(badEntry.body?.message)).toContain('entries[0] must be an object')

    const missingBook = await call({ op: 'lorebook.put', character: CHARACTER, chatId, name: 'Ghost Lore', entries: [] })
    expect(String(missingBook.body?.message)).toContain("lorebook 'Ghost Lore' not found")
  })

  it('scripts.put/get/reset 按聊天持久化脚本树副本，并随 snapshot 下发', async () => {
    const empty = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect((empty.body?.value as Record<string, unknown>).scriptTrees).toBeNull()

    const trees = [
      { type: 'folder', id: 'folder-1', name: 'Zod', scripts: [{ type: 'script', id: 'zod', name: 'Zod', content: 'registerMvuSchema()' }] },
      { type: 'script', id: 'panel', name: 'GM', content: 'window.panel = true', enabled: true, button: { enabled: true } },
    ]
    const put = await call({ op: 'scripts.put', character: CHARACTER, chatId, scriptTrees: trees })
    expect(put.status).toBe(200)
    expect(put.body?.value).toEqual({ type: 'character', scriptTrees: trees })

    const read = await call({ op: 'scripts.get', character: CHARACTER, chatId })
    expect(read.body?.value).toEqual({ type: 'character', preset: null, scriptTrees: trees })
    // 快照带回副本，刷新/重开 iframe 不再从卡原版起步
    const snapshot = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect((snapshot.body?.value as Record<string, unknown>).scriptTrees).toEqual(trees)
    // 其他聊天没有副本
    const otherChatId = await store.createChat(CHARACTER, HEADER)
    const other = await callFor(otherChatId, { op: 'scripts.get', character: CHARACTER, chatId: otherChatId })
    expect(other.body?.value).toEqual({ type: 'character', preset: null, scriptTrees: null })

    const reset = await call({ op: 'scripts.reset', character: CHARACTER, chatId })
    expect(reset.body?.value).toEqual({ reset: true })
    const afterReset = await call({ op: 'scripts.get', character: CHARACTER, chatId })
    expect(afterReset.body?.value).toEqual({ type: 'character', preset: null, scriptTrees: null })
  })

  it('scripts.put 拒绝形状非法的脚本树并忽略 payload 身份', async () => {
    const payloadScope = await call({ op: 'scripts.get', character: 'Spoofed Card', chatId: '' })
    expect(payloadScope.status).toBe(200)
    expect(payloadScope.body?.value).toMatchObject({ type: 'character' })

    const notArray = await call({ op: 'scripts.put', character: CHARACTER, chatId, scriptTrees: {} })
    expect(String(notArray.body?.message)).toContain('scriptTrees must be an array')

    const badNode = await call({ op: 'scripts.put', character: CHARACTER, chatId, scriptTrees: ['x'] })
    expect(String(badNode.body?.message)).toContain('scriptTrees[0] must be an object')
  })

  it('regex.put-session/get/format/reset 按聊天覆盖，生成与快照读同一份', async () => {
    await store.patchState({
      regexScripts: [
        {
          id: 'base-shared', scriptName: 'Shared Strip', findRegex: 'shared', replaceString: 'BASE',
          trimStrings: [], placement: [2], disabled: false, markdownOnly: false, promptOnly: false,
          runOnEdit: false, substituteRegex: false, minDepth: null, maxDepth: null,
        },
        {
          id: 'base-keep', scriptName: 'Base Keep', findRegex: 'keep', replaceString: 'KEPT',
          trimStrings: [], placement: [2], disabled: false, markdownOnly: false, promptOnly: false,
          runOnEdit: false, substituteRegex: false, minDepth: null, maxDepth: null,
        },
      ],
    })
    const put = await call({
      op: 'regex.put-session',
      character: CHARACTER,
      chatId,
      type: 'global',
      scripts: [
        {
          id: 'session-shared', script_name: 'Shared Strip', find_regex: 'shared', replace_string: 'SESSION',
          trim_strings: [], placement: [2], enabled: true, run_on_edit: false,
          source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false },
          destination: { display: true, prompt: true }, min_depth: null, max_depth: null,
        },
        {
          id: 'session-add', script_name: 'Session Add', find_regex: 'extra', replace_string: 'EXTRA',
          trim_strings: [], placement: [2], enabled: true, run_on_edit: false,
          source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false },
          destination: { display: true, prompt: true }, min_depth: null, max_depth: null,
        },
      ],
    })
    expect(put.status).toBe(200)
    expect(put.body?.value).toMatchObject({ type: 'global' })
    expect((put.body?.value as Record<string, any>).scripts).toHaveLength(2)

    const read = await call({ op: 'regex.get', character: CHARACTER, chatId })
    const scripts = (read.body?.value as Record<string, any>).scripts as Array<Record<string, any>>
    const byName = new Map(scripts.map((script) => [script.script_name, script]))
    expect(byName.get('Shared Strip')?.replace_string).toBe('SESSION')
    expect(byName.get('Session Add')?.replace_string).toBe('EXTRA')
    expect(byName.get('Base Keep')?.replace_string).toBe('KEPT')

    const formatted = await call({
      op: 'regex.format',
      character: CHARACTER,
      chatId,
      text: 'shared keep extra',
      placement: 2,
    })
    expect((formatted.body?.value as Record<string, unknown>).text).toBe('SESSION KEPT EXTRA')

    const snapshot = await call({ op: 'snapshot', character: CHARACTER, chatId })
    const snapshotValue = snapshot.body?.value as Record<string, any>
    expect((snapshotValue.regexScripts.global as Array<Record<string, any>>)
      .find((script) => script.scriptName === 'Shared Strip')?.replaceString).toBe('BASE')
    expect((snapshotValue.sessionRegexScripts.global as Array<Record<string, any>>)
      .map((script) => script.scriptName)).toEqual(['Shared Strip', 'Session Add'])
    // The base asset itself is untouched: only the chat overlay changed.
    const baseState = await store.getState()
    expect(baseState.regexScripts.find((script) => script.scriptName === 'Shared Strip')?.replaceString).toBe('BASE')

    const reset = await call({ op: 'regex.reset-session', character: CHARACTER, chatId, type: 'global' })
    expect(reset.body?.value).toEqual({ reset: true })
    const afterReset = await call({ op: 'regex.get', character: CHARACTER, chatId })
    const resetScripts = (afterReset.body?.value as Record<string, any>).scripts as Array<Record<string, any>>
    expect(resetScripts.some((script) => script.script_name === 'Session Add')).toBe(false)
    expect(resetScripts.find((script) => script.script_name === 'Shared Strip')?.replace_string).toBe('BASE')

    const formattedAfterReset = await call({
      op: 'regex.format', character: CHARACTER, chatId, text: 'shared', placement: 2,
    })
    expect((formattedAfterReset.body?.value as Record<string, unknown>).text).toBe('BASE')
  })

  it('regex.put-session 拒绝非法负载并忽略 payload 身份', async () => {
    const payloadScope = await call({ op: 'regex.get', character: 'Spoofed Card', chatId: '' })
    expect(payloadScope.status).toBe(200)

    const badType = await call({ op: 'regex.put-session', character: CHARACTER, chatId, type: 'bogus', scripts: [] })
    expect(String(badType.body?.message)).toContain("unsupported regex type 'bogus'")

    const notArray = await call({ op: 'regex.put-session', character: CHARACTER, chatId, type: 'global', scripts: {} })
    expect(String(notArray.body?.message)).toContain('scripts must be an array')

    const badEntry = await call({
      op: 'regex.put-session', character: CHARACTER, chatId, type: 'global',
      scripts: [{ script_name: 'Broken', find_regex: '', replace_string: 'x' }],
    })
    expect(String(badEntry.body?.message)).toContain('scripts[0] has an empty find_regex')
  })

  it('keeps script trees per source and patches script info/buttons in the session copy', async () => {
    const globalTrees = [{ type: 'script', id: 'global-1', name: 'Global', content: 'void 0' }]
    const putGlobal = await call({ op: 'scripts.put', character: CHARACTER, chatId, type: 'global', scriptTrees: globalTrees })
    expect(putGlobal.body?.value).toEqual({ type: 'global', scriptTrees: globalTrees })
    const readGlobal = await call({ op: 'scripts.get', character: CHARACTER, chatId, type: 'global' })
    expect(readGlobal.body?.value).toEqual({ type: 'global', preset: null, scriptTrees: globalTrees })

    const localTrees = [{ type: 'script', id: 'panel', name: 'GM', content: 'void 0', info: '{"x":1}', button: { enabled: true, buttons: [] } }]
    await call({ op: 'scripts.put', character: CHARACTER, chatId, scriptTrees: localTrees })
    const patched = await call({
      op: 'scripts.patch',
      character: CHARACTER,
      chatId,
      scriptId: 'panel',
      info: '{"y":2}',
      buttons: [{ name: '打开', visible: true }],
    })
    expect(patched.status).toBe(200)
    expect(patched.body?.value).toMatchObject({
      scriptId: 'panel',
      node: { info: '{"y":2}', button: { enabled: true, buttons: [{ name: '打开', visible: true }] } },
    })
    const readLocal = await call({ op: 'scripts.get', character: CHARACTER, chatId })
    const nodes = (readLocal.body?.value as Record<string, unknown>).scriptTrees as Array<Record<string, unknown>>
    expect(nodes[0].info).toBe('{"y":2}')
  })

  it('creates and deletes session-scoped world books without touching shared assets', async () => {
    const sessionChatId = await store.createChat(CHARACTER, HEADER)
    const created = await callFor(sessionChatId, {
      op: 'lorebook.create',
      character: CHARACTER,
      chatId: sessionChatId,
      name: 'Session Book',
      entries: [{ uid: 0, comment: 'one', content: 'hello', key: [] }],
    })
    expect(created.status).toBe(200)
    expect(created.body?.value).toMatchObject({ name: 'Session Book' })
    const read = await callFor(sessionChatId, { op: 'lorebook.get', character: CHARACTER, chatId: sessionChatId, name: 'Session Book' })
    expect((read.body?.value as Record<string, unknown>).entries).toHaveLength(1)
    const names = await callFor(sessionChatId, { op: 'lorebook.list', character: CHARACTER, chatId: sessionChatId })
    expect((names.body?.value as Record<string, unknown>).names).toContain('Session Book')
    // A shared asset name cannot be re-created by a frontend.
    const duplicate = await callFor(sessionChatId, { op: 'lorebook.create', character: CHARACTER, chatId: sessionChatId, name: 'Helper Lore', entries: [] })
    expect(String(duplicate.body?.message)).toContain('shared asset')

    const deleted = await callFor(sessionChatId, { op: 'lorebook.delete', character: CHARACTER, chatId: sessionChatId, name: 'Session Book' })
    expect(deleted.body?.value).toEqual({ name: 'Session Book', deleted: true })
    const gone = await callFor(sessionChatId, { op: 'lorebook.get', character: CHARACTER, chatId: sessionChatId, name: 'Session Book' })
    expect(gone.status).toBe(500)
    // The base asset is still readable in a chat without an overlay.
    const otherChatId = await store.createChat(CHARACTER, HEADER)
    const base = await callFor(otherChatId, { op: 'lorebook.get', character: CHARACTER, chatId: otherChatId, name: 'Helper Lore' })
    expect((base.body?.value as Record<string, unknown>).entries).toHaveLength(1)
  })

  it('binds a chat world book and reports it in the snapshot', async () => {
    const set = await call({ op: 'chat.world.set', character: CHARACTER, chatId, name: 'Helper Lore' })
    expect(set.body?.value).toEqual({ name: 'Helper Lore' })
    const snapshot = await call({ op: 'snapshot', character: CHARACTER, chatId })
    expect((snapshot.body?.value as Record<string, unknown>).worlds).toMatchObject({ chat: 'Helper Lore' })
    await call({ op: 'chat.world.set', character: CHARACTER, chatId, name: null })
  })

  it('stores session preset/persona copies and merges them into the snapshot', async () => {
    const presetPut = await call({
      op: 'presets.put',
      character: CHARACTER,
      chatId,
      name: 'Session Preset',
      preset: { name: 'Session Preset', prompts: [{ name: 'p', content: 'c' }], prompt_order: [] },
    })
    expect(presetPut.status).toBe(200)
    const personaPut = await call({
      op: 'personas.put',
      character: CHARACTER,
      chatId,
      name: 'Session Persona',
      persona: { name: 'Session Persona', description: 'd' },
    })
    expect(personaPut.status).toBe(200)
    const snapshot = await call({ op: 'snapshot', character: CHARACTER, chatId })
    const value = snapshot.body?.value as Record<string, any>
    expect(value.presets.names).toContain('Session Preset')
    expect(value.presets.values['Session Preset'].prompts[0].content).toBe('c')
    expect(value.personas.names).toContain('Session Persona')
    expect(value.personas.values['Session Persona'].description).toBe('d')
  })

  it('rotates message floors in the session chat', async () => {
    const rotateChatId = await store.createChat(CHARACTER, HEADER, [
      { name: CHARACTER, is_user: false, is_system: false, send_date: '', mes: 'a' },
      { name: CHARACTER, is_user: false, is_system: false, send_date: '', mes: 'b' },
      { name: CHARACTER, is_user: false, is_system: false, send_date: '', mes: 'c' },
      { name: CHARACTER, is_user: false, is_system: false, send_date: '', mes: 'd' },
    ])
    const rotated = await callFor(rotateChatId, { op: 'messages.rotate', character: CHARACTER, chatId: rotateChatId, begin: 0, middle: 2, end: 4 })
    expect(rotated.status).toBe(200)
    const read = await callFor(rotateChatId, { op: 'messages.get', character: CHARACTER, chatId: rotateChatId, range: '0-3' })
    const messages = read.body?.value as Array<Record<string, unknown>>
    expect(messages.map((message) => message.message)).toEqual(['c', 'd', 'a', 'b'])
  })

  it('renders card-authored EJS with the chat variable scope', async () => {
    const evalChatId = await store.createChat(CHARACTER, HEADER)
    await callFor(evalChatId, {
      op: 'variables.replace',
      character: CHARACTER,
      chatId: evalChatId,
      scope: 'chat',
      variables: { affection: 7 },
    })
    const rendered = await callFor(evalChatId, {
      op: 'template.render',
      character: CHARACTER,
      chatId: evalChatId,
      code: '<%= getvar("affection") %>-<%= getUserName() %>',
      context: {},
    })
    expect(rendered.status).toBe(200)
    expect((rendered.body?.value as Record<string, unknown>).text).toBe(`7-${HEADER.user_name}`)
  })

  it('honors the profile template kill switch on template.render', async () => {
    setTemplatesEnabledFlag(false)
    try {
      const rendered = await call({
        op: 'template.render',
        character: CHARACTER,
        chatId,
        code: '<%= 1 + 1 %>',
        context: {},
      })
      expect(rendered.status).toBe(403)
      expect(String(rendered.body?.message)).toContain('template rendering is disabled')
    } finally {
      setTemplatesEnabledFlag(true)
    }
  })

  it('rejects session-scoped ops for a malformed token with no chatId', async () => {
    // `helper/bind` refuses an empty chatId, so this can only come from a future
    // issuer bug. Keep the defense-in-depth checks covered anyway.
    const malformed = createHelperBinding(CHARACTER, '')
    const cases: Array<{ body: Record<string, unknown>; message: string }> = [
      { body: { op: 'scripts.get' }, message: 'chatId is required for scripts.get' },
      { body: { op: 'scripts.put', scriptTrees: [] }, message: 'chatId is required for scripts.put' },
      { body: { op: 'scripts.reset' }, message: 'chatId is required for scripts.reset' },
      { body: { op: 'lorebook.put', name: 'Helper Lore', entries: [] }, message: 'chatId is required for lorebook.put' },
      { body: { op: 'regex.put-session', type: 'global', scripts: [] }, message: 'chatId is required for regex.put-session' },
      { body: { op: 'regex.reset-session' }, message: 'chatId is required for regex.reset-session' },
      { body: { op: 'storage.set', storage: {} }, message: 'chatId is required for storage.set' },
    ]
    for (const entry of cases) {
      const result = await callWithToken({ ...entry.body, character: CHARACTER, chatId }, malformed)
      expect(result.status).toBe(500)
      expect(String(result.body?.message)).toContain(entry.message)
    }
  })

  it('rejects cross-site mutating requests at the route boundary', async () => {
    const res = makeResponse()
    await apiHandler(makeRequest(
      { op: 'snapshot', character: CHARACTER, chatId },
      '/api/dsh-soulmojito/helper',
      'POST',
      {
        host: '127.0.0.1:3456',
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
    ), res)
    expect(res.statusCode).toBe(403)
    expect(String(JSON.parse(res.chunks.join('')).message)).toContain('cross-origin')
  })

  it('rejects a form-encoded helper body with 415 before routing', async () => {
    const res = makeResponse()
    await apiHandler(makeRequest(
      { op: 'snapshot', character: CHARACTER, chatId },
      '/api/dsh-soulmojito/helper',
      'POST',
      { host: '127.0.0.1:3456', 'content-type': 'text/plain' },
    ), res)
    expect(res.statusCode).toBe(415)
    expect(String(JSON.parse(res.chunks.join('')).message)).toContain('content-type')
  })

  it('lets a loopback same-origin JSON helper call through the guard', async () => {
    const res = makeResponse()
    const token = await tokenFor(CHARACTER, chatId)
    await apiHandler(makeRequest(
      { op: 'snapshot', character: CHARACTER, chatId },
      '/api/dsh-soulmojito/helper',
      'POST',
      {
        host: '127.0.0.1:3456',
        origin: 'http://127.0.0.1:3456',
        'content-type': 'application/json',
        [HELPER_TOKEN_HEADER]: token,
      },
    ), res)
    expect(res.statusCode).toBe(200)
  })

  it('requires a helper token and rebinds after the token expired', async () => {
    const missing = await post('helper', { op: 'snapshot', character: CHARACTER, chatId })
    expect(missing.status).toBe(401)
    expect(String(missing.body?.message)).toContain('helper binding required')

    const invalid = await callWithToken({ op: 'snapshot', character: CHARACTER, chatId }, 'not-issued')
    expect(invalid.status).toBe(401)
    expect(String(invalid.body?.message)).toContain('invalid or expired helper binding token')

    const first = await issueToken(CHARACTER, chatId)
    expect((await callWithToken({ op: 'snapshot', character: CHARACTER, chatId }, first)).status).toBe(200)

    expireHelperBindingsForTests()
    const expired = await callWithToken({ op: 'snapshot', character: CHARACTER, chatId }, first)
    expect(expired.status).toBe(401)

    const rebound = await issueToken(CHARACTER, chatId)
    expect(rebound).not.toBe(first)
    const retried = await callWithToken({ op: 'snapshot', character: CHARACTER, chatId }, rebound)
    expect(retried.status).toBe(200)
  })
})
