import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, type Mock, vi } from 'vitest'
import { apply } from '../src/index.js'
import { apply as applyAgentTavern, type AgentContextLike } from '../src/agent-tavern/agent.js'
import { registeredAgentPromptParts } from '../src/agent-tavern/prompt-parts.js'
import { MemoryStore, TavernStore } from '../../tavern-store/src/index.js'
import { parseRegexScripts } from '../../tavern-format/src/index.js'
import { resetWorldEntryCountCache } from '../src/http/world-entry-counts.js'

const CHARACTER = '露西'

function base64Url(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function makeAgent(id: string, hostFormatVersion?: number) {
  const events: Array<{ type: string; data: unknown; opts?: unknown }> = []
  const injections: unknown[] = []
  return {
    id,
    ctx: { id },
    injections,
    // 宿主 AgentLoop 的公开运行状态对象：构造函数从 turnBoundary.lastTurn 快照一次，
    // 之后只在 turn 结束时更新（dsh-agent-loop/lib/index.js 的 ReactLoopAgent）。
    // 插件写入 turn 边界后必须推进 phase.lastTurn，否则 live loop 会重复轮号。
    phase: { kind: 'idle', lastTurn: 0 },
    inject: (message: unknown) => { injections.push(message) },
    session: {
      // 宿主 Session 公开 header：rc.2 为 format v4。省略时按旧宿主（v0 形状）处理。
      ...(hostFormatVersion === undefined ? {} : { header: { version: hostFormatVersion } }),
      events,
      append: (type: string, data: unknown, opts?: unknown) => {
        events.push(opts === undefined ? { type, data } : { type, data, opts })
      },
    },
  }
}

// 注入消息是宿主面 unknown：用 in/typeof 逐层收窄文本，避免 unchecked cast。
function injectedTextOf(value: unknown): string {
  if (typeof value !== 'object' || value === null || !('content' in value)) throw new Error('injected message has no content')
  const content = value.content
  if (!Array.isArray(content)) throw new Error('injected message content is not an array')
  const first: unknown = content[0]
  if (typeof first !== 'object' || first === null || !('text' in first) || typeof first.text !== 'string') {
    throw new Error('injected message has no text part')
  }
  return first.text
}

// DSH 0.1.2 的 Session 形状：事件日志是私有 log + snapshotEvents() 冻结快照，
// 没有 events 数组属性（激活曾在此形状上抛 reading 'some' of undefined）。
function makeHostSessionAgent(id: string) {
  const injections: unknown[] = []
  const log: Array<{ type: string; seq: number; time: number; data: unknown; opts?: unknown }> = []
  return {
    id,
    ctx: { id },
    injections,
    phase: { kind: 'idle', lastTurn: 0 },
    inject: (message: unknown) => { injections.push(message) },
    log,
    session: {
      log,
      snapshotEvents: () => Object.freeze([...log]),
      append: (type: string, data: unknown, opts?: unknown) => {
        log.push({ type, seq: log.length, time: 0, data, ...(opts === undefined ? {} : { opts }) })
      },
    },
  }
}

// DSH 0.2.0-rc.2 的 Session 形状：header.version = 4（format v4），事件日志经
// snapshotEvents() 快照读取。用于断言 v4 会话的 settlement/词汇表合规性。
function makeV4SessionAgent(id: string) {
  const agent = makeHostSessionAgent(id)
  return { ...agent, session: { ...agent.session, header: { version: 4 } } }
}

function makeRequest(body: unknown, url = '/api/dsh-soulmojito/generate', method = 'POST') {
  const listeners = new Map<string, (value?: unknown) => void>()
  return {
    method,
    url,
    on: (event: string, listener: (value?: unknown) => void) => {
      listeners.set(event, listener)
      if (event === 'end') {
        listeners.get('data')?.(Buffer.from(JSON.stringify(body)))
        listener()
      }
      return undefined
    },
    destroy: () => {},
  }
}

function makeGetRequest(url: string) {
  return {
    method: 'GET',
    url,
    on: () => undefined,
    destroy: () => {},
  }
}

function makeResponse() {
  const chunks: string[] = []
  const response = {
    chunks,
    statusCode: 0,
    writableEnded: false,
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

function turnStarts(agent: ReturnType<typeof makeAgent>) {
  return agent.session.events.filter((event) => event.type === 'turn/start')
}

describe('internal Tavern session bridge occupation', () => {
  let home: string
  let store: TavernStore
  let handler: (input: { agent: unknown; rawInput: string }) => Promise<{ kind: string }>
  let apiHandler: (req: unknown, res: unknown) => Promise<void>
  let agents: Map<string, ReturnType<typeof makeAgent>>
  let recomposeCalls: Array<{ agent: unknown; presetId: string }>
  let llmRequests: Array<{ system?: string }>
  // 宿主 logger 的 warn 通道：激活路径的降级必须留痕，不能静默。
  let warn: Mock<(message?: unknown) => void>
  let failGeneration = false
  // ST 思考+正文双通道流式：打开后 llm.stream 桩先吐 reasoning-delta 再吐正文。
  let reasoningGeneration = false
  let chatId: string
  let emptyChatId: string

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'dsh-soulmojito-occupy-'))
    process.env.DSH_HOME = home
    store = await TavernStore.open(join(home, 'soulmojito'))
    await store.importCharacter({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: CHARACTER, description: 'A test character', personality: '', scenario: '', first_mes: 'Hello',
        mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
        alternate_greetings: [], tags: [], creator: '', character_version: '',
        character_book: {
          entries: [
            { id: 10, keys: [], content: 'embedded default lore', enabled: true, insertion_order: 100, constant: true },
            { id: 11, keys: ['secret'], content: 'embedded keyword lore', enabled: true, insertion_order: 90, constant: false },
          ],
        },
        extensions: {
          world: 'Linked Lore',
          regex_scripts: {
            scripts: [{
              scriptName: 'filter linked lore', findRegex: 'unfiltered lore', replaceString: 'filtered lore',
              placement: [5],
            }],
          },
        },
      },
    })
    await store.importWorldFile('Linked Lore', {
      entries: {
        '0': {
          uid: 0, key: [], keysecondary: [], comment: 'linked', content: 'unfiltered lore',
          constant: true, selective: false, order: 100, position: 0, disable: false,
        },
      },
    })
    await store.importWorldFile('Active Lore', {
      entries: {
        '0': {
          uid: 0, key: [], keysecondary: [], comment: 'active', content: 'unfiltered active lore',
          constant: true, selective: false, order: 100, position: 0, disable: false,
        },
        '1': {
          uid: 1, key: ['trigger'], keysecondary: [], comment: 'keyword', content: 'active keyword lore',
          constant: false, selective: false, order: 90, position: 0, disable: false,
        },
        '2': {
          uid: 2, key: [], keysecondary: [], comment: 'disabled', content: 'disabled default lore',
          constant: true, selective: false, order: 80, position: 0, disable: true,
        },
      },
    })
    await store.patchState({
      activeWorlds: ['Active Lore'],
      regexScripts: parseRegexScripts([{
        scriptName: 'filter active lore', findRegex: 'unfiltered active lore', replaceString: 'filtered active lore',
        placement: [5],
      }]),
    })
    chatId = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused',
      chat_metadata: { createdAt: new Date().toISOString(), timedWorldInfo: {} },
    }, [])
    // AgentTavern 激活测试专用：保持零消息，下面的 ST 生成测试只写 chatId。
    emptyChatId = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused',
      chat_metadata: { createdAt: new Date().toISOString(), timedWorldInfo: {} },
    }, [])

    let definition: { handler: (input: { agent: unknown; rawInput: string }) => Promise<{ kind: string }> } | undefined
    agents = new Map()
    recomposeCalls = []
    llmRequests = []
    warn = vi.fn<(message?: unknown) => void>()
    apply({
      systemPrompt: { section: () => {}, context: () => {} },
      logger: { warn },
      commands: { register: (def) => { definition = def } },
      webServer: { register: (def) => { apiHandler = def.handler; return () => {} } },
      agentPresets: {
        mount: async () => ({ id: 'agent-tavern' }),
        recompose: async (agent: unknown, presetId: string) => {
          recomposeCalls.push({ agent, presetId })
          return { id: presetId }
        },
        compositionInventory: async () => [{ id: 'standard' }, { id: 'agent-tavern' }, { id: 'agent-novel' }, { id: 'card-workbench' }, { id: 'card-workbench-native' }],
      },
      tools: { register: () => {} },
      llm: {
        stream: async function* (request: { system?: string }) {
          llmRequests.push(request)
          if (failGeneration) throw new Error('test generation failure')
          if (reasoningGeneration) yield { type: 'reasoning-delta', text: '(inner reasoning)' }
          yield { type: 'text-delta', text: 'reply' }
          yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 89, cacheWriteTokens: 0 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      agents: { get: (id: string) => agents.get(id) },
      effect: (fn) => { fn(); return () => {} },
    } as never)
    expect(definition).toBeDefined()
    expect((definition as { name?: string }).name).toBe('dsh-soulmojito-session')
    handler = definition!.handler
    expect(apiHandler).toBeDefined()
  })

  afterAll(() => {
    delete process.env.DSH_HOME
    rmSync(home, { recursive: true, force: true })
  })

  it('appends an occupation turn pair when the host session has no turn/start', async () => {
    const agent = makeAgent('session-a')
    const result = await handler({ agent, rawInput: base64Url({ character: CHARACTER, chatId }) })
    expect(result.kind).toBe('success')
    expect((await store.getState()).sessionBindings['session-a']).toEqual({ architecture: 'st', character: CHARACTER, chatId })
    const starts = turnStarts(agent)
    expect(starts).toHaveLength(1)
    expect(starts[0]!.data).toEqual({ turn: 1 })
    const ends = agent.session.events.filter((event) => event.type === 'turn/end')
    expect(ends).toHaveLength(1)
    expect(ends[0]!.data).toEqual({ turn: 1, reason: { kind: 'completed' } })
    // 占位 turn 必须同时推进 live loop 的轮次基线：宿主的 AgentLoop 在会话创建时
    // 就快照了 lastTurn = 0，不推进的话原生下一轮会再写 turn/start { turn: 1 }，
    // v4 关系准入会判整个会话损坏（真实会话 session-4c468689 即此形状）。
    expect(agent.phase.lastTurn).toBe(1)
  })

  it('leaves no turn boundary behind when the host loop base cannot be advanced', async () => {
    const agent = makeAgent('session-a')
    // 宿主换代：phase 不再可推进（缺失/冻结）。此时宁可不占位，也不写坏会话。
    delete (agent as { phase?: unknown }).phase
    const result = await handler({ agent, rawInput: base64Url({ character: CHARACTER, chatId }) })
    expect(result.kind).toBe('success')
    expect(turnStarts(agent)).toHaveLength(0)
  })

  it('is idempotent: repairing an already-occupied session appends no further turns', async () => {
    const agent = makeAgent('session-a')
    await handler({ agent, rawInput: base64Url({ character: CHARACTER, chatId }) })
    expect(turnStarts(agent)).toHaveLength(1)
    // D-2（决策 2026-10-11-confirmable-session-writes）：激活 marker 的追加分派
    // 从「插件库绑定 diff」改为「会话日志在场判定」——本用例的新 agent 日志里
    // 没有同角色 marker（旧断言为 0），自愈补写恰好一次；turn 占对仍幂等。
    const markers = agent.session.events.filter((event) => event.type === 'user/message')
    expect(markers).toHaveLength(1)
    expect((markers[0]!.data as { source?: { summary?: string } }).source?.summary).toBe(`Tavern: ${CHARACTER}`)
    // marker 已在场时，重复激活不再叠加。
    await handler({ agent, rawInput: base64Url({ character: CHARACTER, chatId }) })
    expect(agent.session.events.filter((event) => event.type === 'user/message')).toHaveLength(1)
    expect(turnStarts(agent)).toHaveLength(1)
  })

  it('occupies a DSH 0.1.2 session whose event log rides snapshotEvents()', async () => {
    const agent = makeHostSessionAgent('session-012-st')
    const result = await handler({ agent, rawInput: base64Url({ character: CHARACTER, chatId }) })
    expect(result.kind).toBe('success')
    expect((await store.getState()).sessionBindings['session-012-st']).toEqual({ architecture: 'st', character: CHARACTER, chatId })
    const starts = agent.log.filter((event) => event.type === 'turn/start')
    expect(starts).toHaveLength(1)
    expect(starts[0]!.data).toEqual({ turn: 1 })
  })

  it('does not pollute a session that already has real host turns', async () => {
    const agent = makeAgent('session-b')
    agent.session.append('turn/start', { turn: 7 })
    await handler({ agent, rawInput: base64Url({ character: CHARACTER, chatId }) })
    expect(turnStarts(agent)).toHaveLength(1)
    expect(agent.session.events.filter((event) => event.type === 'turn/end')).toHaveLength(0)
  })

  it('mirrors Tavern generation into the native session trace with usage (pre-v4 host session)', async () => {
    const agent = makeAgent('session-generate')
    agents.set(agent.id, agent)
    const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
    const req = makeRequest({
      character: CHARACTER,
      chatId,
      message: 'Write a reply',
      revision: snapshot!.revision,
      sessionId: agent.id,
    })
    const res = makeResponse()
    await apiHandler(req, res)
    const eventTypes = agent.session.events.map((event) => event.type)
    expect(eventTypes).toEqual([
      'turn/start', 'user/message', 'step/start',
      'assistant/message', 'step/end', 'turn/end',
    ])
    const assistant = agent.session.events.find((event) => event.type === 'assistant/message')
    expect((assistant?.data as { usage?: unknown }).usage).toEqual({
      inputTokens: 11, outputTokens: 7, cacheReadTokens: 89, cacheWriteTokens: 0,
    })
    // v4 前格式不写 settlement 成员：老宿主工件升级时多余成员会毒化会话。
    expect(assistant?.data).not.toHaveProperty('stream')
    expect((agent.session.events.at(-1)?.data as { reason?: unknown }).reason).toEqual({ kind: 'completed' })
    expect(res.chunks.some((chunk) => chunk.includes('"type":"saved"'))).toBe(true)
  })

  // ST 思考+正文双通道流式（2026-10-11）：reasoning-delta 必须逐 chunk 以
  // {type:'reasoning'} SSE 下发（客户端 run.streamReasoning 通道消费的契约），
  // 并在保存时落 extra.reasoning / swipe_info[].extra.reasoning（思考块的持久
  // 数据源）。正文 delta 通道不受影响。
  it('streams reasoning deltas over SSE and persists them on the saved message', async () => {
    reasoningGeneration = true
    try {
      const agent = makeAgent('session-generate-reasoning')
      agents.set(agent.id, agent)
      const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
      const res = makeResponse()
      await apiHandler(makeRequest({
        character: CHARACTER,
        chatId,
        message: 'Think then reply',
        revision: snapshot!.revision,
        sessionId: agent.id,
      }), res)
      const reasoningChunks = res.chunks.filter((chunk) => chunk.includes('"type":"reasoning"'))
      expect(reasoningChunks).toEqual(['{"type":"reasoning","text":"(inner reasoning)"}\n'])
      const deltaChunks = res.chunks.filter((chunk) => chunk.includes('"type":"delta"'))
      expect(deltaChunks).toEqual(['{"type":"delta","text":"reply"}\n'])
      const savedChunk = res.chunks.find((chunk) => chunk.includes('"type":"saved"'))
      expect(savedChunk).toBeDefined()
      const saved = JSON.parse(savedChunk!) as { chat: { messages: Array<{ extra?: { reasoning?: string }, swipe_info?: Array<{ extra?: { reasoning?: string } }> }> } }
      const savedMessage = saved.chat.messages.at(-1)!
      expect(savedMessage.extra?.reasoning).toBe('(inner reasoning)')
      expect(savedMessage.swipe_info?.[0]?.extra?.reasoning).toBe('(inner reasoning)')
    } finally {
      reasoningGeneration = false
    }
  })

  it('writes v4 settlement fields on a format-v4 host session and drops assistant/chunk', async () => {
    const agent = makeV4SessionAgent('session-generate')
    agents.set(agent.id, agent)
    const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
    await apiHandler(makeRequest({
      character: CHARACTER,
      chatId,
      message: 'Write another reply',
      revision: snapshot!.revision,
      sessionId: agent.id,
    }), makeResponse())
    const eventTypes = agent.log.map((event) => event.type)
    expect(eventTypes).toEqual([
      'turn/start', 'user/message', 'step/start',
      'assistant/message', 'step/end', 'turn/end',
    ])
    // assistant/chunk 是 v0 词汇，v4 宿主加载期整会话拒载，绝不允许再出现。
    expect(agent.log.some((event) => event.type === 'assistant/chunk')).toBe(false)
    const assistant = agent.log.find((event) => event.type === 'assistant/message')
    // v4 settlement 校验要求 data.stream 为数组（有 usage 也不豁免），缺失时
    // append 成功但重载即拒载。
    expect(assistant?.data).toMatchObject({ turn: 1, step: 1, stream: [] })
  })

  it('records no v0 assistant/chunk stream rows on a v4 host session', async () => {
    // `assistant/chunk` 在 v4 词汇表里不存在，写进 v4 会话会让持久化校验以
    // "unknown to this harness and not marked ignorable" 拒绝整个会话文件
    // （v1→v2 迁移会消费这个类型，v4 日志不可能合法地包含它）。
    const agent = makeAgent('session-generate-v4', 4)
    agents.set(agent.id, agent)
    const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
    const res = makeResponse()
    await apiHandler(makeRequest({
      character: CHARACTER,
      chatId,
      message: 'Write a reply',
      revision: snapshot!.revision,
      sessionId: agent.id,
    }), res)
    expect(agent.session.events.map((event) => event.type)).toEqual([
      'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
  })

  it('automatically loads active/linked worlds and global/card regex in ST mode', async () => {
    const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
    const res = makeResponse()
    await apiHandler(makeRequest({
      character: CHARACTER,
      chatId,
      message: 'Continue',
      revision: snapshot!.revision,
      sessionId: 'session-generate',
    }), res)
    const request = llmRequests.at(-1)
    expect(request?.system).toContain('filtered lore')
    expect(request?.system).not.toContain('unfiltered lore')
    expect(request?.system).toContain('filtered active lore')
    expect(request?.system).not.toContain('unfiltered active lore')
  })

  it('rejects the ST generation endpoint for an AgentTavern binding', async () => {
    await store.updateState((state) => ({
      sessionBindings: {
        ...state.sessionBindings,
        'session-native': { architecture: 'agent-tavern', contextMode: 'dsh-native', character: CHARACTER, chatId },
      },
    }))
    const snapshot = await store.getChatSnapshot(CHARACTER, chatId)
    const res = makeResponse()
    await apiHandler(makeRequest({
      character: CHARACTER,
      chatId,
      message: 'Must not use ST generation',
      revision: snapshot!.revision,
      sessionId: 'session-native',
    }), res)
    expect(res.statusCode).toBe(409)
    expect(res.chunks.join('')).toContain('TAVERN_ARCHITECTURE_CONFLICT')
  })

  it('recomposes a blank session with AgentTavern without occupying native turns', async () => {
    const agent = makeAgent('session-agent-tavern')
    const result = await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: emptyChatId, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    expect(result.kind).toBe('success')
    expect(recomposeCalls).toEqual([{ agent: agent.ctx, presetId: 'agent-tavern' }])
    expect(agent.session.events).toEqual([{ type: 'agent-preset/selected', data: { agentPreset: 'agent-tavern' } }])
    expect(turnStarts(agent)).toHaveLength(0)
    expect(agent.injections).toHaveLength(0)
  })

  it('repairs a blank session whose last selected preset was clobbered to the host default', async () => {
    recomposeCalls.length = 0
    const agent = makeAgent('session-agent-clobbered')
    agent.session.events.push(
      { type: 'agent-preset/selected', data: { agentPreset: 'agent-tavern' } },
      // DSH 0.2.1 reuseLive：blank 会话被默认 preset 复用后追加的第二条。
      { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
    )
    const result = await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: emptyChatId, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    expect(result.kind).toBe('success')
    expect(recomposeCalls).toEqual([{ agent: agent.ctx, presetId: 'agent-tavern' }])
    expect(agent.session.events
      .filter((event) => event.type === 'agent-preset/selected')
      .map((event) => (event.data as { agentPreset: string }).agentPreset))
      .toEqual(['agent-tavern', 'standard', 'agent-tavern'])
  })

  it('refuses to re-select a started session whose last preset is explicitly different', async () => {
    recomposeCalls.length = 0
    const agent = makeAgent('session-agent-started-other-preset')
    await store.updateState((state) => ({
      sessionBindings: {
        ...state.sessionBindings,
        [agent.id]: { architecture: 'agent-tavern', contextMode: 'dsh-native', character: CHARACTER, chatId: emptyChatId },
      },
    }))
    agent.session.events.push(
      { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    )
    await expect(handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: emptyChatId, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })).rejects.toThrow("already started under preset 'standard'")
    expect(recomposeCalls).toEqual([])
  })

  it('imports the greeting and existing history into a fresh AgentTavern session', async () => {
    const now = new Date().toISOString()
    const greetingChat = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused',
      chat_metadata: { createdAt: now, timedWorldInfo: {} },
    }, [
      { name: CHARACTER, is_user: false, is_system: false, send_date: now, mes: '早上好，旅行者。' },
      { name: 'User', is_user: true, is_system: false, send_date: now, mes: '你也是早上好。' },
      { name: CHARACTER, is_user: false, is_system: false, send_date: now, mes: '今天想去哪里？' },
    ])
    const agent = makeAgent('session-agent-greeting', 4)
    const result = await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: greetingChat, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    expect(result.kind).toBe('success')
    // 导入写出完整 turn/step 边界（v4 准入要求 assistant/message 落在打开的
    // turn+step 内），最后一个导入轮号必须同时推进 live loop 的轮次基线，
    // 否则 loop 的首轮会重复 turn 1 并被准入拒绝。历史之前先写受保护 system
    // 头（turn 1）：surface 首个节点必须是 system/message，否则 live 首轮的
    // system prompt 提交触发 `system/message requires a protected first surface
    // head`，会话在磁盘上判损坏。
    expect(agent.session.events.map((event) => event.type)).toEqual([
      'agent-preset/selected',
      'turn/start', 'step/start', 'system/message', 'step/end', 'turn/end',
      'turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end',
      'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    expect(agent.phase.lastTurn).toBe(3)
    const head = agent.session.events[3]!
    expect(head.data).toMatchObject({
      turn: 1,
      step: 1,
      // 恢复校验要求 system/message 的 source 恰好是 system-prompt（与宿主
      // createSystemMessage 同形）；plugin/marker 成员会被 seed/observe 拒绝。
      message: { role: 'system', content: [], source: { kind: 'system-prompt' } },
    })
    expect(head.opts).toEqual({ surfaceOp: 'append' })
    const greeting = agent.session.events[8]!
    expect(greeting.data).toMatchObject({
      turn: 2,
      step: 1,
      // v4 assistant 结算契约：token-meter 的 usageOf() 在 usage/stream 双缺时
      // 抛 TypeError（"reading 'length'"），会话所有投影读取随之失败。
      stream: [],
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '早上好，旅行者。' }],
        source: { kind: 'model', provider: 'dsh-soulmojito', model: 'agent-tavern-import' },
      },
    })
    expect(greeting.opts).toEqual({ surfaceOp: 'append' })
    expect((greeting.data as { usage?: unknown }).usage).toBeUndefined()
    const importedUser = agent.session.events[12]!
    expect(importedUser.data).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: '你也是早上好。' }],
      source: { kind: 'plugin:dsh-soulmojito' },
    })
    expect(importedUser.opts).toEqual({ surfaceOp: 'append' })
    const followUp = agent.session.events[14]!
    expect(followUp.data).toMatchObject({
      turn: 3,
      step: 1,
      message: {
        content: [{ type: 'text', text: '今天想去哪里？' }],
        source: { kind: 'model', provider: 'dsh-soulmojito', model: 'agent-tavern-import' },
      },
    })
    expect(turnStarts(agent).map((event) => event.data)).toEqual([{ turn: 1 }, { turn: 2 }, { turn: 3 }])
  })

  it('preloads preset non-system entries as message frames before the imported history', async () => {
    await store.putPreset('Frame Preset', {
      temperature: 0.7,
      prompts: [
        { name: 'Main', identifier: 'main', role: 'system', content: 'SYSTEM RULE for {{char}}.', system_prompt: true },
        { name: 'Frame A', identifier: 'frameA', role: 'user', content: 'FRAME A for {{char}}.', system_prompt: true },
        { name: 'Sample B', identifier: 'sampleB', role: 'assistant', content: 'SAMPLE B from {{char}}.', system_prompt: true },
        { name: 'Frame C', identifier: 'frameC', role: 'user', content: 'FRAME C.', system_prompt: true },
      ],
      prompt_order: [{
        character_id: 100001,
        order: [
          { identifier: 'main', enabled: true },
          { identifier: 'frameA', enabled: true },
          { identifier: 'sampleB', enabled: true },
          { identifier: 'frameC', enabled: true },
        ],
      }],
    })
    const previousState = await store.getState()
    await store.updateState(() => ({ activePreset: 'Frame Preset' }))
    try {
      const now = new Date().toISOString()
      const framedChat = await store.createChat(CHARACTER, {
        user_name: 'unused', character_name: 'unused',
        chat_metadata: { createdAt: now, timedWorldInfo: {} },
      }, [{ name: CHARACTER, is_user: false, is_system: false, send_date: now, mes: '早上好。' }])
      const agent = makeAgent('session-agent-preamble', 4)
      const result = await handler({
        agent,
        rawInput: base64Url({ character: CHARACTER, chatId: framedChat, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
      })
      expect(result.kind).toBe('success')
      // 计划顺序：预设非 system 条目先于历史；turn 号从受保护头之后顺延。
      expect(agent.session.events.map((event) => event.type)).toEqual([
        'agent-preset/selected',
        'turn/start', 'step/start', 'system/message', 'step/end', 'turn/end',
        'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
        'turn/start', 'user/message', 'turn/end',
        'turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end',
      ])
      expect(turnStarts(agent).map((event) => event.data)).toEqual([
        { turn: 1 }, { turn: 2 }, { turn: 3 }, { turn: 4 },
      ])
      const preambleUser = agent.session.events[7]!
      expect(preambleUser.data).toMatchObject({
        role: 'user',
        // 与历史同一份 tavernMacroExpand：{{char}} 已展开，原文不落库。
        content: [{ type: 'text', text: 'FRAME A for 露西.' }],
        source: { kind: 'plugin:dsh-soulmojito', form: 'instructions', presetUserBlock: true },
      })
      const preambleAssistant = agent.session.events[9]!
      expect(preambleAssistant.data).toMatchObject({
        turn: 2,
        step: 1,
        stream: [],
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'SAMPLE B from 露西.' }],
          source: { kind: 'model', provider: 'dsh-soulmojito', model: 'agent-tavern-preset' },
        },
      })
      const secondUser = agent.session.events[13]!
      expect(secondUser.data).toMatchObject({
        content: [{ type: 'text', text: 'FRAME C.' }],
        source: { kind: 'plugin:dsh-soulmojito', form: 'instructions', presetUserBlock: true },
      })
      // 历史开场白在 preamble 之后，自成 turn 4。
      const greeting = agent.session.events[17]!
      expect(greeting.data).toMatchObject({
        turn: 4,
        step: 1,
        message: {
          content: [{ type: 'text', text: '早上好。' }],
          source: { kind: 'model', provider: 'dsh-soulmojito', model: 'agent-tavern-import' },
        },
      })
      // live loop 的轮次基线推进到计划最后一个 turn。
      expect(agent.phase.lastTurn).toBe(4)
    } finally {
      await store.updateState(() => ({ activePreset: previousState.activePreset }))
    }
  })

  it('keeps activation alive and skips the preamble when the active preset is corrupt', async () => {
    // getPreset 原样 JSON.parse（tavern-store），损坏文件会抛错。激活不能因此中止：
    // 绑定与历史导入才是主路径。这里也不调用 defaultPreset()——默认预设只含
    // system 条目、preamble 同样为空，回落不会产生帧，只会掩盖预设不可读。
    const corruptPath = join(store.rootPath, 'presets', 'Corrupt.json')
    writeFileSync(corruptPath, '{')
    const previousState = await store.getState()
    await store.updateState(() => ({ activePreset: 'Corrupt' }))
    warn.mockClear()
    try {
      const now = new Date().toISOString()
      const corruptChat = await store.createChat(CHARACTER, {
        user_name: 'unused', character_name: 'unused',
        chat_metadata: { createdAt: now, timedWorldInfo: {} },
      }, [{ name: CHARACTER, is_user: false, is_system: false, send_date: now, mes: '早上好。' }])
      const agent = makeAgent('session-agent-corrupt-preset', 4)
      const result = await handler({
        agent,
        rawInput: base64Url({ character: CHARACTER, chatId: corruptChat, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
      })
      expect(result.kind).toBe('success')
      // 历史导入计划照常：开场白以 agent-tavern-import 的 model source 落地。
      const events = agent.session.events
      expect(events).toContainEqual(expect.objectContaining({
        type: 'assistant/message',
        data: expect.objectContaining({
          message: expect.objectContaining({
            content: [expect.objectContaining({ text: '早上好。' })],
            source: expect.objectContaining({ model: 'agent-tavern-import' }),
          }),
        }),
      }))
      // 损坏预设不产出任何用户块帧（preamble 为空）。
      expect(events.filter((event) => event.type === 'user/message')).not.toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            source: expect.objectContaining({ presetUserBlock: true }),
          }),
        }),
      )
      // 降级留痕：一次 warn，带预设 id 与原错误。
      expect(warn).toHaveBeenCalledTimes(1)
      const logged = String(warn.mock.calls[0]?.[0])
      expect(logged).toContain("active preset 'Corrupt'")
      expect(logged).toContain('could not be read')
    } finally {
      await store.updateState(() => ({ activePreset: previousState.activePreset }))
      rmSync(corruptPath, { force: true })
    }
  })

  it('does not write turn boundaries when the host loop base cannot be advanced', async () => {
    const now = new Date().toISOString()
    const guardedChat = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused',
      chat_metadata: { createdAt: now, timedWorldInfo: {} },
    }, [
      { name: CHARACTER, is_user: false, is_system: false, send_date: now, mes: '开场白。' },
    ])
    const agent = makeAgent('session-agent-no-base')
    delete (agent as { phase?: unknown }).phase
    const result = await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: guardedChat, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    // 无法推进基线时不能写 turn 边界：写了就会在 live loop 首轮撞号，v4 准入把
    // 整个会话判成损坏。宁可少一次导入，也不写坏会话。
    expect(result.kind).toBe('success')
    expect(agent.session.events.map((event) => event.type)).toEqual(['agent-preset/selected'])
    expect((await store.getState()).sessionBindings[agent.id]).toMatchObject({ architecture: 'agent-tavern', chatId: guardedChat })
  })

  it('re-activation of the same AgentTavern binding after the greeting import is an idempotent no-op', async () => {
    const agent = makeAgent('session-agent-greeting-locked')
    const now = new Date().toISOString()
    const lockedChat = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused',
      chat_metadata: { createdAt: now, timedWorldInfo: {} },
    }, [{ name: CHARACTER, is_user: false, is_system: false, send_date: now, mes: '嗨。' }])
    const rawInput = base64Url({ character: CHARACTER, chatId: lockedChat, architecture: 'agent-tavern', contextMode: 'dsh-native' })
    await handler({ agent, rawInput })
    expect(agent.session.events.filter((event) => event.type === 'assistant/message')).toHaveLength(1)
    recomposeCalls.length = 0
    const result = await handler({ agent, rawInput })
    expect(result.kind).toBe('success')
    expect(agent.session.events.filter((event) => event.type === 'assistant/message')).toHaveLength(1)
    expect(agent.session.events.filter((event) => event.type === 'agent-preset/selected')).toHaveLength(1)
    // 该假会话没有 v4 header（v0 形状）：导入写 turn 边界但不写受保护头
    // （v4 专属形状，写入老工件会毒化），重复激活不重复导入。
    expect(agent.session.events.map((event) => event.type)).toEqual([
      'agent-preset/selected',
      'turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    expect(recomposeCalls).toEqual([])
  })

  it('keeps a started AgentTavern session locked against rebinding to another chat', async () => {
    const agent = makeAgent('session-agent-greeting-retarget')
    const now = new Date().toISOString()
    const firstChat = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused',
      chat_metadata: { createdAt: now, timedWorldInfo: {} },
    }, [{ name: CHARACTER, is_user: false, is_system: false, send_date: now, mes: '嗨。' }])
    const otherChat = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused',
      chat_metadata: { createdAt: now, timedWorldInfo: {} },
    }, [])
    await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: firstChat, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    const eventsBefore = agent.session.events.length
    await expect(handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: otherChat, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })).rejects.toThrow('already started')
    expect(agent.session.events).toHaveLength(eventsBefore)
    expect((await store.getState()).sessionBindings[agent.id]).toMatchObject({ character: CHARACTER, chatId: firstChat })
  })

  it('completes a pending AgentTavern initialization whose history the projector replayed first', async () => {
    const agent = makeAgent('session-agent-pending-replay')
    const now = new Date().toISOString()
    const replayedChat = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused',
      chat_metadata: { createdAt: now, timedWorldInfo: {} },
    }, [{ name: CHARACTER, is_user: false, is_system: false, send_date: now, mes: '重放的开场白。' }])
    await apiHandler(makeRequest({
      sessionId: agent.id,
      character: CHARACTER,
      chatId: replayedChat,
      architecture: 'agent-tavern',
      contextMode: 'dsh-native',
    }, '/api/dsh-soulmojito/binding'), makeResponse())
    expect((await store.getState()).sessionBindings[agent.id]).toMatchObject({ initializationPending: true })
    // 投影器重放先于激活命令到达：会话里已有 turn，但没有预设 marker。
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('assistant/message', {
      turn: 1, step: 1,
      message: { id: 'replayed', role: 'assistant', content: [{ type: 'text', text: '重放的开场白。' }] },
    })
    agent.session.append('step/end', { turn: 1, step: 1 })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const result = await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: replayedChat, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    expect(result.kind).toBe('success')
    expect(agent.session.events.filter((event) => event.type === 'assistant/message')).toHaveLength(1)
    expect(agent.session.events.filter((event) => event.type === 'agent-preset/selected')).toHaveLength(1)
    const binding = (await store.getState()).sessionBindings[agent.id]
    expect(binding).toMatchObject({ architecture: 'agent-tavern', character: CHARACTER, chatId: replayedChat })
    expect(binding.initializationPending).toBeUndefined()
  })

  it('accepts the AgentTavern one-time asset preload setting', async () => {
    const res = makeResponse()
    await apiHandler(makeRequest({ agentTavernPreloadAssets: true }, '/api/dsh-soulmojito/state'), res)
    expect(res.statusCode).toBe(200)
    expect((await store.getState()).agentTavernPreloadAssets).toBe(true)
  })

  it('does not retroactively preload an existing AgentTavern binding', async () => {
    const agent = makeAgent('session-agent-tavern')
    await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: emptyChatId, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    expect(agent.injections).toHaveLength(0)
  })

  it('injects character data and constant lore once when an AgentTavern session is initialized', async () => {
    const agent = makeAgent('session-agent-preload')
    const rawInput = base64Url({ character: CHARACTER, chatId: emptyChatId, architecture: 'agent-tavern', contextMode: 'dsh-native' })
    const bindingBody = {
      sessionId: agent.id,
      character: CHARACTER,
      chatId: emptyChatId,
      architecture: 'agent-tavern',
      contextMode: 'dsh-native',
    }
    const bindingResponse = makeResponse()
    await apiHandler(makeRequest(bindingBody, '/api/dsh-soulmojito/binding'), bindingResponse)
    expect(bindingResponse.statusCode).toBe(200)
    expect((await store.getState()).sessionBindings[agent.id]).toMatchObject({ initializationPending: true })

    await handler({ agent, rawInput })
    await apiHandler(makeRequest(bindingBody, '/api/dsh-soulmojito/binding'), makeResponse())
    await handler({ agent, rawInput })

    expect(agent.injections).toHaveLength(1)
    const message = agent.injections[0] as { role: string; content: Array<{ type: string; text: string }>; source: Record<string, unknown> }
    expect(message.role).toBe('user')
    expect(message.source).toEqual({ kind: 'plugin', plugin: 'dsh-soulmojito', form: 'notice', summary: expect.stringContaining('AgentTavern preload') })
    expect(message.content[0]?.text).toContain('A test character')
    expect(message.content[0]?.text).toContain('unfiltered lore')
    expect(message.content[0]?.text).toContain('unfiltered active lore')
    // 链接世界已导入：内嵌书不再叠加，避免同一份条目重复激活
    expect(message.content[0]?.text).not.toContain('embedded default lore')
    expect(message.content[0]?.text).not.toContain('active keyword lore')
    expect(message.content[0]?.text).not.toContain('embedded keyword lore')
    expect(message.content[0]?.text).not.toContain('disabled default lore')
    expect((await store.getState()).sessionBindings[agent.id]).not.toHaveProperty('initializationPending')

    await store.patchState({ agentTavernPreloadAssets: false })
  })

  it('writes behavior flag changes through the agent context cache immediately', async () => {
    const agent = makeAgent('session-agent-context-refresh')
    const bindingBody = {
      sessionId: agent.id,
      character: CHARACTER,
      chatId,
      architecture: 'agent-tavern',
      contextMode: 'dsh-native',
    }
    await apiHandler(makeRequest(bindingBody, '/api/dsh-soulmojito/binding'), makeResponse())
    const part = registeredAgentPromptParts().find((entry) => entry.name === 'dsh-soulmojito:agent-context')!
    expect(part.text(agent.id)).toBe('')

    const enabled = makeResponse()
    await apiHandler(makeRequest({ agentContextInjection: true }, '/api/dsh-soulmojito/state'), enabled)
    expect(enabled.statusCode).toBe(200)
    // 写穿后立即可见：没有等待 30s TTL 的空窗。
    expect(part.text(agent.id)).toContain('World information activated')
    expect(part.text(agent.id)).toContain('unfiltered active lore')

    const preload = makeResponse()
    await apiHandler(makeRequest({ agentTavernPreloadAssets: true }, '/api/dsh-soulmojito/state'), preload)
    expect(preload.statusCode).toBe(200)
    // 预载拥有常驻条目后，同一注入块不再重复它们。
    expect(part.text(agent.id)).not.toContain('unfiltered active lore')

    await apiHandler(
      makeRequest({ agentContextInjection: false, agentTavernPreloadAssets: false }, '/api/dsh-soulmojito/state'),
      makeResponse(),
    )
  })

  it('warms the AgentTavern preset projection at activation so the first turn carries it', async () => {
    // 预设投影与 facts/guides 同款异步装载；激活命令必须预热缓存，否则首轮装配
    // 拿到空串——用户看到的现象就是「预设不生效」（见 agent-tavern/preset.ts）。
    await store.putPreset('Command Preset', {
      temperature: 0.5,
      prompts: [{ name: 'Main Prompt', identifier: 'main', role: 'system', content: 'COMMAND PRESET RULE for {{char}}.', system_prompt: true }],
      prompt_order: [{ character_id: 100000, order: [{ identifier: 'main', enabled: true }] }],
    })
    await store.patchState({ activePreset: 'Command Preset' })

    const sections = new Map<string, { text: unknown }>()
    applyAgentTavern({
      systemPrompt: { section: (def: { name: string; text: unknown }) => { sections.set(def.name, def) }, context: () => {} },
      tools: { register: () => {} },
      on: () => undefined,
      effect: (fn: () => unknown) => { fn(); return () => {} },
    } as unknown as AgentContextLike)
    const presetTextOf = (agentId: string): string =>
      registeredAgentPromptParts().find((part) => part.name === 'dsh-soulmojito:agent-preset')!.text(agentId)

    const agent = makeAgent('session-agent-preset')
    const result = await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: emptyChatId, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    expect(result.kind).toBe('success')
    // 不经过任何装配读取：命令返回时缓存已被激活预热写入（宏同样已展开）。
    expect(presetTextOf(agent.id)).toContain(`COMMAND PRESET RULE for ${CHARACTER}.`)

    await store.patchState({ activePreset: undefined })
  })

  it('exposes the read-only AgentTavern projection and state audit', async () => {
    const res = makeResponse()
    await apiHandler(makeGetRequest('/api/dsh-soulmojito/agent-tavern/audit?sessionId=session-agent-tavern'), res)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.chunks.join(''))).toMatchObject({
      ok: true,
      architecture: 'agent-tavern',
      contextMode: 'dsh-native',
      projection: { sessionId: 'session-agent-tavern', lastCursor: -1, status: 'ok' },
      memories: [],
      variables: [],
    })
  })

  it('publishes a dedicated path-backed DSH workspace for every Tavern architecture', async () => {
    const res = makeResponse()
    await apiHandler(makeGetRequest('/api/dsh-soulmojito/bootstrap'), res)
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.chunks.join(''))
    expect(body.internalWorkspace).toEqual({
      path: join(home, 'soulmojito', 'workspace'),
      title: 'Tavern (internal)',
    })
    expect(body.workbenchWorkspace).toEqual({
      path: join(home, 'soulmojito', 'workbench'),
      title: 'Tavern Workbench (internal)',
    })
    // 条目数投影：面板列表不点开书也显示真实条目数；含禁用条目，与浏览视图口径一致。
    expect(body.worldEntryCounts).toEqual({ 'Active Lore': 3, 'Linked Lore': 1 })
  })

  it('keeps bootstrap serving world entry counts when a world file is corrupt', async () => {
    const corruptPath = join(home, 'soulmojito', 'worlds', 'Broken Lore.json')
    writeFileSync(corruptPath, 'not json')
    try {
      const res = makeResponse()
      await apiHandler(makeGetRequest('/api/dsh-soulmojito/bootstrap'), res)
      expect(res.statusCode).toBe(200)
      const body = JSON.parse(res.chunks.join(''))
      // 坏书按文件存在进名字列表，但只缺数不断路——bootstrap 不因单本损坏 500，
      // 客户端对该书回退 0 显示，点开仍走既有 fetch 错误路径。
      expect(body.worlds).toContain('Broken Lore')
      expect(body.worldEntryCounts).toEqual({ 'Active Lore': 3, 'Linked Lore': 1 })
    } finally {
      rmSync(corruptPath, { force: true })
    }
  })

  it('does not re-parse unchanged world books on the next bootstrap', async () => {
    const cacheWorld = 'Cache Probe Lore'
    const makeBook = (count: number) => ({
      entries: Object.fromEntries(Array.from({ length: count }, (_, uid) => [String(uid), {
        uid,
        key: [],
        keysecondary: [],
        comment: `probe ${uid}`,
        content: `cached lore ${uid}`,
        constant: true,
        selective: false,
        order: 100,
        position: 0,
        disable: false,
      }])),
    })
    await store.importWorldFile(cacheWorld, makeBook(1))
    resetWorldEntryCountCache()
    const reads = vi.spyOn(TavernStore.prototype, 'getWorld')
    const bootstrap = async () => {
      const res = makeResponse()
      await apiHandler(makeGetRequest('/api/dsh-soulmojito/bootstrap'), res)
      expect(res.statusCode).toBe(200)
      return JSON.parse(res.chunks.join('')) as { worldEntryCounts: Record<string, number> }
    }
    try {
      const first = await bootstrap()
      expect(first.worldEntryCounts[cacheWorld]).toBe(1)

      // A second bootstrap with no file change must answer from the cache.
      reads.mockClear()
      const second = await bootstrap()
      expect(second.worldEntryCounts).toEqual(first.worldEntryCounts)
      expect(reads).not.toHaveBeenCalled()

      // Only the edited book is re-parsed; unchanged books stay cached.
      await store.importWorldFile(cacheWorld, makeBook(2))
      reads.mockClear()
      const third = await bootstrap()
      expect(third.worldEntryCounts[cacheWorld]).toBe(2)
      expect(reads.mock.calls.map(([name]) => name)).toEqual([cacheWorld])
    } finally {
      reads.mockRestore()
      await store.deleteWorld(cacheWorld)
      resetWorldEntryCountCache()
    }
  })

  it('fails closed when AgentTavern managed context is unavailable', async () => {
    const agent = makeAgent('session-agent-managed')
    await expect(handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId, architecture: 'agent-tavern', contextMode: 'agent-managed' }),
    })).rejects.toMatchObject({ code: 'TAVERN_ARCHITECTURE_CONFLICT' })
    expect(recomposeCalls.some((call) => call.agent === agent.ctx)).toBe(false)
    expect((await store.getState()).sessionBindings['session-agent-managed']).toBeUndefined()
    expect(agent.session.events).toHaveLength(0)
    const res = makeResponse()
    await apiHandler(makeRequest({ defaultContextMode: 'agent-managed' }, '/api/dsh-soulmojito/state'), res)
    expect(res.statusCode).toBe(409)
    expect(res.chunks.join('')).toContain('TAVERN_ARCHITECTURE_CONFLICT')
    expect((await store.getState()).defaultContextMode).toBe('dsh-native')
  })

  it('closes the mirrored trace as an error when generation fails', async () => {
    failGeneration = true
    const agent = makeAgent('session-failure')
    agents.set(agent.id, agent)
    const failureChatId = await store.createChat(CHARACTER, {
      user_name: 'unused', character_name: 'unused', chat_metadata: { timedWorldInfo: {} },
    }, [])
    const snapshot = await store.getChatSnapshot(CHARACTER, failureChatId)
    const req = makeRequest({
      character: CHARACTER,
      chatId: failureChatId,
      message: 'This will fail',
      revision: snapshot!.revision,
      sessionId: agent.id,
    })
    const res = makeResponse()
    await apiHandler(req, res)
    expect(agent.session.events.map((event) => event.type)).toEqual([
      'turn/start', 'user/message', 'step/start', 'step/end', 'turn/end',
    ])
    expect((agent.session.events.at(-1)?.data as { reason?: unknown }).reason).toEqual({
      kind: 'error', error: { message: 'Tavern generation failed', code: 'TAVERN_GENERATION' },
    })
    expect(res.chunks.some((chunk) => chunk.includes('test generation failure'))).toBe(true)
    failGeneration = false
  })

  it('imports an embedded character book as a linked world file', async () => {
    const card = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Lore Carrier', description: 'carries lore', personality: '', scenario: '', first_mes: 'hi',
        mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
        alternate_greetings: [], tags: [], creator: '', character_version: '',
        character_book: {
          name: 'Carrier Lore',
          entries: [
            { id: 0, keys: [], content: 'carrier constant lore', enabled: true, insertion_order: 100, constant: true },
          ],
        },
        extensions: {},
      },
    }
    const res = makeResponse()
    await apiHandler(makeRequest({ card }, '/api/dsh-soulmojito/import/character'), res)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.chunks.join(''))).toMatchObject({ ok: true, name: 'Lore Carrier', world: 'Carrier Lore' })
    expect(await store.listWorlds()).toContain('Carrier Lore')
    expect((await store.getCharacter('Lore Carrier'))?.card.data.extensions['world']).toBe('Carrier Lore')
    const book = await store.getWorld('Carrier Lore')
    expect(book?.entries).toHaveLength(1)
    expect(book?.entries[0]?.content).toBe('carrier constant lore')
  })

  // 面板「新建世界书」（参考「新建角色卡」手动路径）落库语义：与编辑共用
  // PUT world/:name 路由，oldName === 新名时 importWorldFile 落盘即建书。
  // 空白书（worldBookToFile({name, entries: []}) → {entries: {}}）必须合法。
  it('creates a world book via the panel PUT route with a fresh name', async () => {
    const res = makeResponse()
    await apiHandler(makeRequest({ name: 'Blank Book', data: { entries: {} } }, `/api/dsh-soulmojito/world/${encodeURIComponent('Blank Book')}`, 'PUT'), res)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.chunks.join(''))).toMatchObject({ ok: true, name: 'Blank Book', book: { name: 'Blank Book', entries: [] } })
    expect(await store.listWorlds()).toContain('Blank Book')
    expect((await store.getWorld('Blank Book'))?.entries).toEqual([])
  })

  it('creates a world book with entries through the same PUT route', async () => {
    const res = makeResponse()
    await apiHandler(makeRequest({
      name: 'Manual Book',
      data: {
        entries: {
          '0': {
            uid: 0, key: ['龙', 'dragon'], keysecondary: [], comment: 'dragon lore', content: 'Dragons rule the skies.',
            constant: true, selective: true, order: 100, position: 0, disable: false, depth: 4, probability: 100,
          },
        },
      },
    }, `/api/dsh-soulmojito/world/${encodeURIComponent('Manual Book')}`, 'PUT'), res)
    expect(res.statusCode).toBe(200)
    const book = await store.getWorld('Manual Book')
    expect(book?.entries).toHaveLength(1)
    expect(book?.entries[0]).toMatchObject({ uid: 0, key: ['龙', 'dragon'], comment: 'dragon lore', content: 'Dragons rule the skies.', constant: true })
  })

  // 面板「新建预设」落库语义：PUT preset/:name（oldName === 新名）putPreset 落盘
  // 即建预设；空白 chat-completion 模板（prompts/prompt_order 均为空数组）必须
  // 过 parsePresetOrThrow 校验并按 chat-completion 识别。
  it('creates a blank chat-completion preset via the panel PUT route with a fresh name', async () => {
    const res = makeResponse()
    await apiHandler(makeRequest({ name: 'Fresh Preset', data: { prompts: [], prompt_order: [] } }, `/api/dsh-soulmojito/preset/${encodeURIComponent('Fresh Preset')}`, 'PUT'), res)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.chunks.join(''))).toMatchObject({ ok: true, name: 'Fresh Preset', kind: 'chat-completion' })
    expect(await store.listPresets()).toContain('Fresh Preset')
    expect(await store.getPreset('Fresh Preset')).toEqual({ prompts: [], prompt_order: [] })
  })

  it('imports card-embedded regex scripts into the global script list', async () => {
    const card = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Regex Carrier', description: 'carries regex', personality: '', scenario: '', first_mes: 'hi',
        mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
        alternate_greetings: [], tags: [], creator: '', character_version: '',
        extensions: {
          regex_scripts: [
            { scriptName: 'card strip', findRegex: '<div>|</div>', replaceString: '', placement: [2], markdownOnly: true },
          ],
        },
      },
    }
    const res = makeResponse()
    await apiHandler(makeRequest({ card }, '/api/dsh-soulmojito/import/character'), res)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.chunks.join(''))).toMatchObject({ ok: true, name: 'Regex Carrier', importedRegex: 1 })
    const state = await store.getState()
    expect(state.regexScripts.some((script) => script.scriptName === 'card strip')).toBe(true)
  })

  it('backfills regex scripts from cards imported before import-time materialization', async () => {
    const cardName = 'Legacy Regex Carrier'
    try {
      await store.importCharacter({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: cardName, description: 'imported before regex backfill', personality: '', scenario: '', first_mes: 'hi',
          mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
          alternate_greetings: [], tags: [], creator: '', character_version: '',
          extensions: {
            regex_scripts: [
              { scriptName: 'legacy auto', findRegex: '<old>', replaceString: '', placement: [2] },
              { scriptName: 'legacy kept', findRegex: 'card drifts', replaceString: '' },
            ],
          },
        },
      })
      // 抹掉导入期的自动物化结果，还原成旧卡在 state.json 里的形状。
      await store.updateState((state) => ({
        regexScripts: [
          ...state.regexScripts.filter((script) => script.scriptName !== 'legacy auto' && script.scriptName !== 'legacy kept'),
          ...parseRegexScripts([{ scriptName: 'legacy kept', findRegex: 'global wins', replaceString: '' }]),
        ],
      }))

      const res = makeResponse()
      await apiHandler(makeRequest({}, '/api/dsh-soulmojito/regex/sync-cards'), res)
      expect(res.statusCode).toBe(200)
      const body = JSON.parse(res.chunks.join(''))
      // 共享 store 里还有其他卡，精确计数由 store.spec.ts 锁定；此处验证路由回执与回填效果。
      expect(body).toMatchObject({ ok: true, invalid: 0 })
      expect(body.imported).toBeGreaterThanOrEqual(1)
      expect(body.skipped).toBeGreaterThanOrEqual(1)
      expect(body.scanned).toBeGreaterThanOrEqual(2)
      expect(body.scripts.some((script: { scriptName: string }) => script.scriptName === 'legacy auto')).toBe(true)
      expect(body.scripts.find((script: { scriptName: string }) => script.scriptName === 'legacy kept')?.findRegex).toBe('global wins')
      const backfilled = body.scripts.find((script: { scriptName: string }) => script.scriptName === 'legacy auto')
      expect(body.regexScriptOwners[backfilled.id]).toBe(cardName)
    } finally {
      await store.deleteCharacter(cardName)
      await store.updateState((state) => ({
        regexScripts: state.regexScripts.filter((script) => script.scriptName !== 'legacy auto' && script.scriptName !== 'legacy kept'),
      }))
    }
  })

  it('imports preset-embedded regex scripts into the global script list', async () => {
    const presetName = 'Regex Preset Carrier'
    const scriptName = 'preset strip'
    try {
      const data = {
        prompts: [],
        prompt_order: [],
        extensions: {
          regex_scripts: [
            { scriptName, findRegex: '<aside>|</aside>', replaceString: '', placement: [2], markdownOnly: true },
          ],
        },
      }
      const res = makeResponse()
      await apiHandler(makeRequest({ name: presetName, data }, '/api/dsh-soulmojito/import/preset'), res)
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.chunks.join(''))).toMatchObject({ ok: true, name: presetName, importedRegex: 1 })
      const importedState = await store.getState()
      const importedScript = importedState.regexScripts.find((script) => script.scriptName === scriptName)
      expect(importedScript).toBeDefined()
      expect(importedState.regexScriptPresetOwners?.[importedScript!.id]).toBe(presetName)
      // 原始预设保留 extensions，导出或再次导入时脚本仍然在。
      expect(await store.getPreset(presetName)).toEqual(data)
    } finally {
      await store.deletePreset(presetName)
      await store.updateState((state) => ({
        regexScripts: state.regexScripts.filter((script) => script.scriptName !== scriptName),
      }))
    }
  })

  it('keeps preset regex ownership when the preset is renamed', async () => {
    const presetName = 'Regex Rename Old'
    const nextName = 'Regex Rename New'
    const scriptName = 'preset rename script'
    try {
      await store.importPreset(presetName, {
        prompts: [],
        extensions: { regex_scripts: [{ scriptName, findRegex: 'rename', replaceString: '' }] },
      })
      const before = await store.getState()
      const script = before.regexScripts.find((item) => item.scriptName === scriptName)
      expect(script).toBeDefined()
      const res = makeResponse()
      await apiHandler(makeRequest({
        name: nextName,
        data: {
          prompts: [{ name: 'Main', identifier: 'main', role: 'system', content: 'renamed' }],
          prompt_order: [{ character_id: 100000, order: [{ identifier: 'main', enabled: true }] }],
        },
      }, `/api/dsh-soulmojito/preset/${encodeURIComponent(presetName)}`, 'PUT'), res)
      expect(res.statusCode).toBe(200)
      expect((await store.getState()).regexScriptPresetOwners?.[script!.id]).toBe(nextName)
    } finally {
      await store.deletePreset(presetName)
      await store.deletePreset(nextName)
      await store.updateState((state) => ({
        regexScripts: state.regexScripts.filter((script) => script.scriptName !== scriptName),
      }))
    }
  })

  it('deletes a preset together with its materialized regex scripts', async () => {
    const presetName = 'Regex Delete Carrier'
    const scriptName = 'preset delete strip'
    try {
      await store.importPreset(presetName, {
        prompts: [],
        extensions: { regex_scripts: [{ scriptName, findRegex: 'delete me', replaceString: '' }] },
      })
      const before = await store.getState()
      const script = before.regexScripts.find((item) => item.scriptName === scriptName)
      expect(script).toBeDefined()
      expect(before.regexScriptPresetOwners?.[script!.id]).toBe(presetName)

      const res = makeResponse()
      await apiHandler(makeRequest({}, `/api/dsh-soulmojito/preset?name=${encodeURIComponent(presetName)}`, 'DELETE'), res)
      expect(res.statusCode).toBe(200)
      const after = await store.getState()
      expect(after.regexScripts.some((item) => item.scriptName === scriptName)).toBe(false)
      expect(Object.values(after.regexScriptPresetOwners ?? {})).not.toContain(presetName)
    } finally {
      await store.deletePreset(presetName)
    }
  })

  it('backfills regex scripts from presets imported before import-time materialization', async () => {
    const presetName = 'Legacy Regex Preset'
    const scriptName = 'legacy preset auto'
    try {
      await store.putPreset(presetName, {
        prompts: [],
        prompt_order: [],
        extensions: {
          regex_scripts: [{ scriptName, findRegex: '<legacy-preset>', replaceString: '', placement: [2] }],
        },
      })
      const res = makeResponse()
      await apiHandler(makeRequest({}, '/api/dsh-soulmojito/regex/sync-presets'), res)
      expect(res.statusCode).toBe(200)
      const body = JSON.parse(res.chunks.join(''))
      // 共享 store 里还有其他预设，精确计数由 store.spec.ts 锁定；此处验证路由回执与回填效果。
      expect(body).toMatchObject({ ok: true, invalid: 0 })
      expect(body.imported).toBeGreaterThanOrEqual(1)
      expect(body.scanned).toBeGreaterThanOrEqual(1)
      const backfilled = body.scripts.find((script: { scriptName: string }) => script.scriptName === scriptName)
      expect(backfilled).toBeDefined()
      expect(body.regexScriptPresetOwners[backfilled.id]).toBe(presetName)
    } finally {
      await store.deletePreset(presetName)
      await store.updateState((state) => ({
        regexScripts: state.regexScripts.filter((script) => script.scriptName !== scriptName),
      }))
    }
  })

  it('does not copy a linked world into the manual activeWorlds list when a character becomes active', async () => {
    const before = await store.getState()
    try {
      await store.patchState({ activeWorlds: [] })
      const res = makeResponse()
      await apiHandler(makeRequest({ activeCharacter: 'Lore Carrier' }, '/api/dsh-soulmojito/state'), res)
      expect(res.statusCode).toBe(200)
      const state = await store.getState()
      expect(state.activeCharacter).toBe('Lore Carrier')
      // 绑定世界书是会话级自动行为，不写用户的手动列表。
      expect(state.activeWorlds).not.toContain('Carrier Lore')
      // 切到另一张卡同样不写入对方的链接世界。
      await apiHandler(makeRequest({ activeCharacter: CHARACTER }, '/api/dsh-soulmojito/state'), makeResponse())
      expect((await store.getState()).activeWorlds).not.toContain('Linked Lore')
    } finally {
      await store.patchState({
        activeCharacter: before.activeCharacter,
        activeWorlds: before.activeWorlds,
      })
    }
  })

  it('clears the previous card linked world left in activeWorlds by older versions when switching', async () => {
    const before = await store.getState()
    try {
      await store.patchState({ activeCharacter: 'Lore Carrier', activeWorlds: ['Carrier Lore'] })
      const res = makeResponse()
      await apiHandler(makeRequest({ activeCharacter: CHARACTER }, '/api/dsh-soulmojito/state'), res)
      expect(res.statusCode).toBe(200)
      const state = await store.getState()
      expect(state.activeCharacter).toBe(CHARACTER)
      // 上一张卡的链接书是旧版本自动写入的残留：切卡时清掉，面板才不会继续显示启用。
      expect(state.activeWorlds).not.toContain('Carrier Lore')
      // 新卡的链接书仍由生成面自动并入，不写手动列表。
      expect(state.activeWorlds).not.toContain('Linked Lore')
    } finally {
      await store.patchState({
        activeCharacter: before.activeCharacter,
        activeWorlds: before.activeWorlds,
      })
    }
  })

  it('honors disabledAutoWorlds from the world panel', async () => {
    const before = await store.getState()
    try {
      const res = makeResponse()
      await apiHandler(makeRequest({ disabledAutoWorlds: ['Linked Lore'] }, '/api/dsh-soulmojito/state'), res)
      expect(res.statusCode).toBe(200)
      expect((await store.getState()).disabledAutoWorlds).toEqual(['Linked Lore'])
    } finally {
      await store.patchState({ disabledAutoWorlds: before.disabledAutoWorlds ?? [] })
    }
  })

  it('does not copy a linked world into activeWorlds when a session binds the character', async () => {
    const before = await store.getState()
    try {
      await store.patchState({ activeWorlds: [] })
      const chatId = await store.createChat('Lore Carrier', {
        user_name: 'unused', character_name: 'unused', chat_metadata: { timedWorldInfo: {} },
      }, [])
      const res = makeResponse()
      await apiHandler(makeRequest({
        sessionId: 'session-carrier', character: 'Lore Carrier', chatId,
      }, '/api/dsh-soulmojito/binding'), res)
      expect(res.statusCode).toBe(200)
      expect((await store.getState()).activeWorlds).not.toContain('Carrier Lore')
    } finally {
      await store.patchState({
        activeCharacter: before.activeCharacter,
        activeWorlds: before.activeWorlds,
      })
    }
  })

  it('世界书跟随角色卡激活关闭时切换角色不并入绑定世界书', async () => {
    const before = await store.getState()
    try {
      // 路由白名单可写开关；响应里的 state 反映归一化后的持久值
      const patchRes = makeResponse()
      await apiHandler(makeRequest({ worldFollowsCharacter: false }, '/api/dsh-soulmojito/state'), patchRes)
      expect(patchRes.statusCode).toBe(200)
      expect(JSON.parse(patchRes.chunks.join('')).state.worldFollowsCharacter).toBe(false)
      await store.patchState({ activeWorlds: [] })
      const res = makeResponse()
      await apiHandler(makeRequest({ activeCharacter: 'Lore Carrier' }, '/api/dsh-soulmojito/state'), res)
      expect(res.statusCode).toBe(200)
      const state = await store.getState()
      expect(state.activeCharacter).toBe('Lore Carrier')
      expect(state.activeWorlds).not.toContain('Carrier Lore')
      // 开关只关自动并入：同请求/单独请求显式给的世界书列表仍然生效
      await apiHandler(makeRequest({ activeWorlds: ['Carrier Lore'] }, '/api/dsh-soulmojito/state'), makeResponse())
      expect((await store.getState()).activeWorlds).toContain('Carrier Lore')
    } finally {
      await store.patchState({
        worldFollowsCharacter: before.worldFollowsCharacter ?? true,
        activeCharacter: before.activeCharacter,
        activeWorlds: before.activeWorlds,
      })
    }
  })

  it('世界书跟随角色卡激活关闭时会话绑定不并入绑定世界书', async () => {
    const before = await store.getState()
    try {
      await store.patchState({ worldFollowsCharacter: false, activeWorlds: [] })
      const chatId = await store.createChat('Lore Carrier', {
        user_name: 'unused', character_name: 'unused', chat_metadata: { timedWorldInfo: {} },
      }, [])
      const res = makeResponse()
      await apiHandler(makeRequest({
        sessionId: 'session-no-follow', character: 'Lore Carrier', chatId,
      }, '/api/dsh-soulmojito/binding'), res)
      expect(res.statusCode).toBe(200)
      const state = await store.getState()
      expect(state.activeCharacter).toBe('Lore Carrier')
      expect(state.activeWorlds).not.toContain('Carrier Lore')
    } finally {
      await store.patchState({
        worldFollowsCharacter: before.worldFollowsCharacter ?? true,
        activeCharacter: before.activeCharacter,
        activeWorlds: before.activeWorlds,
      })
    }
  })

  it('世界书跟随角色卡激活关闭时首个导入的角色不自动激活绑定世界书', async () => {
    const before = await store.getState()
    try {
      await store.patchState({ worldFollowsCharacter: false, activeCharacter: undefined, activeWorlds: [] })
      const card = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: 'No Follow Carrier', description: 'carries lore', personality: '', scenario: '', first_mes: 'hi',
          mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
          alternate_greetings: [], tags: [], creator: '', character_version: '',
          character_book: {
            name: 'No Follow Lore',
            entries: [
              { id: 0, keys: [], content: 'no follow lore', enabled: true, insertion_order: 100, constant: true },
            ],
          },
          extensions: {},
        },
      }
      const res = makeResponse()
      await apiHandler(makeRequest({ card }, '/api/dsh-soulmojito/import/character'), res)
      expect(res.statusCode).toBe(200)
      const state = await store.getState()
      expect(state.activeCharacter).toBe('No Follow Carrier')
      expect(state.activeWorlds).not.toContain('No Follow Lore')
    } finally {
      await store.patchState({
        worldFollowsCharacter: before.worldFollowsCharacter ?? true,
        activeCharacter: before.activeCharacter,
        activeWorlds: before.activeWorlds,
      })
    }
  })

  it('首个导入的角色不把绑定世界书写进手动 activeWorlds（会话级自动）', async () => {
    const before = await store.getState()
    try {
      await store.patchState({ activeCharacter: undefined, activeWorlds: [] })
      const card = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: 'Session Scoped Carrier', description: '', personality: '', scenario: '', first_mes: 'hi',
          mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
          alternate_greetings: [], tags: [], creator: '', character_version: '',
          character_book: {
            name: 'Session Scoped Lore',
            entries: [
              { id: 0, keys: [], content: 'session scoped lore', enabled: true, insertion_order: 100, constant: true },
            ],
          },
          extensions: {},
        },
      }
      const res = makeResponse()
      await apiHandler(makeRequest({ card }, '/api/dsh-soulmojito/import/character'), res)
      expect(res.statusCode).toBe(200)
      const state = await store.getState()
      expect(state.activeCharacter).toBe('Session Scoped Carrier')
      expect(state.activeWorlds).not.toContain('Session Scoped Lore')
    } finally {
      await store.patchState({
        activeCharacter: before.activeCharacter,
        activeWorlds: before.activeWorlds,
      })
    }
  })

  it('workbench-open binds a blank session to the CardWorkbench preset once', async () => {
    const agent = makeAgent('session-workbench')
    const result = await handler({ agent, rawInput: base64Url({ action: 'workbench-open' }) })
    expect(result.kind).toBe('success')
    expect((await store.getState()).sessionBindings['session-workbench']).toEqual({
      architecture: 'card-workbench',
      character: '',
      chatId: '',
      sourceCharacter: '',
      sourceChatId: '',
      targetCharacter: '',
      targetWorld: '',
      createdCard: '',
    })
    // 面板「新建角色卡 → 写卡 Agent」桥：marker + recompose 各一次，并写一对
    // 占位 turn 摘除宿主 blank 复用资格（工作台无 driver，用户开口前没有
    // turn/start 的话，宿主会把本会话当 blank 草稿复用，下一个工作台会话的
    // connect 落回本会话并撞上换绑守卫——新建会话从此失败）。
    expect(agent.session.events).toEqual([
      { type: 'agent-preset/selected', data: { agentPreset: 'card-workbench' } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ])
    expect(agent.phase.lastTurn).toBe(1)
    expect(recomposeCalls).toContainEqual({ agent: agent.ctx, presetId: 'card-workbench' })
    // 幂等：重复 workbench-open 不叠加 marker、不重复 recompose，也不叠加占位。
    const recomposeCount = recomposeCalls.length
    const again = await handler({ agent, rawInput: base64Url({ action: 'workbench-open' }) })
    expect(again.kind).toBe('success')
    expect(agent.session.events.filter((event) => event.type === 'agent-preset/selected')).toHaveLength(1)
    expect(turnStarts(agent)).toHaveLength(1)
    expect(recomposeCalls).toHaveLength(recomposeCount)
  })

  it('workbench-open carries the source chat identity and locks a session to it', async () => {
    // 聊天侧「交给工作台」：来源身份成对携带并写进绑定（每个聊天对应一个
    // 写卡工作会话）；不成对的脏载荷直接拒绝。
    const badPayload = await handler({ agent: makeAgent('session-workbench-bad'), rawInput: base64Url({ action: 'workbench-open', sourceCharacter: 'X' }) })
    expect(badPayload.kind).toBe('error')
    expect((await store.getState()).sessionBindings['session-workbench-bad']).toBeUndefined()

    const agent = makeAgent('session-workbench-source')
    const result = await handler({ agent, rawInput: base64Url({ action: 'workbench-open', sourceCharacter: CHARACTER, sourceChatId: chatId }) })
    expect(result.kind).toBe('success')
    expect((await store.getState()).sessionBindings['session-workbench-source']).toEqual({
      architecture: 'card-workbench',
      character: '',
      chatId: '',
      sourceCharacter: CHARACTER,
      sourceChatId: chatId,
      targetCharacter: '',
      targetWorld: '',
      createdCard: '',
    })
    // 同身份重复仍幂等：不叠加 marker、不重复 recompose，也不抹掉出卡后记下的
    // 卡名（会话标题与侧边栏分组的数据源）与用户显式改的名（title 压过一切
    // 派生标签，改名能力补齐）。
    await store.updateState((state) => ({
      sessionBindings: {
        ...state.sessionBindings,
        'session-workbench-source': { ...state.sessionBindings['session-workbench-source']!, createdCard: '已出卡', title: '我的草稿角' },
      },
    }))
    const recomposeCount = recomposeCalls.length
    const again = await handler({ agent, rawInput: base64Url({ action: 'workbench-open', sourceCharacter: CHARACTER, sourceChatId: chatId }) })
    expect(again.kind).toBe('success')
    expect(agent.session.events.filter((event) => event.type === 'agent-preset/selected')).toHaveLength(1)
    expect(recomposeCalls).toHaveLength(recomposeCount)
    expect((await store.getState()).sessionBindings['session-workbench-source']).toMatchObject({ sourceCharacter: CHARACTER, sourceChatId: chatId, createdCard: '已出卡', title: '我的草稿角' })
    // 已绑定会话拒绝换绑另一个来源（自由工作台身份也不行），绑定保持原身份。
    // 首次打开已写占位 turn，换来源命令先撞「已启动」锁（同款 fail-closed）。
    await expect(handler({ agent, rawInput: base64Url({ action: 'workbench-open' }) })).rejects.toThrow('already started')
    expect((await store.getState()).sessionBindings['session-workbench-source']).toMatchObject({ sourceCharacter: CHARACTER, sourceChatId: chatId })
  })

  it('workbench-open carries a library target and injects the opening brief once', async () => {
    // 库存入口：目标资产写进绑定，开场提示经宿主 inject 面注入（ST preload
    // 同款）——agent 首轮就知道读哪张卡；同目标重发不重复注入。
    const agent = makeAgent('session-workbench-target')
    const payload = { action: 'workbench-open', targetCharacter: 'Library Card' }
    const result = await handler({ agent, rawInput: base64Url(payload) })
    expect(result.kind).toBe('success')
    expect((await store.getState()).sessionBindings['session-workbench-target']).toMatchObject({
      architecture: 'card-workbench',
      sourceCharacter: '',
      sourceChatId: '',
      targetCharacter: 'Library Card',
      targetWorld: '',
    })
    expect(agent.injections).toHaveLength(1)
    expect(agent.injections[0]).toMatchObject({ role: 'user', source: { form: 'notice' } })
    const injectedText = injectedTextOf(agent.injections[0])
    expect(injectedText).toContain('"Library Card"')
    expect(injectedText).toContain('card_get')
    await handler({ agent, rawInput: base64Url(payload) })
    expect(agent.injections).toHaveLength(1)
    expect(agent.session.events.filter((event) => event.type === 'agent-preset/selected')).toHaveLength(1)
  })

  it('refuses retargeting a bound workbench session and keeps the original target', async () => {
    // 存量 blank 会话（无占位 turn）直接撞换绑守卫：目标与来源共同构成身份，
    // 静默换目标会把同一工作台的历史和另一张卡混在一起。
    const agent = makeAgent('session-workbench-retarget')
    delete (agent as { phase?: unknown }).phase
    await handler({ agent, rawInput: base64Url({ action: 'workbench-open', targetWorld: 'First Lore' }) })
    await expect(handler({ agent, rawInput: base64Url({ action: 'workbench-open', targetWorld: 'Second Lore' }) }))
      .rejects.toThrow('already bound to another chat or asset')
    expect((await store.getState()).sessionBindings['session-workbench-retarget']).toMatchObject({ targetWorld: 'First Lore' })
  })

  it('injects the new-card task brief and rejects an unknown opening task', async () => {
    // 新建入口的 opening 只在首次绑定注入；未知 opening 是脏载荷，整条拒绝。
    const bad = await handler({ agent: makeAgent('session-workbench-bad-opening'), rawInput: base64Url({ action: 'workbench-open', opening: 'new-preset' }) })
    expect(bad.kind).toBe('error')
    expect((await store.getState()).sessionBindings['session-workbench-bad-opening']).toBeUndefined()

    const agent = makeAgent('session-workbench-new-card')
    await handler({ agent, rawInput: base64Url({ action: 'workbench-open', opening: 'new-card' }) })
    expect(agent.injections).toHaveLength(1)
    const injectedText = injectedTextOf(agent.injections[0])
    expect(injectedText).toContain('create a new character card')
    expect(injectedText).toContain('card_create')
    await handler({ agent, rawInput: base64Url({ action: 'workbench-open', opening: 'new-card' }) })
    expect(agent.injections).toHaveLength(1)
  })

  it('selects the native workbench preset when the behavior switch is on', async () => {
    // 行为设置 cardWorkbenchNativeAgentMode：workbench-open 的目标 preset 从
    // 写卡-only 切到标准 DSH 工具面；关闭后新会话回到 card-workbench。
    await store.patchState({ cardWorkbenchNativeAgentMode: true })
    try {
      const agent = makeAgent('session-workbench-native')
      const result = await handler({ agent, rawInput: base64Url({ action: 'workbench-open', opening: 'new-card' }) })
      expect(result.kind).toBe('success')
      expect(recomposeCalls.some((call) => call.agent === agent.ctx && call.presetId === 'card-workbench-native')).toBe(true)
      expect(agent.session.events.filter((event) => event.type === 'agent-preset/selected').at(-1)).toEqual({
        type: 'agent-preset/selected',
        data: { agentPreset: 'card-workbench-native' },
      })
      expect((await store.getState()).sessionBindings['session-workbench-native']?.architecture).toBe('card-workbench')
    } finally {
      await store.patchState({ cardWorkbenchNativeAgentMode: false })
    }
    const fallback = makeAgent('session-workbench-standard')
    await handler({ agent: fallback, rawInput: base64Url({ action: 'workbench-open' }) })
    expect(recomposeCalls.some((call) => call.agent === fallback.ctx && call.presetId === 'card-workbench')).toBe(true)
  })

  it('re-sends workbench-open on an occupied session idempotently (client stock repair path)', async () => {
    // 客户端存量修复对旧版本打开的 blank 工作台会话重发同来源 workbench-open，
    // 服务端补占位 turn 对；会话已有真实轮次（用户聊过）时同来源重发同样必须
    // 幂等成功，而不是把「已启动」错误塞进会话记录。
    const agent = makeAgent('session-workbench-repair')
    await handler({ agent, rawInput: base64Url({ action: 'workbench-open', sourceCharacter: CHARACTER, sourceChatId: chatId }) })
    agent.session.append('turn/start', { turn: 2 })
    agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const recomposeCount = recomposeCalls.length
    const again = await handler({ agent, rawInput: base64Url({ action: 'workbench-open', sourceCharacter: CHARACTER, sourceChatId: chatId }) })
    expect(again.kind).toBe('success')
    expect(agent.session.events.filter((event) => event.type === 'agent-preset/selected')).toHaveLength(1)
    expect(turnStarts(agent)).toHaveLength(2)
    expect(recomposeCalls).toHaveLength(recomposeCount)
    expect((await store.getState()).sessionBindings['session-workbench-repair']).toMatchObject({ sourceCharacter: CHARACTER, sourceChatId: chatId })
  })

  it('opens a workbench session without occupying when the host loop base cannot be advanced', async () => {
    // 宿主换代：phase 不可推进时宁可不占位（仅失去防复用保护），不阻断激活。
    const agent = makeAgent('session-workbench-nophase')
    delete (agent as { phase?: unknown }).phase
    const result = await handler({ agent, rawInput: base64Url({ action: 'workbench-open' }) })
    expect(result.kind).toBe('success')
    expect(turnStarts(agent)).toHaveLength(0)
    expect((await store.getState()).sessionBindings['session-workbench-nophase']).toMatchObject({ architecture: 'card-workbench' })
  })

  it('still refuses rebinding a blank stock workbench session to another source', async () => {
    // 旧版本存量形态：绑定已写、会话仍 blank（无占位 turn）。换来源命令必须
    // 继续被换绑守卫 fail-closed 拦下（决策 2026-10-08），绑定身份不被改写。
    const agent = makeAgent('session-workbench-stock')
    delete (agent as { phase?: unknown }).phase
    await handler({ agent, rawInput: base64Url({ action: 'workbench-open', sourceCharacter: CHARACTER, sourceChatId: chatId }) })
    expect(turnStarts(agent)).toHaveLength(0)
    await expect(handler({ agent, rawInput: base64Url({ action: 'workbench-open' }) })).rejects.toThrow('already bound to another chat')
    expect((await store.getState()).sessionBindings['session-workbench-stock']).toMatchObject({ sourceCharacter: CHARACTER, sourceChatId: chatId })
  })

  it('refuses workbench-open on a session that already started real turns', async () => {
    const agent = makeAgent('session-workbench-started')
    agent.session.append('turn/start', { turn: 1 })
    await expect(handler({ agent, rawInput: base64Url({ action: 'workbench-open' }) })).rejects.toThrow('already started')
    expect((await store.getState()).sessionBindings['session-workbench-started']).toBeUndefined()
    expect(recomposeCalls.some((call) => call.agent === agent.ctx)).toBe(false)
  })

  // 放在末尾：recomposeCalls 是累积数组，前面的测试对其做精确断言。
  it('recomposes a blank AgentTavern session on a DSH 0.1.2-shaped host session', async () => {
    const agent = makeHostSessionAgent('session-012-agent-tavern')
    const result = await handler({
      agent,
      rawInput: base64Url({ character: CHARACTER, chatId: emptyChatId, architecture: 'agent-tavern', contextMode: 'dsh-native' }),
    })
    expect(result.kind).toBe('success')
    expect(agent.log.map((event) => event.type)).toEqual(['agent-preset/selected'])
    expect(turnStartsOn(agent.log)).toHaveLength(0)
    expect(agent.injections).toHaveLength(0)
  })

  // 放在末尾：向共享记忆目录写入记录，会改变前面 audit 测试的 memories 断言。
  it('returns memory records, not search hits, from the AgentTavern audit', async () => {
    const memories = await MemoryStore.open(join(home, 'soulmojito'))
    await memories.put({
      scope: 'character',
      scopeId: CHARACTER,
      kind: 'semantic',
      content: '露西习惯把酒单藏在吧台第三层',
      source: { kind: 'deduce', sessionId: 'session-agent-tavern' },
    })
    const res = makeResponse()
    await apiHandler(makeGetRequest('/api/dsh-soulmojito/agent-tavern/audit?sessionId=session-agent-tavern'), res)
    expect(res.statusCode).toBe(200)
    const memory = JSON.parse(res.chunks.join('')).memories
      .find((candidate: { id?: unknown }) => candidate.id !== undefined)
    expect(memory).toMatchObject({
      scope: 'character',
      kind: 'semantic',
      content: '露西习惯把酒单藏在吧台第三层',
      source: { kind: 'deduce' },
    })
    expect(typeof memory.revision).toBe('string')
    // 回归：曾把 MemoryHit 包装（{ record, score }）直接下发，面板渲染成 undefined · undefined
    expect(memory).not.toHaveProperty('record')
    expect(memory).not.toHaveProperty('score')
  })
})

function turnStartsOn(log: Array<{ type: string }>) {
  return log.filter((event) => event.type === 'turn/start')
}
