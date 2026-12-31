/**
 * AgentTavern compaction curator（`dsh-soulmojito/compaction`）。
 *
 * 宿主 dsh-compaction-basic 的摘要模板是编码助手导向的，对角色扮演会话会把
 * 剧情状态、人物关系和记忆维护习惯摘要掉。本模块继承 basic 引擎，覆写两点：
 * `summarize()`——剧情会话（AgentTavern 非分组、AgentNovel 作者）改用 RP 检查点
 * 模板，其余会话原样透传默认行为；`compactIfNeeded()` 的 pressure 触发——改用
 * 宿主 contextPressure 投影的真实 usage 锚定闸门，取代对中文严重低估的启发式
 * 估算（docs/proposals/0006-usage-anchored-compaction-pressure.md）。压缩机制
 * 本身（prune、保留预算、重试循环）全部委托宿主实现。
 *
 * 宿主 peer 依赖（dsh-compaction-basic / dsh-llm）不打包、也不做静态 bare
 * import：`link:` 挂载下插件真实路径在宿主 profile 之外，Node 的 parent
 * 目录解析碰不到宿主 node_modules。改为运行时从宿主安装锚（process.argv[1]）
 * 解析后按 URL 动态 import——ESM 缓存按 URL 取模，拿到的是与宿主完全相同的
 * 模块实例（Service/类身份零漂移）；锚不可用时回退标准解析，覆盖 profile
 * 物理安装（closure fallback）形态。
 *
 * 隔离说明：本文件属于宿主 compaction 服务替换，不属于 AgentTavern 生成
 * 路径（gates 的 agent-tavern-isolation 因此不扫描本目录）；摘要调用与
 * 宿主 basic 的默认 summarizer 同为 ctx.llm.stream 辅助调用。
 */
import { hostPluginMessageSource, importHostPackage } from '../../../bind/src/index.js'
import type { HostLlmChunk, HostLlmRequest } from '../host-contract.js'
import { tavernDataRoot } from '../dsh-home.js'
import { sharedTavernStore } from '../store-handle.js'
import { TavernStore } from '../../../tavern-store/src/index.js'
import {
  DEFAULT_USAGE_THRESHOLD_RATIO,
  RP_COMPACTION_INSTRUCTION,
  isStorySessionBinding,
  mergeSummarizerTarget,
  splitCuratorConfig,
  usagePressureDecision,
  type CuratorOptions,
  type UsagePressureState,
} from './shared.js'

export const name = 'dsh-soulmojito/compaction'

/** curator 依赖的最小宿主类型面；运行时实例来自宿主安装。 */
interface HostCompactionSummary {
  summary: Array<{ type: 'text'; text: string }>
  rawOutput?: unknown[]
  llmStreamCall?: boolean
  provider: string
  model: string
  maxTokens?: number
  usage?: unknown
}

interface HostCompactionInput {
  system?: string
  tools?: readonly unknown[]
  messages: readonly unknown[]
}

interface HostAgent {
  session: {
    id: string
    requestHeader(): { config?: { provider?: string; model?: string } } | undefined
  }
  options?: { provider?: string; model?: string }
}

interface HostCompactionContext {
  llm: {
    stream(options: HostLlmRequest): AsyncIterable<HostLlmChunk>
  }
  logger?: { info?: (message: string) => void; warn?: (message: string) => void }
  sessionProjections?: {
    stateOf?: (session: HostAgent['session'], key: string) => unknown
  }
}

interface HostBasicEngineInstance {
  ctx: HostCompactionContext
  config: Record<string, unknown>
  compactIfNeeded(agent: HostAgent, trigger: string, signal?: AbortSignal): Promise<unknown>
  summarize(input: HostCompactionInput, agent: HostAgent, signal?: AbortSignal): Promise<HostCompactionSummary>
}

interface HostBasicEngine {
  new (ctx: HostCompactionContext, config?: Record<string, unknown>): HostBasicEngineInstance
}

interface HostBasicModule {
  BasicCompactionEngine: HostBasicEngine
}

interface HostBlockAssembler {
  new (): {
    finish: { kind: string; failure?: { message: string; code: string } }
    usage: unknown
    push(chunk: unknown): void
    blocks(): Array<{ type: string; text?: string }>
  }
}

interface HostLlmModule {
  BlockAssembler: HostBlockAssembler
  createUserMessage(options: unknown): unknown
  contentHasImage(blocks: unknown): boolean
  LlmError: new (message: string, code: string) => Error
}

/** 宿主 dsh-compaction-basic 的 basic 配置键集；curator 行配置整体透传该契约。 */
const BASIC_CONFIG_KEYS: Readonly<Record<string, true>> = {
  thresholdRatio: true, headroomTokens: true, retainTail: true, retainRatio: true, retainTokens: true,
  quoteRatio: true, quoteTokens: true, quoteBeforeSummary: true, includeFailedToolCalls: true,
  summarizationProvider: true, summarizationModel: true, maxTokens: true, minSummaryTokens: true,
  maxSummaryOmissions: true, summaryToolResultLimits: true, maxPressureFailures: true,
  maxOverflowRetries: true, modelPolicies: true, auto: true,
}

/** 未锚定告警去重集上限：键含 sessionId，长寿命宿主下不设限会无界增长；
 * 满即整体清空，活跃会话至多重新告警一次。 */
const UNANCHORED_WARN_DEDUP_LIMIT = 1024

const { BasicCompactionEngine } = await importHostPackage<HostBasicModule>('@deepseek-ai/dsh-compaction-basic')
const { BlockAssembler, createUserMessage, contentHasImage, LlmError } = await importHostPackage<HostLlmModule>('@deepseek-ai/dsh-llm')

export class TavernCompactionCurator extends BasicCompactionEngine {
  // DSH 0.3.0 BasicCompactionEngine registers its answered-route projection in
  // the constructor, so the host's sessionProjections service is a hard dependency.
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  private readonly curator: CuratorOptions
  private readonly usageThresholdRatio: number
  /** 闸门未锚定告警的去重键（session:reason）；服务是单例，实例级去重即进程级。 */
  private readonly unanchoredWarnings = new Set<string>()

  constructor(ctx: HostCompactionContext, config: Record<string, unknown> = {}) {
    super(ctx, basicConfigOnly(config))
    this.curator = readCuratorOptions(config)
    this.usageThresholdRatio = this.curator.usageThresholdRatio ?? DEFAULT_USAGE_THRESHOLD_RATIO
    info(ctx, `dsh-soulmojito/compaction curator loaded: usageThresholdRatio=${this.usageThresholdRatio} curatorTarget=${this.curator.curatorProvider ?? ''}/${this.curator.curatorModel ?? '(route)'} summarization=${JSON.stringify((this.config as Record<string, unknown>).summarizationProvider ?? '')}`)
  }

  /**
   * 真实用量闸门（提案 0006 §4.2）：pressure 触发先按 contextPressure 投影决策——
   * 真实压力未到直接拦截（防启发式高估导致过早压缩）；锚定不可用（冷启动、投影
   * 缺失）维持宿主原生行为；真实压力已到则委托宿主压力路径，若宿主启发式门没过
   * （低估超过策略阈值补偿范围）再以 context-overflow 无门限路径兜底一次。
   * context-overflow 触发本身原样透传，宿主溢出恢复不受影响。
   *
   * 未锚定放行 = 0006 闸门对 会话 失效、宿主启发式在无否决下裸奔（2026-09-18
   * 真机 churn：闸门静默降级 + thresholdRatio 窄带配置，152 步空转压缩 117 次），
   * 因此降级必须按 (session, 原因) 留一条 warn，禁止无声 passthrough。
   */
  async compactIfNeeded(agent: HostAgent, trigger: string, signal?: AbortSignal): Promise<unknown> {
    if (trigger !== 'pressure') {
      // 溢出恢复路径：宿主 context-overflow 分支用启发式 measure 选 range，对中文
      // 低估可能导致 range=null 静默放弃。这里先打诊断，便于区分"配置未生效"与
      // "宿主启发式选不出可压范围"。
      if (trigger === 'context-overflow') {
        const read = pressureStateOf(this.ctx, agent.session)
        const state = read.ok ? read.state : undefined
        info(this.ctx, `curator overflow-recovery: pressureTokens=${state?.pressureTokens ?? 'none'} surfaceTokens=${state?.surfaceTokens ?? 'none'} contextWindow=${state?.contextWindow ?? 'none'}${read.ok ? '' : ` failure=${read.failure}`}`)
      }
      return super.compactIfNeeded(agent, trigger, signal)
    }
    const read = pressureStateOf(this.ctx, agent.session)
    const ratio = await this.resolveUsageThresholdRatio()
    const decision = usagePressureDecision(read.ok ? read.state : undefined, ratio)
    if (decision.kind === 'block') return null
    if (decision.kind === 'passthrough') {
      this.warnGateUnanchoredOnce(agent.session.id, read.ok ? unanchoredReasonOf(read.state) : read.failure)
      return super.compactIfNeeded(agent, trigger, signal)
    }
    const result = await super.compactIfNeeded(agent, trigger, signal)
    if (result !== null && result !== undefined) return result
    try {
      return await super.compactIfNeeded(agent, 'context-overflow', signal)
    } catch (error) {
      warn(this.ctx, `usage-anchored compaction fallback failed: ${messageOf(error)}`)
      return null
    }
  }

  /** 闸门比例解析：面板运行时覆盖（state.compaction.usageThresholdRatio）>
   * 部署层 curator 行配置 > 默认 0.7；存储读取失败按未覆盖处理。 */
  private async resolveUsageThresholdRatio(): Promise<number> {
    try {
      const runtime = (await (await tavernStore()).getState()).compaction?.usageThresholdRatio
      if (typeof runtime === 'number' && Number.isFinite(runtime) && runtime > 0 && runtime <= 1) return runtime
    } catch {
      // Store unavailable: the deployment layer or the default still applies.
    }
    return this.usageThresholdRatio
  }

  /** 非剧情会话透传宿主默认摘要；剧情会话改用 RP 检查点。 */
  async summarize(input: HostCompactionInput, agent: HostAgent, signal?: AbortSignal): Promise<HostCompactionSummary> {
    if (!(await isStorySession(agent.session.id))) return super.summarize(input, agent, signal)
    return summarizeStoryCheckpoint(this.ctx, this.config, this.curator, input, agent, signal)
  }

  /** 未锚定放行按 (session, 原因) 只告警一次：churn 会话每步都过这里，全量打点会把日志刷成灾。 */
  private warnGateUnanchoredOnce(sessionId: string, reason: string): void {
    const key = `${sessionId}:${reason}`
    if (this.unanchoredWarnings.has(key)) return
    if (this.unanchoredWarnings.size >= UNANCHORED_WARN_DEDUP_LIMIT) this.unanchoredWarnings.clear()
    this.unanchoredWarnings.add(key)
    warn(this.ctx, `usage gate unanchored; host heuristic pressure gate runs without the 0006 real-usage veto: session=${sessionId} reason=${reason}`)
  }
}

export default TavernCompactionCurator

/** 行配置只保留宿主 basic 契约键；curator 键单独读取。basic 自身的
 * resolveConfig 会对透传键做 fail-closed 校验，与直接挂载 basic 等价。 */
function basicConfigOnly(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([key]) => Object.hasOwn(BASIC_CONFIG_KEYS, key)))
}

function readCuratorOptions(config: Record<string, unknown>): CuratorOptions {
  const { curator } = splitCuratorConfig(config)
  return curator
}

/** pressureStateOf 的读取结果判别联合：可读给 state，不可读给 failure 原因供诊断日志，
 * 让「恰好一者存在」成为类型保证而非调用方约定。 */
type PressureStateRead = { ok: true; state: UsagePressureState } | { ok: false; failure: string }

/** 容忍式读取宿主 contextPressure 投影状态；服务缺失、抛错或形状漂移一律
 * 返回 failure（提案 0006 §4.4 降级路径）。static inject 已包含宿主 0.3.0
 * 基类构造所需的 sessionProjections，这里仍按可选面读取并保留降级日志。
 * 降级不再无声：failure 会经 warnGateUnanchoredOnce 落日志——静默降级曾让
 * 0006 闸门在真机形同虚设（2026-09-18 churn 事故），重启会话后也无人察觉。 */
function pressureStateOf(ctx: HostCompactionContext, session: HostAgent['session']): PressureStateRead {
  try {
    const service = ctx.sessionProjections
    if (typeof service?.stateOf !== 'function') return { ok: false, failure: 'sessionProjections service unavailable or shape-drifted' }
    const state = service.stateOf(session, 'contextPressure')
    if (typeof state !== 'object' || state === null) return { ok: false, failure: 'contextPressure projection not registered or state empty' }
    return { ok: true, state: state as UsagePressureState }
  } catch (error) {
    return { ok: false, failure: `contextPressure projection read threw: ${messageOf(error)}` }
  }
}

/** 状态可读但 usagePressureDecision 仍 passthrough 时的未锚定原因分类（状态不可读
 * 的原因由 PressureStateRead 的 failure 分支承载，不经此函数）。 */
function unanchoredReasonOf(state: UsagePressureState): string {
  if (typeof state.contextWindow !== 'number' || !Number.isFinite(state.contextWindow) || state.contextWindow <= 0) {
    return 'contextWindow missing or invalid (no request/context record?)'
  }
  if (typeof state.pressureTokens !== 'number' || typeof state.sampledSurfaceTokens !== 'number') {
    return 'no usage sample yet (cold start) or projection state shape-drifted'
  }
  return 'projection not anchorable (unknown reason)'
}

function warn(ctx: HostCompactionContext, message: string): void {
  try {
    ctx.logger?.warn?.(message)
  } catch {
    // 宿主 logger 不可用时静默：新增闸门绝不因日志失败打断压缩流程。
  }
}

function info(ctx: HostCompactionContext, message: string): void {
  try {
    ctx.logger?.info?.(message)
  } catch {
    // 同上。
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 解析剧情会话摘要目标：面板运行时覆盖（提案 0006 §4.3）> 部署层 curator
 * 行配置 > 会话路由 > agent 选项；存储读取失败时运行时层按未设置处理。 */
async function resolveCuratorTarget(
  config: Record<string, unknown>,
  curator: CuratorOptions,
  agent: HostAgent,
): Promise<{ provider: string; model: string } | undefined> {
  let runtime: { curatorProvider?: string; curatorModel?: string } | undefined
  try {
    runtime = (await (await tavernStore()).getState()).compaction
  } catch {
    runtime = undefined
  }
  const routed = agent.session.requestHeader()?.config
  return mergeSummarizerTarget({
    runtime,
    config: curator,
    routed: { provider: routed?.provider, model: routed?.model },
    agentOptions: { provider: agent.options?.provider, model: agent.options?.model },
  })
}

/** 复刻 basic 默认 summarizer 的调用与 fail-closed 语义，仅替换指令模板。 */
async function summarizeStoryCheckpoint(
  ctx: HostCompactionContext,
  config: Record<string, unknown>,
  curator: CuratorOptions,
  input: HostCompactionInput,
  agent: HostAgent,
  signal?: AbortSignal,
): Promise<HostCompactionSummary> {
  const target = await resolveCuratorTarget(config, curator, agent)
  if (target === undefined) {
    throw new Error('no provider/model available for AgentTavern story compaction: route one request or set curatorProvider and curatorModel')
  }
  const assembler = new BlockAssembler()
  const messages = [
    ...input.messages,
    createUserMessage({
      content: [{ type: 'text', text: RP_COMPACTION_INSTRUCTION }],
      source: hostPluginMessageSource(agent.session),
    }),
  ]
  const maxTokens = curator.curatorMaxTokens
    ?? (typeof config.maxTokens === 'number' ? config.maxTokens : 8192)
  const options = {
    provider: target.provider,
    model: target.model,
    messages,
    ...(input.system === undefined ? {} : { system: input.system }),
    ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
    maxTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...(signal === undefined ? {} : { signal }),
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const failure = finishError(assembler.finish)
  if (failure !== undefined) throw failure
  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some((block) => block.text.trim().length > 0)) {
    throw new Error('AgentTavern story compaction produced no text summary content')
  }
  // 检查点写回 chat_metadata.summary（契约 2026-11-12 §2.4）：ST 生成与
  // AgentTavern 自动注入读同一字段。best-effort——压缩已成功，写摘要失败只告警。
  await persistChatSummary(ctx, agent.session.id, summary.map((block) => block.text).join('\n'))
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: options.provider,
    model: options.model,
    maxTokens,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  }
}

/** 拒绝视觉输出；摘要只保留文本块。 */
function summaryText(blocks: Array<{ type: string; text?: string }>): Array<{ type: 'text'; text: string }> {
  if (contentHasImage(blocks)) {
    throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  }
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
}

/** 把摘要终止状态映射为 fail-closed 错误；正常 finish 返回 undefined。 */
function finishError(finish: { kind: string; failure?: { message: string; code: string } }): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      const failure = finish.failure ?? { message: 'summarization failed', code: 'UNKNOWN' }
      const error = new Error(failure.message)
      ;(error as Error & { code?: string }).code = failure.code
      return error
    }
    case 'max-tokens':
      return new Error('summarization truncated at the token cap (incomplete checkpoint)')
    default:
      return undefined
  }
}

let tavernStorePromise: Promise<TavernStore> | undefined

function tavernStore(): Promise<TavernStore> {
  return (tavernStorePromise ??= sharedTavernStore(tavernDataRoot()))
}

/** 落盘摘要的字符上限：chat header 参与每次聊天读取的解析，注入侧另有 1200 字符
 *  的块上限；这里只保证一次超长摘要不会让 header 无限膨胀（超限显式带省略号）。 */
const MAX_STORED_SUMMARY_CHARS = 8000

/**
 * 剧情压缩摘要写回 `chat_metadata.summary`（契约 2026-11-12 §2.4）：ST 生成
 * （`pipeline`）与 AgentTavern 自动注入（`agent-tavern/context-injection`）读同一
 * 字段，压缩检查点因此不再只活在会话历史里。best-effort：写失败只 warn——压缩
 * 已经完成，摘要落库失败不能反过来把成功的压缩变成错误响应。
 */
async function persistChatSummary(ctx: HostCompactionContext, sessionId: string, text: string): Promise<void> {
  const trimmed = text.trim()
  if (trimmed === '') return
  const summary = trimmed.length <= MAX_STORED_SUMMARY_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_STORED_SUMMARY_CHARS - 1)}…`
  try {
    const db = await tavernStore()
    const binding = (await db.getState()).sessionBindings[sessionId]
    // 只有 AgentTavern 单聊绑定有可写的 chat（agent-novel 的 character/chatId 是空串，
    // 群会话的摘要会被多个角色共享，都不是 chat_metadata 的正确归属）。
    if (!binding || binding.architecture !== 'agent-tavern' || binding.group === true) return
    await db.withChat(binding.character, binding.chatId, (chat) => {
      chat.header.chat_metadata['summary'] = summary
    }, { attempts: 3, delayMs: (attempt) => 25 * (attempt + 1) })
  } catch (error) {
    warn(ctx, `chat summary write-back failed (compaction itself succeeded): ${messageOf(error)}`)
  }
}

/** 存储缺失、读取失败或绑定不完整时按非剧情会话处理，摘要退回宿主默认行为。 */
async function isStorySession(sessionId: string): Promise<boolean> {
  try {
    const binding = (await (await tavernStore()).getState()).sessionBindings[sessionId]
    return isStorySessionBinding(binding)
  } catch {
    return false
  }
}
