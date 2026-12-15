/**
 * 把 IM 工具挂到原生会话（决策 2026-10-31-im-native-session-binding）。
 *
 * 宿主把 preset 插件挂进 **agent 会话域**，`ctx.tools.register` 是挂载域注册
 * （见 `mods/agent-mount.ts` 的宿主语义定案）。因此工具不能只在 agent-tavern
 * preset 里注册：普通原生会话（standard、novel、workbench……）也要能用
 * `im_send`。index bundle 在 `agent/created`、启动时的 `agents.list()` 以及
 * `agent/status` 三个入口把同一组工具注册进 `agent.ctx.tools`，按 agent id
 * 去重；`agent/disposed` 反注册。
 *
 * 工具执行时的身份仍只来自 `exec.agent.id` + `state.imPeers` 反查，注册位置
 * 不改变「不能跨会话发送」的保证。注册同时带 `when` 条件：只有当前会话出现
 * 在 `state.imPeers` 里时，四个 `im_*` 工具才进入工具表（以及 PTC SDK）。
 */

import type { HostAgentLike } from '../host-contract.js'
import { createImTools, type ImToolsDeps } from './tools.js'

interface AgentToolsServiceLike {
  register?: (tool: unknown, options?: ToolRegistrationOptionsLike) => unknown
  /** Present on DSH 0.3.0 `ToolsService`; its presence marks the `when`-free line. */
  getAll?: (...args: unknown[]) => unknown
}

interface AgentContextLike {
  tools?: AgentToolsServiceLike
}

interface ActivationAgentLike {
  id?: string
  session?: { id?: string }
}

interface ToolRegistrationOptionsLike {
  when?: (context: { agent?: ActivationAgentLike }) => boolean | Promise<boolean>
}

const disposersByAgent = new Map<string, Array<() => void>>()
const warnedAgents = new Set<string>()
const warnedBindingReads = new Set<string>()
let bindingCache = new WeakMap<object, { at: number; sessionIds: ReadonlySet<string> }>()
let toolRefresher: (() => Promise<void> | void) | undefined

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function imToolAgentIdOf(agent: HostAgentLike | undefined): string | undefined {
  const id = agent?.id
  if (typeof id === 'string' && id.trim() !== '') return id
  const sessionId = agent?.session?.id
  return typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId : undefined
}

export function imToolSessionIdOf(agent: ActivationAgentLike | undefined): string | undefined {
  const sessionId = agent?.session?.id
  if (typeof sessionId === 'string' && sessionId.trim() !== '') return sessionId
  const id = agent?.id
  return typeof id === 'string' && id.trim() !== '' ? id : undefined
}

/**
 * Read the set of IM-bound session ids with a tiny shared cache.
 *
 * `tools.register({ when })` evaluates the condition once per registered tool
 * per step, so four tools would otherwise read the same state four times. The
 * 100 ms window keeps a single step on one snapshot while a binding change is
 * visible on the next step.
 */
async function boundSessionIds(deps: ImToolsDeps, sessionId: string): Promise<ReadonlySet<string>> {
  const db = await deps.db()
  const now = Date.now()
  const cached = bindingCache.get(db)
  if (cached !== undefined && now - cached.at < 100) return cached.sessionIds
  try {
    const state = await db.getState()
    const sessionIds = new Set(
      Object.values(state.imPeers ?? {})
        .map((binding) => binding.sessionId)
        .filter((id): id is string => typeof id === 'string' && id !== ''),
    )
    bindingCache.set(db, { at: now, sessionIds })
    warnedBindingReads.delete(sessionId)
    return sessionIds
  } catch (error) {
    // Hiding the IM tools is the safe direction when the binding table cannot
    // be read; the session must not gain IM reachability by accident.
    if (!warnedBindingReads.has(sessionId)) {
      warnedBindingReads.add(sessionId)
      deps.logger?.warn?.(`dsh-soulmojito im: reading imPeers for session ${sessionId} failed; IM tools stay hidden: ${messageOf(error)}`)
    }
    return new Set()
  }
}

/**
 * Invalidate the shared binding snapshot after a known imPeers write and let
 * the mounted 0.3.0 tool visibility controller reconcile live agent scopes.
 */
export async function invalidateImToolBindingCache(): Promise<void> {
  // A fresh WeakMap drops every per-store snapshot without touching live data.
  bindingCache = new WeakMap()
  if (toolRefresher !== undefined) await toolRefresher()
}

/** Register the controller that reconciles IM tool registration after binding writes. */
export function setImToolRefresher(refresher: (() => Promise<void> | void) | undefined): () => void {
  toolRefresher = refresher
  return () => {
    if (toolRefresher === refresher) toolRefresher = undefined
  }
}

/**
 * 注册一次；同一 agent 已挂过就是空操作。返回是否在本次调用里完成注册。
 * 宿主 ctx 形状不对（没有 tools.register）时返回 false 并留给下一次入口重试。
 */
/** Whether the preparing session may see the IM tools at all. */
async function imToolVisible(
  deps: ImToolsDeps,
  registeredAgentId: string,
  preparingAgent: ActivationAgentLike | undefined,
): Promise<boolean> {
  const sessionId = imToolSessionIdOf(preparingAgent) ?? registeredAgentId
  const ids = await boundSessionIds(deps, sessionId)
  return ids.has(sessionId)
}

/**
 * Register the four IM tools on one agent scope with a step-time visibility
 * condition. Unbound sessions never see them in the tool catalog or the PTC
 * SDK; binding a peer makes them appear on the next step without re-registering.
 */
export function mountImToolsOnAgent(deps: ImToolsDeps, agent: HostAgentLike): boolean {
  const agentId = imToolAgentIdOf(agent)
  if (agentId === undefined || disposersByAgent.has(agentId)) return false
  // 子代理会话不绑 IM：它的 session id 不会出现在 imPeers 里，注册工具只会扩大面。
  const header = agent.session?.header as { origin?: unknown; delegationDepth?: unknown } | undefined
  if (header?.origin === 'subagent'
    || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)) return false
  const tools = (agent.ctx as AgentContextLike | undefined)?.tools
  const register = tools?.register
  if (typeof register !== 'function') {
    // 只报一次：agent/status 会反复重试，同一个形状问题不该刷屏。
    if (!warnedAgents.has(agentId)) {
      warnedAgents.add(agentId)
      deps.logger?.warn?.(
        `dsh-soulmojito im: agent ${agentId} has no tools.register; IM tools are not mounted, so the model cannot reply with im_send`,
      )
    }
    return false
  }
  // DSH 0.3.0 removed the `when` activation option from ToolsService.register;
  // its callers register only for the agents that may see the tools and dispose
  // the registration when a binding goes away.
  const modernRegistry = typeof tools?.getAll === 'function'
  const disposers: Array<() => void> = []
  for (const tool of createImTools(deps)) {
    try {
      const disposer = modernRegistry
        ? register.call(tools, tool)
        : register.call(tools, tool, {
            when: (context: { agent?: ActivationAgentLike }) => imToolVisible(deps, agentId, context.agent),
          })
      if (typeof disposer === 'function') disposers.push(disposer as () => void)
    } catch (error) {
      deps.logger?.warn?.(`dsh-soulmojito im: registering ${tool.name} on agent ${agentId} failed: ${messageOf(error)}`)
      // 单个工具注册失败不拖垮其它工具；下一次入口会整体重试。
      for (const dispose of disposers) dispose()
      return false
    }
  }
  disposersByAgent.set(agentId, disposers)
  warnedAgents.delete(agentId)
  deps.logger?.debug?.(`dsh-soulmojito im: mounted ${disposers.length} conditionally visible IM tools on agent ${agentId}`)
  return true
}

/** `agent/disposed`：释放该 agent 的全部工具注册。 */
export function unmountImToolsForAgent(agentId: string): void {
  const disposers = disposersByAgent.get(agentId)
  if (disposers === undefined) return
  disposersByAgent.delete(agentId)
  for (const dispose of disposers) {
    try {
      dispose()
    } catch {
      // 宿主已经拆掉挂载域时反注册可能抛错；这里只负责清理本地记账。
    }
  }
}

/** 插件卸载：释放全部注册。 */
export function unmountAllImTools(): void {
  for (const agentId of [...disposersByAgent.keys()]) unmountImToolsForAgent(agentId)
}
