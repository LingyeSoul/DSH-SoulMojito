/**
 * Tavern 数据存储：数据根（新装 `$DSH_HOME/soulmojito/`，旧装 `$DSH_HOME/tavern/`，
 * 由 `dsh-home.ts` 的 tavernDataRoot() 解析）下的目录布局与 CRUD。
 *
 * ```text
 * soulmojito/
 * ├── characters/<name>.png|<name>.json   # PNG 原样存（保留图像与双 chunk）
 * ├── worlds/<name>.json                  # ST 世界书文件形态
 * ├── presets/<name>.json                 # ST preset 形态（chat completion / context / instruct / textgen）
 * ├── chats/<character>/<timestamp>.jsonl # ST 聊天文件形态（character 为角色名或群名）
 * ├── chats/<character>/<timestamp>.jsonl.worlds.json   # 会话世界书副本（脚本写入的覆盖层）
 * ├── chats/<character>/<timestamp>.jsonl.scripts.json  # 会话脚本树 / 正则覆盖（不回写基础资产）
 * ├── personas/<name>.json                # persona 定义
 * ├── personas/avatars/<name>.png         # persona 头像
 * ├── groups/<name>.json                  # ST 群组文件形态（members 为角色名）
 * ├── state.json                          # 运行时状态轻量键（当前卡/书/预设/persona/会话绑定…）
 * ├── regex-scripts.json                  # 全局 regex 脚本 + 两张归属表（state.json 的大表切片）
 * └── frontend-storage.json               # 美化前端虚拟 localStorage 持久层（同上）
 * ```
 *
 * 写操作原子（tmp + rename）。state.json 的两张大表拆成切片文件（决策
 * 2026-11-01-tavern-state-asset-split）：写路径只重写被改动的切片，顺序固定为
 * 「切片在前、state.json 在后」，state.json 是提交点。存量单文件在首次写盘时
 * 迁移成切片布局；读路径永不写盘（只读盘上 `getState` 仍可用）。Node-only
 * （插件 Node half 使用）。
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
// 原子写统一实现（fs-atomic.ts）：唯一 tmp 名 + Windows 瞬态 rename 重试
// （2290eb0 的重试逻辑原样迁入，全包自建 writeAtomic 的收敛点）。
import { writeAtomicBytes } from './fs-atomic.js'
import { DEFAULT_IM_SETTINGS, normalizeImAccountOwners, normalizeImOwners, normalizeImPeers, normalizeImSenders, normalizeImSettings, type ImOwnerEntry, type ImPeerBinding, type ImSenderEntry, type ImSettings } from './im-state.js'
import { MutationTail } from './mutation-tail.js'
import {
  decodeCharacterCard,
  decodeCharx,
  decodeCharxAsset,
  encodeCharx,
  encodeCharacterCardJson,
  encodeCharacterCardPng,
  isChatId,
  listRegexScriptEntries,
  parseCharacterBook,
  parseChatLog,
  parseGroupFile,
  parseRegexScript,
  parseRegexScripts,
  parseWorldInfoFile,
  normalizeEntry,
  serializeChatLog,
  serializeGroupFile,
  serializeWorldInfoFile,
  type CharacterCardIR,
  type ChatLogIR,
  type GroupIR,
  type RegexScriptIR,
  type WorldBookIR,
} from '@dsh-soulmojito/format'
import { DEFAULT_WORLD_INFO_SETTINGS, worldInfoSettingsOf, type WorldInfoSettings } from './world-settings.js'

export type TavernArchitecture = 'agent-tavern' | 'st' | 'agent-novel'
export type TavernContextMode = 'dsh-native' | 'agent-managed'

interface TavernSessionBase {
  character: string
  chatId: string
  /** 群聊绑定时为 true；character 字段承载群名。 */
  group?: boolean
}

export type TavernSessionBinding =
  | (TavernSessionBase & {
      architecture: 'agent-tavern'
      contextMode: TavernContextMode
      /** 客户端已预绑定，等待内部命令完成 AgentTavern 初始化。 */
      initializationPending?: true
    })
  | (TavernSessionBase & {
      architecture: 'st'
    })
  | (TavernSessionBase & {
      /** AgentNovel project binding (proposal 0005 §4.2): identity is novelId
       *  alone; the legacy character/chatId string fields are kept as empty
       *  strings for schema compatibility and carry no meaning. */
      architecture: 'agent-novel'
      novelId: string
    })
  | (TavernSessionBase & {
    /** CardWorkbench session binding（提案 0013）：写卡 Agent 会话。与
     *  agent-novel 同理不绑角色/聊天，character/chatId 为空串；来源聊天身份
     *  存 sourceCharacter/sourceChatId——聊天侧「交给工作台」时每个聊天对应
     *  一个写卡工作会话，面板自由拉起时两者为空串。createdCard 记录该会话
     *  最近一次 card_create 产出的卡名（空串 = 尚未出卡），会话标题与侧边栏
     *  分组据此改名为卡名。title 是用户在侧边栏显式改的名（对齐酒馆聊天的
     *  改名/删除能力）：一旦存在即压过 createdCard 与来源身份派生标签，
     *  出卡自动改名不再覆盖它；缺失 = 未显式改名。 */
    architecture: 'card-workbench'
    sourceCharacter: string
    sourceChatId: string
    /** 面板库存打开的目标资产（卡片/世界书名，空串 = 未指定）。target 与
     *  source 共同构成会话身份：同一目标复用同一工作台，打开另一目标走新
     *  会话（换绑被 fail-closed 拒绝）。旧数据缺失时归一化为空串。 */
    targetCharacter: string
    targetWorld: string
    createdCard: string
    title?: string
  })

/** 一个 DSH session 的模型选择；缺省回落 agentDefaultModel。 */
export interface TavernModelSelection {
  provider: string
  model: string
    reasoningEffort?: string
}

/**
 * 快速回复集合（ST Quick Replies 的资产形态；施工契约 2026-11-12 §2.6）。
 * `commands` 每条是一行 STscript：执行时按行序在同一个脚本作用域里跑，等价于
 * ST 的一条多行 Quick Reply（`/setvar` 这类局部变量因此能跨行生效）。
 */
export interface QuickReplySet {
  /** 稳定 id（面板/路由按它做 CRUD；同名集合靠 id 区分）。 */
  id: string
  /** 显示名，也是 `/qr <name>` 的匹配键（大小写不敏感）。 */
  name: string
  /** 停用的集合不出现在 composer 按钮行，也不被 automationId 触发。 */
  enabled: boolean
  /** ST 的「全局集合」位：与按角色绑定的集合区分，仅作数据保留与展示。 */
  isGlobal: boolean
  /** 世界书条目 `automationId` 命中且集合启用时，ST 生成装配阶段执行一次。 */
  automationId?: string
  /** 逐行 STscript。 */
  commands: string[]
}

export interface TavernState {
  activeCharacter?: string
  /** 启用的世界书名列表；角色绑定的世界书（extensions.world）在使用该角色时自动并入 */
  activeWorlds: string[]
  activePreset?: string
  activePersona?: string
  /** 将当前角色人格注入普通 DSH Agent 会话；默认关闭。 */
  nativeAgentPersona?: boolean
  /**
   * 将激活聊天预设（提示词栈）注入标准 DSH Agent 会话；默认关闭。只作用于没有
   * Tavern 绑定的会话——AgentTavern / 工作台 / 小说的预设投影各有专属通道
   * （plugin src/native-preset.ts）。
   */
  nativeAgentPreset?: boolean
  /**
   * Present bound Tavern agents' tools through the host-native PTC surface
   * (`run_code` plus the generated SDK). Applies to AgentTavern /
   * AgentTavernIM, AgentNovel and the Card Workbench, never to ST chats or the
   * internal reasoning subagent. Defaults to off; every read uses `=== true`.
   */
  agentPtcMode?: boolean
  /**
   * IM 模式解锁原生 Agent 全能力：绑定会话改用 `agent-tavern-im-native`
   * 预设（标准 DSH 工具行 + AgentTavern + IM 回复规则），关闭时维持
   * `agent-tavern-im` 的 Tavern-only 工具面。默认关闭；读取一律 `=== true`。
   * 与 `agentPtcMode` 正交：PTC 只决定工具面呈现方式，不改变本开关选择。
   */
  imNativeAgentMode?: boolean
  /**
   * 写卡工作台解锁原生 Agent 全能力：工作台会话改用 `card-workbench-native`
   * 预设（标准 DSH 工具行 + 24 件写卡工具），关闭时维持 `card-workbench`
   * 的写卡工具 + 只读文件工具面。默认关闭；读取一律 `=== true`。
   * 与 `agentPtcMode` 正交：PTC 只决定工具呈现方式，不改变目标预设。
   */
  cardWorkbenchNativeAgentMode?: boolean
  /** DSH session 到 Tavern 角色/聊天的持久绑定。 */
  sessionBindings: Record<string, TavernSessionBinding>
  /** 新建会话的架构默认值；不影响已有 binding。 */
  defaultArchitecture: TavernArchitecture
  /** 新建 AgentTavern 会话的上下文模式；不影响已有 binding。 */
  defaultContextMode: TavernContextMode
  /** 新建 AgentTavern 会话初始化时预注入角色信息与常驻世界书条目。 */
  agentTavernPreloadAssets: boolean
  /** 允许 AgentTavern 工具写入 global 作用域的记忆/变量；默认关闭。 */
  agentTavernAllowGlobalWrites: boolean
  /**
   * 美化前端右栏 tab 的自动展开（2026-10-20 用户需求「自动展开 tab 做成设置
   * 开关」）：开启时本聊天出现完整 HTML 楼层即自动打开 tab（每聊天一次，
   * 用户关掉后不抢焦点）；关闭时只经标题栏按钮/右栏「+」手动进入。默认关闭，
   * 与「不打断写作」的默认纪律一致。
   */
  frontendAutoOpen: boolean
  /**
   * 卡脚本自动运行（2026-10-21 用户需求）：开启后进入酒馆聊天时自动展开
   * 「卡脚本」tab，并把卡内全部启用脚本按顺序注入同一个沙箱 iframe 自动执行。
   * 默认关闭——脚本共享同一 iframe 的 DOM/全局，拥有当前聊天的变量、消息与
   * 会话世界书/脚本树副本写权限；只应由用户对信任的卡显式开启。
   */
  cardScriptsAutoRun: boolean
  /**
   * 允许美化前端加载外部资源（2026-10-21 用户需求）：开启后 iframe 的 CSP
   * 放行任意 HTTPS 脚本/样式（sourcemap 走 connect-src 也一并放行），并允许
   * fetch/XHR。默认关闭——外部脚本能读取前端可见的聊天内容并外发，属于用户
   * 显式授权的信任扩展，设置页展示风险警告。
   */
  frontendAllowExternalResources: boolean
  /** 禁用游戏投降（2026-10-14 用户需求；面板「游戏」分区开关）：开启后两个
   *  动作入口（人类棋盘/Agent game_move）对 {type:'resign'} 一律拒绝；默认关闭
   *  （投降可用，与既有行为一致）。 */
  gamesDisableResign: boolean
  /**
   * 写卡工作台会话投影激活聊天预设（提示词堆栈，引用式；默认关闭）。RP 预设
   * 的风格/越狱条目无条件注入会劫持编辑内核，因此显式开关（面板「预设」分区）。
   * 采样参数与卡覆盖不投影，见 plugin src/preset-mount.ts。
   */
  cardWorkbenchPresetEnabled: boolean
  /** AgentNovel 作者会话投影激活聊天预设（跟随式风格栈；默认关闭，同上）。 */
  agentNovelPresetEnabled: boolean
  /**
   * 世界书跟随角色卡激活（默认开启）：切换/导入/会话绑定角色时自动并入其绑定的
   * 世界书（extensions.world），生成时也始终注入该书与卡内嵌书兜底；关闭后角色
   * 绑定的世界书完全由 activeWorlds 显式控制，不再随角色注入。
   */
  worldFollowsCharacter?: boolean
  /** DSH session 到模型选择的持久映射；随 bindings/prune 一同清理。 */
  modelSelections: Record<string, TavernModelSelection>
  /**
   * 快速回复集合（契约 2026-11-12 §2.6）。缺省空表：composer 按钮行只在有
   * 启用的集合时出现，旧 state.json 零迁移。
   */
  quickReplies?: QuickReplySet[]
  /** composer 快速回复按钮行总开关；缺省 true（`!== false` 读取）。 */
  quickRepliesEnabled?: boolean
  /**
   * 角色收藏（★）：面板角色清单把收藏置顶，顺序即本表顺序。存卡名而不是索引，
   * 卡重命名后由面板侧按名重挂（与 activeWorlds 同款语义）。
   */
  characterFavorites?: string[]
  /**
   * Agent 生成上下文注入（契约 2026-11-12 §2.10）：常驻世界书 top-N、记忆
   * top-N、`chat_metadata.summary` / `note_prompt`。默认关闭（`=== true` 读取），
   * 由 AgentTavern 的 context 部件消费。
   */
  agentContextInjection?: boolean
  /**
   * 世界书全局设置（契约 2026-11-12 §2.8）：Partial 落库，读取一律经
   * `worldInfoSettingsOf(state)` 合并默认。ST 生成装配与 Agent 常驻激活共用。
   */
  worldInfoSettings?: Partial<WorldInfoSettings>
  /** 每聊天元数据（最后激活时间、swipe 指针等自由袋） */
  chats: Record<string, Record<string, unknown>>
  /** 全局 regex 脚本（ST regex 扩展形态）。 */
  regexScripts: RegexScriptIR[]
  /**
   * 卡级 regex 归属（2026-10-22 用户需求「正则跟随角色卡启用停用」）：
   * script id → 角色卡名。只记录从角色卡导入/回填的脚本；生成、展示与 JSR
   * 读取时，非当前会话角色卡拥有的脚本自动停用。手动导入/新建的脚本不登记，
   * 保持全局生效。
   */
  regexScriptOwners?: Record<string, string>
  /**
   * 预设级 regex 归属（2026-10-22 用户需求「正则跟随预设启停」）：
   * script id → 预设名。预设内嵌 `extensions.regex_scripts` 物化后的副本只在
   * 该预设处于 `activePreset` 时生效；非当前预设的脚本自动停用。
   */
  regexScriptPresetOwners?: Record<string, string>
  /**
   * 正则归属表结构版本（2026-10-23）：1/缺省 = 按 scriptName 合并、单归属；
   * 2 = 每个来源（角色卡/预设）各持一条独立脚本，同名跨来源不再共用实体；
   * 3 = 修复 v2 按名认领造成的「归属 A、内容 B」错位（内容与本来源内嵌脚本
   * 对齐，用户开关保留）。升级时由 `ensureRegexScriptOwners` 扫描一次来源。
   */
  regexOwnershipVersion?: number
  /**
   * 世界书跟随角色卡时被用户手动停用的链接书（2026-10-23）：面板把链接书显示为
   * 自动启用；用户取消勾选时记在这里，生成面跳过该书。手动启用（activeWorlds）
   * 优先于停用记录。
   */
  disabledAutoWorlds?: string[]
  /** STscript 全局变量。 */
  scriptGlobals: Record<string, string | number | boolean>
  /**
   * Frontend-written character-scope variable overlay (2026-10-22).
   *
   * JSR cards treat `{ type: 'character' }` as a writable table (portrait
   * preferences, mirror snapshots). The card file stays read-only; writes land
   * here and are merged ahead of the card's `extensions.variables` on read.
   * Delete the key for one character to reset that overlay.
   */
  characterVariables?: Record<string, Record<string, unknown>>
  /**
   * 美化前端 localStorage 的持久层（2026-10-22）：按角色隔离的键值表。
   * 沙箱 iframe 没有同源存储，卡前端（示例卡3）把 API 源/UI 设置写 localStorage；
   * 插件把小型设置写回宿主状态，重启/刷新后由 srcdoc 同步播种。大资源包仍由卡
   * 自己的 IndexedDB 处理，不进入 state.json。
   */
  frontendStorage?: Record<string, Record<string, string>>
  /**
   * 压缩总结模型的运行时覆盖（提案 0006 §4.3）：剧情会话（AgentTavern 非分组、
   * AgentNovel）压缩检查点的摘要目标。解析顺序：本覆盖 > 部署层 curator 行配置
   * （profile patch）> 会话路由。undefined 表示未覆盖。
   */
  compaction?: TavernCompactionOverride
  /**
   * Mod 全局开关（提案 0015 §3.2 三层开关的第二层）：默认 false。与逐 Mod 的
   * mods.enabled.<id>（第三层 env 硬关之外的两层 state 开关）同时开启才会装载。
   */
  modsEnabled?: boolean
  /** 逐 Mod 启用表（提案 0015 §3.2）：键是 mod id，值为 true 才算启用。 */
  mods?: { enabled?: Record<string, boolean> }
  /**
   * 记忆语义检索 embed 配置（提案 0016；提案 0017 扩为 provider 判别联合）：
   * 缺省 = 远程 OpenAI 兼容端点（三件套），provider='local' = 本地 ONNX 模型
   * 目录。缺省/非法 ⇒ 混合检索整体关闭，memory_search 保持纯词法（golden 行为）。
   * key 只存 env 变量名引用（对齐宿主 dsh-credentials 的 CredentialRef 风格），
   * 明文永不入库。
   */
  memoryEmbedding?: MemoryEmbeddingSettings
  /**
   * IM 通道设置（提案 0024 §3.3/§4.3）：访问白名单、群 @ 门控与切分上限。
   * 缺省即 DEFAULT_IM_SETTINGS（白名单空 = 拒绝所有人），旧 state.json 零迁移。
   */
  imSettings?: ImSettings
  /** IM peer → 宿主原生会话绑定（提案 0024 §3.3）；键 = `channel:account:scope:peerId`。 */
  imPeers?: Record<string, ImPeerBinding>
  /**
   * 已投递对端的最近发言人（决策 2026-10-31-im-owner-designation）：
   * peerKey → `snd-<hash>` + 昵称 + 最近投递时间，倒序、每 peer 有界。
   */
  imSenders?: Record<string, ImSenderEntry[]>
  /** peerKey → 指定主人（决策 2026-10-31-im-owner-designation）；键不存在 = 未指定。 */
  imOwners?: Record<string, ImOwnerEntry>
  /**
   * 账号级主人（决策 2026-11-01-im-global-owner-and-commands）：
   * `channel:accountId` → 指定主人；对该账号下所有对话生效，peer 级 `imOwners`
   * 仍是覆盖项。微信渠道不使用这张表。
   */
  imAccountOwners?: Record<string, ImOwnerEntry>
}

/**
 * 记忆 embed 端点设置（提案 0016 §配置面；提案 0017 扩为 provider 判别联合）。
 * provider 缺省 = 远程端点形态（历史配置无该字段，行为不变）；'local' = 本地
 * ONNX 形态（提案 0017）。两种形态都要求核心字段齐备才算已配置。
 */
export type MemoryEmbeddingSettings = MemoryEmbeddingEndpointSettings | MemoryEmbeddingLocalSettings

/**
 * 远程端点形态（提案 0016 原状）：baseURL/model/apiKeyEnv 三者齐备才算已配置；
 * apiKeyEnv 为空串表示免密反代（不发送 Authorization 头）。key 只存 env 变量名
 * 引用（对齐宿主 dsh-credentials 的 CredentialRef 风格），明文永不入库。
 */
export interface MemoryEmbeddingEndpointSettings {
  /** 形态判别；缺省（undefined）等价 'openai'（历史配置兼容）。 */
  provider?: 'openai'
  /** OpenAI 兼容端点前缀，实际请求 POST {baseURL}/embeddings。 */
  baseURL: string
  /** 解析 API key 的 POSIX 环境变量名；空串 = 免密。不存明文 key。 */
  apiKeyEnv: string
  model: string
  dims?: number
  /** 单请求批量上限，默认 16。 */
  batchSize?: number
  /** 单次请求超时毫秒，默认 10000。 */
  timeoutMs?: number
}

/**
 * 本地 ONNX 形态（提案 0017）：transformers.js（@huggingface/transformers）
 * 运行时加载用户自备的本地模型目录（HF onnx 布局：tokenizer.json + onnx/*.onnx
 * + config.json）。零网络（模型只从磁盘加载）；运行时不随插件打包，按需解析
 * （见 plugin/src/memory-embed-local.ts）。modelDir 存绝对路径（PUT 时 resolve）。
 */
/**
 * 本地 embed 量化精度（2026-10-13）：'auto' = 按模型目录识别可用权重档位后取
 * 优先链最高档（fp16 → q8 → q4 → … → fp32，目录缺哪档跳哪档）；其余值与
 * transformers.js 4.x 的 DATA_TYPES 对齐（q8 对应 Xenova 布局的
 * model_quantized.onnx；bnb4 排除——bitsandbytes JIT 量化不是文件加载路径，
 * node CPU EP 装不了）。显式值钉死单档：加载失败不回退（确定性失败如实报错）。
 */
export type LocalEmbedPrecision =
  | 'auto' | 'fp32' | 'fp16' | 'q8' | 'int8' | 'uint8'
  | 'q4' | 'q4f16' | 'q2' | 'q2f16' | 'q1' | 'q1f16'

/** LocalEmbedPrecision 的合法值集合（normalize 静默过滤手改 state.json 的废值）。 */
export const LOCAL_EMBED_PRECISIONS: readonly LocalEmbedPrecision[] = [
  'auto', 'fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4', 'q4f16', 'q2', 'q2f16', 'q1', 'q1f16',
]

export interface MemoryEmbeddingLocalSettings {
  provider: 'local'
  /** 本地模型目录绝对路径（含 tokenizer.json 与 onnx/*.onnx）。 */
  modelDir: string
  /** 池化策略；缺省 cls（BERT/bge 家族标准；MiniLM 等 mean 池化模型需显式配置）。 */
  pooling?: 'cls' | 'mean'
  /** 量化精度；缺省等价 'auto'（按目录识别优先链）。显式值钉死单档不回退。 */
  precision?: LocalEmbedPrecision
  dims?: number
  /** 单次嵌入批量上限（分批顺序嵌入），默认 16。 */
  batchSize?: number
}

/** 面板可写的压缩设置：模型字段成对生效，比例独立生效，空值即未设置。 */
export interface TavernCompactionOverride {
  curatorProvider?: string
  curatorModel?: string
  /** 真实用量闸门比例 (0,1]；缺省跟随部署层，再缺省 0.7。 */
  usageThresholdRatio?: number
}

export interface Persona {
  name: string
  description: string
  /** 描述注入位置：0=IN_PROMPT（默认），4=AT_DEPTH（配 depth/role） */
  position?: number
  depth?: number
  role?: number
  title?: string
  /** 存在 avatars/<name>.png 头像文件时为 true */
  hasAvatar?: boolean
  [key: string]: unknown
}

export interface CharacterFile {
  fileName: string
  kind: 'png' | 'json' | 'charx'
  card: CharacterCardIR
}

export interface ChatSnapshot {
  chat: ChatLogIR
  revision: string
}

/**
 * Retry policy for `withChat`. `attempt` is 0-based, so the first retry waits
 * `delayMs(0)`. Both fields are explicit: callers own the policy and there is
 * no hidden default.
 */
export interface ChatWriteOptions {
  readonly attempts: number
  readonly delayMs: (attempt: number) => number
}

/** The persisted result of a `withChat` transaction. */
export interface ChatWriteResult {
  /** The saved working copy; mutations stay contained in this object. */
  readonly chat: ChatLogIR
  readonly revision: string
}

/**
 * File fingerprint that validates a cached chat snapshot.
 *
 * `size` + `mtimeMs` is the same pair `collectWorldEntryCounts` relies on; a
 * content hash was rejected because hashing needs the full read this cache
 * exists to avoid. `ino` is added for free: a tmp+rename replacement (the
 * store's own atomic write, and most external editors) lands on a new file
 * index, so a same-size write inside the same millisecond is still detected on
 * filesystems that report one. `ctimeMs` extends the same defense to
 * replacement writes whose mtime was pinned back: a fresh file has a fresh
 * creation/change time even when size, mtime and (on mounts without inode
 * numbers) `ino` all match. The remaining hole is an in-place rewrite that
 * keeps every timestamp — only the explicit write-path invalidation covers
 * that.
 */
interface ChatFileFingerprint {
  size: number
  mtimeMs: number
  ctimeMs: number
  ino: number
}

/** One cached chat parse plus the fingerprint it was parsed from. */
interface ChatSnapshotCacheEntry extends ChatFileFingerprint {
  snapshot: ChatSnapshot
}

/**
 * One parsed state file plus the fingerprint it was parsed from.
 *
 * `payload` is absent exactly when the file was absent; `fingerprint` is absent
 * then too, so "no file at that moment" is itself a verifiable, cacheable state.
 * A stat that later finds the file fails the match and triggers a fresh read.
 */
interface StateFileEntry<T> {
  fingerprint?: ChatFileFingerprint
  payload?: T
}

/** Parsed `regex-scripts.json`: the regex table plus its two ownership maps. */
interface RegexScriptsSlice {
  version: number
  regexScripts?: unknown
  regexScriptOwners?: unknown
  regexScriptPresetOwners?: unknown
}

/** Parsed `frontend-storage.json`: the per-character virtual localStorage table. */
interface FrontendStorageSlice {
  version: number
  frontendStorage?: unknown
}

/**
 * The assembled state plus the three parses it was built from.
 *
 * Each file keeps its own entry, so a write that only rewrites the small
 * state.json lets the next read reuse the parsed regex slice instead of
 * re-parsing 2.2 MB. `stale` marks an entry this instance just wrote past: the
 * light half no longer describes state.json and is always re-read, while the
 * slice entries still describe their own files. No fingerprint is ever taken
 * from a post-write stat — a concurrent writer landing between the two would
 * pin this instance's older state under fresh bytes.
 */
interface StateCacheEntry {
  stale: boolean
  state: TavernState
  /** Which slices the next write must (re)materialize (see slicesToMaterialize). */
  legacy: { regex: boolean; frontend: boolean }
  light: StateFileEntry<Record<string, unknown>>
  regex: StateFileEntry<RegexScriptsSlice>
  frontend: StateFileEntry<FrontendStorageSlice>
}

/**
 * One state read plus which slices the next write must (re)materialize.
 *
 * This is the write path's migration trigger: reads report the legacy table
 * from memory and never move it, so the layout change lands on the first write.
 */
interface StateSnapshot {
  state: TavernState
  legacy: { regex: boolean; frontend: boolean }
}

/** One cached character card plus the fingerprint it was parsed from. */
interface CharacterCacheEntry extends ChatFileFingerprint {
  file: CharacterFile
}

/** Process-local chat snapshot cache counters (tests and diagnostics). */
export interface ChatSnapshotCacheStats {
  /** Reads served from memory without stat-ing or parsing the file. */
  hits: number
  /** Reads that had to fall back to the file. */
  misses: number
  /** Entries currently held; never above MAX_CHAT_SNAPSHOT_CACHE_ENTRIES. */
  size: number
}

/**
 * Upper bound on cached chat snapshots (least recently used entries go first).
 *
 * `GET body` reads one chat per assistant row and a panel tab keeps one chat
 * open, so the live working set is a handful of chats; 64 covers many open
 * tabs and characters before the cache starts re-parsing. A parsed long
 * roleplay chat is megabytes in memory (the IR holds every message and swipe),
 * so an unbounded map would grow with every chat the user ever opened; 64 caps
 * the ceiling at "dozens of long chats" instead of the whole library.
 */
export const MAX_CHAT_SNAPSHOT_CACHE_ENTRIES = 64

/**
 * Upper bound on cached character cards (least recently used entries go first).
 *
 * A session re-reads one card on every event, and library/workbench scans walk
 * every card once. 32 keeps "the cards in play plus a scan" parsed while a card
 * with a large embedded book stays megabytes in memory, so the cache cannot
 * grow with the whole library.
 *
 * The bound is per store instance: the cache is process-local and is not shared
 * between instances. The plugin opens up to seven TavernStore instances on one
 * data root (runtime, preset-mount, compaction/curator, card-workbench/shared,
 * agent-tavern/anchor, agent-tavern/tools, agent-novel/tools), so the worst case
 * is 7 × 32 cards resident at once.
 */
export const MAX_CHARACTER_CACHE_ENTRIES = 32

/**
 * Reads per miss before giving up on a stable fingerprint. A writer replacing
 * the file between the two stats makes the read unverifiable; three attempts
 * absorb one rename race without turning a busy chat file into a retry loop.
 */
const CHAT_SNAPSHOT_READ_ATTEMPTS = 3

/** One stale-binding sweep: which ids left the table, and what remained. */
export interface SessionBindingPruneResult {
  /** Session ids this sweep dropped; empty when no observed row was in `remove`. */
  removed: string[]
  /** Bindings still present after the sweep (read back from the written state). */
  retained: number
}

export class ChatRevisionConflictError extends Error {
  readonly code = 'CHAT_REVISION_CONFLICT'

  constructor(
    readonly expectedRevision: string,
    readonly actualRevision?: string,
  ) {
    super('Chat changed in another tab. Reloaded the latest version; review it before retrying.')
    this.name = 'ChatRevisionConflictError'
  }
}

/**
 * Cross-bundle test for a chat revision (CAS) conflict.
 *
 * `instanceof` cannot answer this across bundles: every esbuild product inlines
 * its own copy of this module, so the class object that threw in one bundle is
 * not the class object another bundle compares against, and the same shared
 * store instance can fail the check in the bundle that did not open it. The
 * `code` string is the stable, serializable discriminator; it survives copies
 * and processes.
 */
export function isChatRevisionConflict(error: unknown): error is ChatRevisionConflictError {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'CHAT_REVISION_CONFLICT'
}

const DEFAULT_STATE: TavernState = {
  activeWorlds: [],
  sessionBindings: {},
  defaultArchitecture: 'agent-tavern',
  defaultContextMode: 'dsh-native',
  agentTavernPreloadAssets: false,
  agentTavernAllowGlobalWrites: false,
  frontendAutoOpen: false,
  cardScriptsAutoRun: false,
  frontendAllowExternalResources: false,
  gamesDisableResign: false,
  cardWorkbenchPresetEnabled: false,
  cardWorkbenchNativeAgentMode: false,
  agentNovelPresetEnabled: false,
  worldFollowsCharacter: true,
  disabledAutoWorlds: [],
  modelSelections: {},
  quickReplies: [],
  quickRepliesEnabled: true,
  characterFavorites: [],
  agentContextInjection: false,
  worldInfoSettings: structuredClone(DEFAULT_WORLD_INFO_SETTINGS),
  chats: {},
  regexScripts: [],
  scriptGlobals: {},
  characterVariables: {},
  frontendStorage: {},
  modsEnabled: false,
  mods: { enabled: {} },
  imSettings: structuredClone(DEFAULT_IM_SETTINGS),
  imPeers: {},
  imSenders: {},
  imOwners: {},
  imAccountOwners: {},
}

/**
 * File names at the data root. The two slices hold the tables state.json used
 * to carry; keeping them apart is what lets one small write stay small
 * (decisions/2026-11-01-tavern-state-asset-split).
 */
const STATE_FILE_NAME = 'state.json'
const REGEX_SLICE_FILE_NAME = 'regex-scripts.json'
const FRONTEND_SLICE_FILE_NAME = 'frontend-storage.json'

/** Slice payload version: a file from a future layout fails the read loudly. */
const STATE_SLICE_VERSION = 1

/** The three keys `regex-scripts.json` owns as one group. */
const REGEX_SLICE_KEYS = ['regexScripts', 'regexScriptOwners', 'regexScriptPresetOwners'] as const

/** characterVariables keeps only per-character plain objects; hand edits are tolerant. */
function normalizeCharacterVariables(value: unknown): Record<string, Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const result: Record<string, Record<string, unknown>> = {}
  for (const [character, tree] of Object.entries(value)) {
    if (typeof tree !== 'object' || tree === null || Array.isArray(tree)) continue
    const entries: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(tree)) entries[key] = entry
    if (Object.keys(entries).length > 0) result[character] = entries
  }
  return result
}

/** frontendStorage 只保留字符→字符串的表；手改 state.json 的容错。 */
function normalizeFrontendStorage(value: unknown): Record<string, Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const result: Record<string, Record<string, string>> = {}
  for (const [character, entries] of Object.entries(value)) {
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) continue
    const storage: Record<string, string> = {}
    for (const [key, entry] of Object.entries(entries)) {
      if (typeof entry === 'string') storage[key] = entry
    }
    if (Object.keys(storage).length > 0) result[character] = storage
  }
  return result
}

/** mods.enabled 只保留显式 true 的项（手改 state.json 的容错）。 */
function normalizeModEnables(value: unknown): Record<string, boolean> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const enabled = (value as { enabled?: unknown }).enabled
  if (typeof enabled !== 'object' || enabled === null || Array.isArray(enabled)) return {}
  const result: Record<string, boolean> = {}
  for (const [id, flag] of Object.entries(enabled)) {
    if (flag === true) result[id] = true
  }
  return result
}

/** POSIX env 变量名（提案 0016，对齐宿主 dsh-credentials 的 CredentialRef 风格）。
 *  PUT memory/embed 的前置校验复用同一模式（给出比 normalize 落空更可操作的
 *  报错文案），两处不得漂移。 */
export const MEMORY_EMBED_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/

/** 记忆 embed baseURL 规整：去首尾空白与尾部斜杠。normalizeMemoryEmbedding
 *  与 PUT memory/embed 的「三件套全空=清除」判定共用同一形状。 */
export function normalizeEmbedBaseURL(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

/**
 * 记忆 embed 设置读取容错（提案 0016 §配置面；提案 0017 扩 provider 判别）：
 * provider='local' 走本地形态（modelDir 非空、无 NUL、≤1024 字符）；缺省/
 * 'openai' 走远程形态——baseURL 必须是 http(s) URL、model 非空、apiKeyEnv 是
 * 合法 POSIX env 名或空串（免密）；数值字段夹取到合法区间。任何硬性字段缺失/
 * 非法 ⇒ 整体 undefined（手改 state.json 时功能安全回落纯词法）。本地形态只做
 * 形状校验不做磁盘校验（state 读取保持纯函数；目录实存校验在 PUT 路由做）。
 */
export function normalizeMemoryEmbedding(value: unknown): MemoryEmbeddingSettings | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.provider === 'local') return normalizeLocalMemoryEmbedding(record)
  if (record.provider !== undefined && record.provider !== '' && record.provider !== 'openai') return undefined
  const baseURL = typeof record.baseURL === 'string' ? normalizeEmbedBaseURL(record.baseURL) : ''
  const model = typeof record.model === 'string' ? record.model.trim().slice(0, 200) : ''
  const apiKeyEnv = typeof record.apiKeyEnv === 'string' ? record.apiKeyEnv.trim() : ''
  if (baseURL === '' || model === '' || !/^https?:\/\//.test(baseURL)) return undefined
  if (apiKeyEnv !== '' && !MEMORY_EMBED_ENV_NAME.test(apiKeyEnv)) return undefined
  const dims = clampOptionalInt(record.dims, 1, 8192)
  const batchSize = clampOptionalInt(record.batchSize, 1, 64)
  const timeoutMs = clampOptionalInt(record.timeoutMs, 200, 120000)
  return {
    baseURL,
    apiKeyEnv,
    model,
    ...(dims !== undefined ? { dims } : {}),
    ...(batchSize !== undefined ? { batchSize } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

function normalizeLocalMemoryEmbedding(record: Record<string, unknown>): MemoryEmbeddingLocalSettings | undefined {
  const modelDir = typeof record.modelDir === 'string' ? record.modelDir.trim() : ''
  if (modelDir === '' || modelDir.length > 1024 || modelDir.includes('\0')) return undefined
  const dims = clampOptionalInt(record.dims, 1, 8192)
  const batchSize = clampOptionalInt(record.batchSize, 1, 64)
  const precision = LOCAL_EMBED_PRECISIONS.includes(record.precision as LocalEmbedPrecision)
    ? record.precision as LocalEmbedPrecision
    : undefined
  return {
    provider: 'local',
    modelDir,
    ...(record.pooling === 'cls' || record.pooling === 'mean' ? { pooling: record.pooling } : {}),
    ...(precision !== undefined ? { precision } : {}),
    ...(dims !== undefined ? { dims } : {}),
    ...(batchSize !== undefined ? { batchSize } : {}),
  }
}

function clampOptionalInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(min, Math.min(max, Math.round(value)))
}

/** Runtime check for a caller-supplied retry delay; a bad value must not fall back to 0. */
function chatWriteDelayMs(delayMs: (attempt: number) => number, attempt: number): number {
  const delay = delayMs(attempt)
  if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) {
    throw new Error(`withChat delayMs(${attempt}) must be a finite non-negative number; received ${String(delay)}`)
  }
  return delay
}

export class TavernStore {
  private readonly chatMutationTail = new MutationTail()
  private readonly stateMutationTail = new MutationTail()
  /** Parsed chat logs keyed by chat file absolute path; see getChatSnapshot. */
  private readonly chatSnapshotCache = new Map<string, ChatSnapshotCacheEntry>()
  private chatSnapshotCacheHits = 0
  private chatSnapshotCacheMisses = 0
  /**
   * Parsed character cards keyed by card file absolute path; see getCharacter.
   * Every entry is deep-frozen and shared by all callers.
   */
  private readonly characterCache = new Map<string, CharacterCacheEntry>()
  /**
   * Last assembled state (state.json + its two slices); see readStateSnapshot.
   * The entry is deep-frozen and shared: callers must treat the state they
   * receive as read-only, and mutation throws.
   */
  private stateCache: StateCacheEntry | undefined

  private constructor(private readonly root: string) {}

  static async open(root: string): Promise<TavernStore> {
    for (const dir of ['characters', 'worlds', 'presets', 'chats', 'personas', 'groups', 'personas/avatars']) {
      await fs.mkdir(path.join(root, dir), { recursive: true })
    }
    return new TavernStore(root)
  }

  /** Absolute data root of this store instance (process-local cache namespace). */
  get rootPath(): string {
    return this.root
  }

  /* ---------------------------- 变更水位 ---------------------------- */

  /**
   * 资产变更水位：characters/worlds/presets/personas(+avatars)/groups 的目录项
   * 名、size 与 mtimeMs 的 sha256 摘要。写卡 Agent 等后台路径直接落盘、没有
   * 推送通道，客户端面板靠轮询这个水位感知变化并重取 bootstrap；摘要只读目录
   * 元数据而不是文件内容，保证按秒级轮询足够便宜。chats/ 有各自的 CAS revision、
   * state.json 由面板写路径自行刷新，都不参与。
   */
  async storeRevision(): Promise<string> {
    const hash = createHash('sha256')
    for (const dir of ['characters', 'worlds', 'presets', 'personas', 'personas/avatars', 'groups']) {
      hash.update(`${dir}\n`)
      for (const name of (await this.listDir(dir)).sort()) {
        const stat = await fs.stat(path.join(this.root, dir, name)).catch(() => undefined)
        hash.update(`${name}\u0000${stat === undefined ? 'missing' : `${stat.size}\u0000${stat.mtimeMs}`}\n`)
      }
    }
    return hash.digest('base64url')
  }

  /* ------------------------------ 角色 ------------------------------ */

  /** 导入角色卡：PNG/CHARX 原字节落盘保留资源；JSON 对象序列化落盘。重名覆盖。
   *  卡内嵌角色书自动物化为世界书文件并写回 extensions.world 链接（对齐 ST 导入语义）。
   *  卡内嵌 regex_scripts 物化为全局脚本（按 scriptName 合并）。 */
  async importCharacter(source: Uint8Array | object): Promise<{ fileName: string; card: CharacterCardIR; importedWorld?: string; importedRegex: number }> {
    let bytes: Uint8Array
    let kind: 'png' | 'json' | 'charx'
    let card: CharacterCardIR
    let charxAssets: Array<{ path: string; data: Uint8Array }> | undefined
    if (source instanceof Uint8Array) {
      if (source[0] === 0x89 && source[1] === 0x50) {
        bytes = source
        kind = 'png'
        card = decodeCharacterCard(bytes)
      } else if (source[0] === 0x50 && source[1] === 0x4b) {
        bytes = source
        kind = 'charx'
        const decoded = decodeCharx(bytes)
        card = decoded.card
        charxAssets = decoded.assetPaths.map((assetPath) => ({ path: assetPath, data: decodeCharxAsset(bytes, assetPath) }))
      } else {
        card = decodeCharacterCard(JSON.parse(Buffer.from(source).toString('utf8')))
        bytes = jsonBytes(encodeCharacterCardJson(card))
        kind = 'json'
      }
    } else {
      card = decodeCharacterCard(source)
      bytes = jsonBytes(encodeCharacterCardJson(card))
      kind = 'json'
    }
    // A sanitised stem already owned by a different display name would be silently
    // overwritten; imports keep rewriting, but only onto their own card.
    const stem = safeFileName(card.data.name)
    await this.assertStemFree(stem, card.data.name, 'character name', async (target) =>
      (await this.getCharacter(target))?.card.data.name)
    const importedWorld = await this.materializeEmbeddedBook(card)
    const importedRegex = await this.importEmbeddedRegex(card)
    if (importedWorld !== undefined) {
      // 链接写回了卡数据，容器需重编码以携带新 extensions.world（图像等资源经模板/资产保留）
      bytes = kind === 'png'
        ? encodeCharacterCardPng(card, bytes)
        : kind === 'charx'
          ? encodeCharx(card, charxAssets!)
          : jsonBytes(encodeCharacterCardJson(card))
    }
    const fileName = `${stem}.${kind}`
    await this.writeAtomic(path.join(this.root, 'characters', fileName), bytes)
    await Promise.all((['png', 'json', 'charx'] as const)
      .filter((other) => other !== kind)
      .map((other) => fs.rm(path.join(this.root, 'characters', `${stem}.${other}`), { force: true })))
    // Card reads are cached by path+fingerprint. The fingerprint already covers
    // external rewrites, but a same-size in-place write in the same millisecond
    // can match it; card writes are low-frequency, so clearing beats precise
    // eviction (same reasoning as the chat snapshot cache).
    this.characterCache.clear()
    return { fileName, card, importedWorld, importedRegex }
  }

  /**
   * 卡内嵌角色书 → worlds/ 下的世界书文件（重名覆盖，导入以卡内嵌书为准），
   * 并把 extensions.world 链接写回卡数据。返回物化的世界书名；无内嵌书时为 undefined。
   * 命名：已有链接名 > 内嵌书自身名 > 角色名。
   */
  private async materializeEmbeddedBook(card: CharacterCardIR): Promise<string | undefined> {
    const book = card.data.characterBook
    if (!book) return undefined
    const rawLinked = card.data.extensions['world']
    const linkedName = typeof rawLinked === 'string' ? rawLinked.trim() : ''
    const bookName = linkedName !== ''
      ? linkedName
      : (typeof book.name === 'string' && book.name.trim() !== '' ? book.name.trim() : card.data.name)
    await this.putWorld({ ...parseCharacterBook(book), name: bookName })
    if (linkedName === '') {
      card.data.extensions = { ...card.data.extensions, world: bookName }
    }
    return bookName
  }

  /**
   * 卡内嵌 regex_scripts 物化为全局脚本并登记归属；脚本格式非法时整体跳过，
   * 不阻断角色导入。归属让同一份全局脚本只在所属角色卡的会话里生效。
   * 同名脚本若已归属另一张卡/预设，则为本卡另建一条（不顶掉别人的脚本）。
   */
  private async importEmbeddedRegex(card: CharacterCardIR): Promise<number> {
    const embedded = card.data.extensions['regex_scripts']
    if (embedded === undefined || embedded === null) return 0
    try {
      const imported = parseRegexScripts(embedded)
      if (imported.length === 0) return 0
      await this.updateState((current) => {
        const result = applySourceRegexScripts(
          current.regexScripts,
          current.regexScriptOwners,
          current.regexScriptPresetOwners,
          { kind: 'character', name: card.data.name },
          imported,
          { claimUnownedByName: false, replaceExisting: true },
        )
        return {
          regexScripts: result.scripts,
          regexScriptOwners: pruneRegexScriptOwners(result.cardOwners, result.scripts) ?? {},
          ...(result.presetOwners !== undefined
            ? { regexScriptPresetOwners: pruneRegexScriptOwners(result.presetOwners, result.scripts) }
            : {}),
        }
      })
      return imported.length
    } catch {
      return 0
    }
  }

  /**
   * 预设扩展袋里的 regex_scripts 物化为全局脚本并登记预设归属；非法脚本整批跳过。
   * 同名跨来源同样各持一条，避免与角色卡脚本互相占用同一个开关。
   */
  private async importEmbeddedPresetRegex(preset: Record<string, unknown>, presetName: string): Promise<number> {
    const embedded = presetExtensions(preset)['regex_scripts']
    if (embedded === undefined || embedded === null) return 0
    try {
      const imported = parseRegexScripts(embedded)
      if (imported.length === 0) return 0
      await this.updateState((current) => {
        const result = applySourceRegexScripts(
          current.regexScripts,
          current.regexScriptOwners,
          current.regexScriptPresetOwners,
          { kind: 'preset', name: presetName },
          imported,
          { claimUnownedByName: false, replaceExisting: true },
        )
        return {
          regexScripts: result.scripts,
          ...(result.presetOwners !== undefined
            ? { regexScriptPresetOwners: pruneRegexScriptOwners(result.presetOwners, result.scripts) }
            : {}),
          ...(current.regexScriptOwners !== undefined || Object.keys(result.cardOwners).length > 0
            ? { regexScriptOwners: pruneRegexScriptOwners(result.cardOwners, result.scripts) ?? {} }
            : {}),
        }
      })
      return imported.length
    } catch {
      return 0
    }
  }

  /** 导出角色卡 PNG（带模板图）；无图像模板时导出 JSON。 */
  async exportCharacter(name: string, template?: Uint8Array): Promise<Uint8Array> {
    const file = await this.getCharacter(name)
    if (file === undefined) throw new Error(`character '${name}' not found`)
    if (file.kind === 'png') {
      const bytes = await fs.readFile(path.join(this.root, 'characters', file.fileName))
      if (template === undefined) return bytes
      return encodeCharacterCardPng(file.card, bytes)
    }
    if (file.kind === 'charx' && template === undefined) {
      return new Uint8Array(await fs.readFile(path.join(this.root, 'characters', file.fileName)))
    }
    if (template !== undefined) return encodeCharacterCardPng(file.card, template)
    return new Uint8Array(Buffer.from(JSON.stringify(encodeCharacterCardJson(file.card), null, 2), 'utf8'))
  }

  /**
   * 保存已编辑的角色卡，并尽量保留原始容器：PNG 继续写回原图的 chunks，
   * CHARX 继续保留 zip 内全部资源；名称变更时同步迁移文件名。
   */
  async updateCharacter(name: string, source: object): Promise<CharacterFile> {
    const current = await this.getCharacter(name)
    if (current === undefined) throw new Error(`character '${name}' not found`)
    const incomingData = (source as { data?: unknown }).data
    const card = typeof incomingData === 'object' && incomingData !== null && !Array.isArray(incomingData)
      && Object.prototype.hasOwnProperty.call(incomingData, 'firstMes')
      ? {
          ...current.card,
          spec: (source as { spec?: CharacterCardIR['spec'] }).spec ?? current.card.spec,
          specVersion: typeof (source as { specVersion?: unknown }).specVersion === 'string'
            ? (source as { specVersion: string }).specVersion
            : current.card.specVersion,
          data: { ...current.card.data, ...(incomingData as Partial<CharacterCardIR['data']>) },
          raw: structuredClone(current.card.raw),
        }
      : decodeCharacterCard(source)
    if (typeof card.data.name !== 'string' || card.data.name.trim() === '') {
      throw new Error('character name cannot be empty')
    }
    const nextStem = safeFileName(card.data.name)
    const currentStem = safeFileName(name)
    // Compare against the display name STORED in the card, not the on-disk stem:
    // the panel addresses a card by its stem and echoes the display name back
    // verbatim, so `Re:Zero` (stored as `Re_Zero.png`) would otherwise look like
    // a rename on every save and become unsavable. A real title change still has
    // to be injective — the stem comparison alone would miss names differing past
    // the 120-character cut.
    if (card.data.name !== current.card.data.name) assertNewFileName(card.data.name, 'character name')
    const collision = await this.getCharacter(card.data.name)
    if (collision !== undefined && nextStem !== currentStem) {
      throw new Error(`character '${card.data.name}' already exists`)
    }
    let bytes: Uint8Array
    let kind: 'png' | 'charx' | 'json' = current.kind
    const original = new Uint8Array(await fs.readFile(path.join(this.root, 'characters', current.fileName)))
    if (current.kind === 'png') {
      bytes = encodeCharacterCardPng(card, original)
    } else if (current.kind === 'charx') {
      const decoded = decodeCharx(original)
      bytes = encodeCharx(card, decoded.assetPaths.map((assetPath) => ({ path: assetPath, data: decodeCharxAsset(original, assetPath) })))
    } else {
      bytes = jsonBytes(encodeCharacterCardJson(card))
    }
    await this.writeAtomic(path.join(this.root, 'characters', `${nextStem}.${kind}`), bytes)
    if (currentStem !== nextStem || current.kind !== kind) {
      await fs.rm(path.join(this.root, 'characters', current.fileName), { force: true })
    }
    if (currentStem !== nextStem) {
      try {
        await fs.access(path.join(this.root, 'chats', nextStem))
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
        try {
          await fs.rename(path.join(this.root, 'chats', currentStem), path.join(this.root, 'chats', nextStem))
        } catch (renameCause) {
          if ((renameCause as NodeJS.ErrnoException).code !== 'ENOENT') throw renameCause
        }
      }
      // Chat files moved to a new directory: cached keys are paths, so drop
      // entries on both sides (the target may alias a previous character).
      this.invalidateChatSnapshotDir(path.join(this.root, 'chats', currentStem))
      this.invalidateChatSnapshotDir(path.join(this.root, 'chats', nextStem))
    }
    for (const other of (['png', 'json', 'charx'] as const).filter((other) => other !== kind)) {
      await fs.rm(path.join(this.root, 'characters', `${nextStem}.${other}`), { force: true })
    }
    // The card file was just rewritten (possibly renamed): every cached parse is
    // stale from this store's point of view. Cleared before the reload below so
    // the returned card comes from the bytes on disk.
    this.characterCache.clear()
    const saved = await this.getCharacter(card.data.name)
    if (saved === undefined) throw new Error(`character '${card.data.name}' could not be reloaded`)
    if (card.data.name !== name) {
      // 卡级 regex 归属跟着卡名走：不改写会让脚本在改名后对所有会话自动停用。
      await this.updateState((state) => {
        if (state.regexScriptOwners === undefined) return {}
        return {
          regexScriptOwners: Object.fromEntries(Object.entries(state.regexScriptOwners)
            .map(([id, owner]) => [id, owner === name ? card.data.name : owner])),
        }
      })
    }
    return saved
  }

  async listCharacters(): Promise<string[]> {
    const files = await this.listDir('characters')
    return [...new Set(files
      .filter((f) => /\.(png|json|charx)$/.test(f))
      .map((f) => f.replace(/\.(png|json|charx)$/, '')))]
      .sort()
  }

  /**
   * Reads one character card; png → charx → json, first present file wins.
   *
   * The result is shared and deep-frozen: callers must treat it as read-only;
   * mutation throws. Parses are cached per file and validated by the same
   * size+mtimeMs+ctimeMs+ino fingerprint the chat snapshot cache uses, so an
   * external rewrite is detected by the stat alone; every card write inside
   * this store additionally clears the cache. Return type and probe order are
   * unchanged.
   */
  async getCharacter(name: string): Promise<CharacterFile | undefined> {
    for (const kind of ['png', 'charx', 'json'] as const) {
      const fileName = `${safeFileName(name)}.${kind}`
      const file = path.join(this.root, 'characters', fileName)
      const cached = this.characterCache.get(file)
      if (cached !== undefined) {
        const current = await statChatFile(file)
        if (current !== undefined && sameChatFingerprint(cached, current)) {
          // Re-insert to move the entry to the Map's most-recently-used end.
          this.characterCache.delete(file)
          this.characterCache.set(file, cached)
          return cached.file
        }
        this.characterCache.delete(file)
      }
      const read = await readChatFile(file)
      if (read === undefined) continue
      const bytes = read.bytes
      const card = kind === 'png'
        ? decodeCharacterCard(bytes)
        : kind === 'charx'
          ? decodeCharx(bytes).card
          : decodeCharacterCard(JSON.parse(Buffer.from(bytes).toString('utf8')))
      const found = deepFreeze({ fileName, kind, card })
      // A read whose bytes could not be pinned to one fingerprint is served but
      // not cached, matching getChatSnapshot.
      if (read.fingerprint !== undefined) this.cacheCharacter(file, read.fingerprint, found)
      return found
    }
    return undefined
  }

  async deleteCharacter(name: string): Promise<boolean> {
    let deleted = false
    for (const kind of ['png', 'json', 'charx'] as const) {
      const file = path.join(this.root, 'characters', `${safeFileName(name)}.${kind}`)
      try {
        await fs.unlink(file)
        deleted = true
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
      }
    }
    // A deleted file must never be served from memory; clearing all entries is
    // cheaper to keep correct than tracking which paths were unlinked.
    this.characterCache.clear()
    // 对齐 ST 语义：删角色连同其聊天记录（chats/<name>/ 一并移除）。
    if (deleted) {
      const chatDir = path.join(this.root, 'chats', safeFileName(name))
      await fs.rm(chatDir, { recursive: true, force: true })
      this.invalidateChatSnapshotDir(chatDir)
      // 卡级 regex 由卡文件派生：卡删除后物化副本必须一起走，否则同名新卡导入
      // 时会接管这些旧脚本（旧版本只删卡文件，脚本在 state 里留着复活）。
      await this.updateState((current) => {
        const owned = new Set(Object.entries(current.regexScriptOwners ?? {})
          .filter(([, owner]) => owner === name)
          .map(([id]) => id))
        return owned.size === 0 ? {} : dropRegexScriptsById(current, owned)
      })
    }
    return deleted
  }

  /* ----------------------------- 世界书 ----------------------------- */

  async putWorld(book: WorldBookIR): Promise<void> {
    const stem = safeFileName(book.name)
    await this.assertStemFree(stem, book.name, 'world name', (target) =>
      this.recordedJsonName(path.join(this.root, 'worlds', `${target}.json`)))
    await this.writeAtomic(
      path.join(this.root, 'worlds', `${stem}.json`),
      jsonBytes(serializeWorldInfoFile(book)),
    )
  }

  /** 导入 ST 世界书文件对象。 */
  async importWorldFile(name: string, obj: Record<string, unknown>): Promise<WorldBookIR> {
    const ir = parseWorldInfoFile(name, obj)
    await this.putWorld(ir)
    return ir
  }

  async listWorlds(): Promise<string[]> {
    const files = await this.listDir('worlds')
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort()
  }

  /**
   * Metadata-only listing for cheap change detection: world name, byte size and
   * mtime, without parsing the JSON body. A file deleted between readdir and
   * stat is skipped; callers keep listWorlds() as the authoritative name list.
   */
  async worldFileFingerprints(): Promise<Array<{ name: string; size: number; mtimeMs: number }>> {
    const fingerprints: Array<{ name: string; size: number; mtimeMs: number }> = []
    for (const file of await this.listDir('worlds')) {
      if (!file.endsWith('.json')) continue
      const stat = await fs.stat(path.join(this.root, 'worlds', file)).catch(() => undefined)
      if (stat === undefined) continue
      fingerprints.push({ name: file.replace(/\.json$/, ''), size: stat.size, mtimeMs: stat.mtimeMs })
    }
    return fingerprints.sort((left, right) => left.name.localeCompare(right.name))
  }

  async getWorld(name: string): Promise<WorldBookIR | undefined> {
    const bytes = await this.tryRead(path.join(this.root, 'worlds', `${safeFileName(name)}.json`))
    if (bytes === undefined) return undefined
    return parseWorldInfoFile(name, JSON.parse(Buffer.from(bytes).toString('utf8')))
  }

  async exportWorld(name: string): Promise<Uint8Array> {
    const book = await this.getWorld(name)
    if (book === undefined) throw new Error(`world '${name}' not found`)
    return jsonBytes(serializeWorldInfoFile(book))
  }

  async deleteWorld(name: string): Promise<void> {
    await fs.rm(path.join(this.root, 'worlds', `${safeFileName(name)}.json`), { force: true })
  }

  /* ------------------------------ 聊天 ------------------------------ */

  async createChat(characterName: string, header: ChatLogIR['header'], messages: ChatLogIR['messages'] = []): Promise<string> {
    return this.mutateChat(async () => {
      const dir = path.join(this.root, 'chats', safeFileName(characterName))
      await fs.mkdir(dir, { recursive: true })
      const id = `${timestamp()}.jsonl`
      const file = path.join(dir, id)
      await this.writeAtomic(file, chatBytes({ header, messages }))
      // A fresh id normally has no entry, but ids are timestamp strings: reuse
      // after an external delete must not resurrect the old parse.
      this.invalidateChatSnapshot(file)
      return id
    })
  }

  async saveChat(characterName: string, chatId: string, log: ChatLogIR, expectedRevision?: string): Promise<string> {
    return this.mutateChat(async () => {
      const dir = path.join(this.root, 'chats', safeFileName(characterName))
      const file = path.join(dir, safeChatFileName(chatId))
      await this.assertChatRevision(file, expectedRevision)
      const bytes = chatBytes(log)
      await this.writeAtomic(file, bytes)
      // Explicit invalidation, not fingerprint detection: a same-length write in
      // the same millisecond can leave size+mtime identical (ino only helps on
      // filesystems that report one).
      this.invalidateChatSnapshot(file)
      return chatRevision(bytes)
    })
  }

  /**
   * Read-modify-write one chat under CAS.
   *
   * Each attempt re-reads the latest snapshot and re-applies `mutate` to a
   * `structuredClone`, so a failed save — including a conflict that exhausts
   * the retries — never changes the store's cached parse. Only CAS conflicts
   * retry; a mutation error or any other save failure propagates on the first
   * attempt. The store does not emit `chat-saved`; callers own their events.
   */
  async withChat(
    characterName: string,
    chatId: string,
    mutate: (chat: ChatLogIR) => void,
    options: ChatWriteOptions,
  ): Promise<ChatWriteResult> {
    const attempts = options.attempts
    if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts <= 0) {
      throw new Error(`withChat attempts must be a positive safe integer; received ${String(attempts)}`)
    }
    const firstDelay = chatWriteDelayMs(options.delayMs, 0)
    let lastConflict: ChatRevisionConflictError | undefined
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const snapshot = await this.getChatSnapshot(characterName, chatId)
      if (snapshot === undefined) {
        throw new Error(`chat '${chatId}' of character '${characterName}' not found; withChat requires a persisted chat snapshot`)
      }
      const clone = structuredClone(snapshot.chat)
      mutate(clone)
      try {
        const revision = await this.saveChat(characterName, chatId, clone, snapshot.revision)
        return { chat: clone, revision }
      } catch (error) {
        if (!isChatRevisionConflict(error)) throw error
        lastConflict = error
      }
      if (attempt + 1 < attempts) {
        const delay = attempt === 0 ? firstDelay : chatWriteDelayMs(options.delayMs, attempt)
        await new Promise<void>((resolve) => setTimeout(resolve, delay))
      }
    }
    if (lastConflict === undefined) {
      throw new Error(`withChat exhausted ${attempts} attempt(s) without recording a revision conflict`)
    }
    throw lastConflict
  }

  async getChat(characterName: string, chatId: string): Promise<ChatLogIR | undefined> {
    return (await this.getChatSnapshot(characterName, chatId))?.chat
  }

  /**
   * Reads one chat with its CAS revision.
   *
   * `GET body` asks for the same chat once per assistant row and the panel
   * re-requests it on every poll: re-reading the JSONL and re-parsing every
   * line makes one panel render O(n^2) over the chat. The parse is cached per
   * chat file and validated by a size+mtimeMs+ino fingerprint; any mismatch
   * (external rewrite, or a write path that skipped invalidation) falls back to
   * a fresh parse and replaces the entry.
   *
   * The returned snapshot is caller-owned: the cached parse is never handed
   * out, so a caller that mutates `chat` before saveChat cannot corrupt it.
   * Return type, revision value and error behaviour (unreadable/corrupt files
   * still throw, a missing file still yields undefined) are unchanged.
   */
  async getChatSnapshot(characterName: string, chatId: string): Promise<ChatSnapshot | undefined> {
    const file = path.join(this.root, 'chats', safeFileName(characterName), safeChatFileName(chatId))
    const cached = this.chatSnapshotCache.get(file)
    if (cached !== undefined) {
      const current = await statChatFile(file)
      if (current !== undefined && sameChatFingerprint(cached, current)) {
        this.chatSnapshotCacheHits += 1
        // Re-insert to move the entry to the Map's most-recently-used end.
        this.chatSnapshotCache.delete(file)
        this.chatSnapshotCache.set(file, cached)
        return cloneChatSnapshot(cached.snapshot)
      }
      this.chatSnapshotCache.delete(file)
    }
    this.chatSnapshotCacheMisses += 1
    const read = await readChatFile(file)
    if (read === undefined) return undefined
    const snapshot: ChatSnapshot = {
      chat: parseChatLog(Buffer.from(read.bytes).toString('utf8')),
      revision: chatRevision(read.bytes),
    }
    // Store a copy so the object returned below stays caller-owned.
    if (read.fingerprint !== undefined) this.cacheChatSnapshot(file, read.fingerprint, cloneChatSnapshot(snapshot))
    return snapshot
  }

  /** Process-local chat snapshot cache counters (tests, diagnostics). */
  chatSnapshotCacheStats(): ChatSnapshotCacheStats {
    return {
      hits: this.chatSnapshotCacheHits,
      misses: this.chatSnapshotCacheMisses,
      size: this.chatSnapshotCache.size,
    }
  }

  async listChats(characterName: string): Promise<string[]> {
    const dir = path.join(this.root, 'chats', safeFileName(characterName))
    try {
      const files = await fs.readdir(dir)
      return files.filter((f) => f.endsWith('.jsonl')).sort()
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw cause
    }
  }

  async renameChat(characterName: string, chatId: string, nextChatId: string, expectedRevision?: string): Promise<void> {
    await this.mutateChat(async () => {
      const dir = path.join(this.root, 'chats', safeFileName(characterName))
      const source = path.join(dir, safeChatFileName(chatId))
      const target = path.join(dir, safeChatFileName(nextChatId))
      await this.assertChatRevision(source, expectedRevision)
      if (source === target) return
      if (await this.tryRead(target)) throw new Error(`chat '${nextChatId}' already exists`)
      await fs.rename(source, target)
      // The parse moved with the file; keys are paths, so both sides change.
      this.invalidateChatSnapshot(source)
      this.invalidateChatSnapshot(target)
      // Session overlays follow the chat file; drop any stale target first because
      // Windows rename refuses an existing destination.
      await this.moveChatOverlay(this.chatWorldsFile(characterName, chatId), this.chatWorldsFile(characterName, nextChatId))
      await this.moveChatOverlay(this.chatScriptsFile(characterName, chatId), this.chatScriptsFile(characterName, nextChatId))
    })
  }

  async deleteChat(characterName: string, chatId: string, expectedRevision?: string): Promise<boolean> {
    return this.mutateChat(async () => {
      const file = path.join(this.root, 'chats', safeFileName(characterName), safeChatFileName(chatId))
      try {
        await this.assertChatRevision(file, expectedRevision)
        await fs.unlink(file)
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw cause
      } finally {
        // Runs on success, on a missing file and on a rejected revision: any of
        // these may have left a cached parse for a file that is no longer there.
        this.invalidateChatSnapshot(file)
      }
      // Inside the mutation queue so a concurrent put cannot recreate an orphan
      // overlay after the chat file is gone.
      await fs.rm(this.chatWorldsFile(characterName, chatId), { force: true })
      await fs.rm(this.chatScriptsFile(characterName, chatId), { force: true })
      return true
    })
  }

  /* ---------------------- 会话级世界书副本 ---------------------- */

  /**
   * Session world-book overlay (2026-10-21): card scripts write through
   * `lorebook.put` into a copy owned by one chat. `worlds/<name>.json` and the
   * card's embedded `character_book` stay read-only. Layout:
   * `chats/<character>/<chat>.jsonl.worlds.json`; `listChats` only collects
   * `.jsonl` entries so the copy never shows up as a chat.
   */
  async getChatWorld(characterName: string, chatId: string, worldName: string): Promise<WorldBookIR | undefined> {
    const file = this.chatWorldsFile(characterName, chatId)
    const bytes = await this.tryRead(file)
    if (bytes === undefined) return undefined
    const stored = parseChatWorldsFile(file, bytes).worlds[worldName]
    return stored === undefined ? undefined : structuredClone(stored)
  }

  async putChatWorld(characterName: string, chatId: string, book: WorldBookIR): Promise<void> {
    if (typeof book.name !== 'string' || book.name.trim() === '') {
      throw new Error('putChatWorld requires a world book name')
    }
    await this.mutateChat(async () => {
      const file = this.chatWorldsFile(characterName, chatId)
      const current = await this.readChatWorlds(file)
      current.worlds[book.name] = structuredClone(book)
      await this.writeAtomic(file, jsonBytes({ version: 1, worlds: current.worlds }))
    })
  }

  async deleteChatWorld(characterName: string, chatId: string, worldName: string): Promise<boolean> {
    return this.mutateChat(async () => {
      const file = this.chatWorldsFile(characterName, chatId)
      const bytes = await this.tryRead(file)
      if (bytes === undefined) return false
      const current = parseChatWorldsFile(file, bytes)
      if (!Object.prototype.hasOwnProperty.call(current.worlds, worldName)) return false
      delete current.worlds[worldName]
      if (Object.keys(current.worlds).length === 0) await fs.rm(file, { force: true })
      else await this.writeAtomic(file, jsonBytes({ version: 1, worlds: current.worlds }))
      return true
    })
  }

  async listChatWorlds(characterName: string, chatId: string): Promise<string[]> {
    const file = this.chatWorldsFile(characterName, chatId)
    const bytes = await this.tryRead(file)
    if (bytes === undefined) return []
    return Object.keys(parseChatWorldsFile(file, bytes).worlds).sort()
  }

  /* ---------------------- 会话级脚本树副本 ---------------------- */

  /**
   * Session script-tree overlay (2026-10-21): GM panels persist Zod source edits
   * through `scripts.put` into a copy owned by one chat. The card's
   * `extensions.tavern_helper.scripts` and the character card file stay
   * read-only. Layout: `chats/<character>/<chat>.jsonl.scripts.json`; node
   * shapes pass through untouched (`type`, `id`, `name`, `content`, `enabled`,
   * `info`, `button`, unknown fields).
   */
  async getChatScripts(characterName: string, chatId: string): Promise<unknown[] | undefined> {
    const overlay = await this.getChatJsrOverlay(characterName, chatId)
    if (overlay === undefined) return undefined
    return structuredClone(overlay.trees?.character ?? overlay.scriptTrees)
  }

  async putChatScripts(characterName: string, chatId: string, scriptTrees: unknown[]): Promise<void> {
    if (!Array.isArray(scriptTrees)) throw new Error('putChatScripts requires an array of script nodes')
    scriptTrees.forEach((node, index) => {
      if (!isPlainRecord(node)) throw new Error(`putChatScripts node ${index} must be an object`)
    })
    await this.putChatJsrOverlay(characterName, chatId, (current) => ({
      version: 1,
      scriptTrees: structuredClone(scriptTrees),
      trees: { ...(current?.trees ?? {}), character: structuredClone(scriptTrees) },
      ...(current?.scriptVariables === undefined ? {} : { scriptVariables: current.scriptVariables }),
      ...(current?.presets === undefined ? {} : { presets: current.presets }),
      ...(current?.personas === undefined ? {} : { personas: current.personas }),
      ...(current?.regexScripts === undefined ? {} : { regexScripts: current.regexScripts }),
    }))
  }

  /**
   * Session JSR overlay (2026-10-23): one per-chat file owns every JSR write
   * that must not touch base assets — the character/preset/global script trees,
   * script-container variables, and session-scoped preset/persona copies. The
   * legacy `scriptTrees` key stays the character tree so older builds keep
   * reading the same file.
   */
  async getChatJsrOverlay(characterName: string, chatId: string): Promise<ChatScriptsFile | undefined> {
    const file = this.chatScriptsFile(characterName, chatId)
    const bytes = await this.tryRead(file)
    if (bytes === undefined) return undefined
    return structuredClone(parseChatScriptsFile(file, bytes))
  }

  async putChatJsrOverlay(
    characterName: string,
    chatId: string,
    update: (current: ChatScriptsFile | undefined) => ChatScriptsFile,
  ): Promise<ChatScriptsFile> {
    return this.mutateChat(async () => {
      const file = this.chatScriptsFile(characterName, chatId)
      const bytes = await this.tryRead(file)
      const current = bytes === undefined ? undefined : parseChatScriptsFile(file, bytes)
      const next = update(current)
      validateJsrOverlay(next, file)
      await this.writeAtomic(file, jsonBytes(next))
      return structuredClone(next)
    })
  }

  async deleteChatScripts(characterName: string, chatId: string): Promise<boolean> {
    return this.mutateChat(async () => {
      const file = this.chatScriptsFile(characterName, chatId)
      if (await this.tryRead(file) === undefined) return false
      await fs.rm(file, { force: true })
      return true
    })
  }

  async hasChatScripts(characterName: string, chatId: string): Promise<boolean> {
    return await this.tryRead(this.chatScriptsFile(characterName, chatId)) !== undefined
  }

  /* ------------------------------ 群组 ------------------------------ */

  async putGroup(group: GroupIR): Promise<void> {
    const stem = safeFileName(group.name)
    await this.assertStemFree(stem, group.name, 'group name', (target) =>
      this.recordedJsonName(path.join(this.root, 'groups', `${target}.json`)))
    await this.writeAtomic(
      path.join(this.root, 'groups', `${stem}.json`),
      jsonBytes(serializeGroupFile(group)),
    )
  }

  async getGroup(name: string): Promise<GroupIR | undefined> {
    const bytes = await this.tryRead(path.join(this.root, 'groups', `${safeFileName(name)}.json`))
    if (bytes === undefined) return undefined
    return parseGroupFile(JSON.parse(Buffer.from(bytes).toString('utf8')), name)
  }

  async listGroups(): Promise<string[]> {
    const files = await this.listDir('groups')
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort()
  }

  async deleteGroup(name: string): Promise<void> {
    await fs.rm(path.join(this.root, 'groups', `${safeFileName(name)}.json`), { force: true })
  }

  /* ------------------------------ 预设 ------------------------------ */

  /** 预设按原样 JSON 存取（含采样参数与 prompts/prompt_order 全量）。 */
  async putPreset(name: string, preset: Record<string, unknown>): Promise<void> {
    const stem = safeFileName(name)
    await this.assertStemFree(stem, name, 'preset name', (target) =>
      this.recordedJsonName(path.join(this.root, 'presets', `${target}.json`)))
    await this.writeAtomic(path.join(this.root, 'presets', `${stem}.json`), jsonBytes(preset))
  }

  /**
   * 导入预设：原样落盘后把 `extensions.regex_scripts`（ST preset-scoped regex
   * 的落盘位置）物化为全局脚本，按 scriptName 合并；脚本格式非法时整批跳过，
   * 不阻断预设导入（与角色卡内嵌脚本同语义）。
   */
  async importPreset(name: string, preset: Record<string, unknown>): Promise<{ importedRegex: number }> {
    await this.putPreset(name, preset)
    return { importedRegex: await this.importEmbeddedPresetRegex(preset, name) }
  }

  async getPreset(name: string): Promise<Record<string, unknown> | undefined> {
    const bytes = await this.tryRead(path.join(this.root, 'presets', `${safeFileName(name)}.json`))
    if (bytes === undefined) return undefined
    return JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>
  }

  async exportPreset(name: string): Promise<Uint8Array> {
    const preset = await this.getPreset(name)
    if (preset === undefined) throw new Error(`preset '${name}' not found`)
    return jsonBytes(preset)
  }

  async listPresets(): Promise<string[]> {
    const files = await this.listDir('presets')
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort()
  }

  async deletePreset(name: string): Promise<void> {
    await this.removePresetFile(name)
    // 预设级 regex 由预设文件派生：文件删除后物化副本必须一起走，否则
    // regexScriptPresetOwners 会长期指向一个不存在的预设。
    const targetStem = safeFileName(name)
    await this.updateState((current) => {
      const owned = new Set(Object.entries(current.regexScriptPresetOwners ?? {})
        .filter(([, owner]) => owner === name || safeFileName(owner) === targetStem)
        .map(([id]) => id))
      return owned.size === 0 ? {} : dropRegexScriptsById(current, owned)
    })
  }

  /**
   * 仅删除 `presets/<name>.json`，不动派生 regex。重命名专用：新预设文件已经
   * 按新名写好，旧文件退场，物化脚本的归属留给后续 remap。
   */
  async removePresetFile(name: string): Promise<void> {
    await fs.rm(path.join(this.root, 'presets', `${safeFileName(name)}.json`), { force: true })
  }

  /* ----------------------------- persona ----------------------------- */

  async putPersona(persona: Persona, avatar?: Uint8Array): Promise<void> {
    const stem = safeFileName(persona.name)
    await this.assertStemFree(stem, persona.name, 'persona name', (target) =>
      this.recordedJsonName(path.join(this.root, 'personas', `${target}.json`)))
    await this.writeAtomic(path.join(this.root, 'personas', `${stem}.json`), jsonBytes(persona))
    if (avatar !== undefined) {
      await this.writeAtomic(path.join(this.root, 'personas', 'avatars', `${stem}.png`), avatar)
    }
  }

  /**
   * 导入 persona PNG：内嵌 `chara`/`ccv3` 的 description 作为人设描述
   * （ST persona 导入行为），文件名 stem 作为 persona 名；头像原字节保存。
   */
  async importPersonaPng(bytes: Uint8Array, fallbackName: string): Promise<Persona> {
    let description = ''
    try {
      const card = decodeCharacterCard(bytes)
      description = card.data.description
    } catch {
      // 无内嵌卡数据：仅头像（ST 对无数据头像的行为）
    }
    const name = safeFileName(fallbackName) || 'Persona'
    const persona: Persona = { name, description, position: 0, hasAvatar: true }
    await this.putPersona(persona, bytes)
    return persona
  }

  async getPersonaAvatar(name: string): Promise<Uint8Array | undefined> {
    return this.tryRead(path.join(this.root, 'personas', 'avatars', `${safeFileName(name)}.png`))
  }

  async getPersona(name: string): Promise<Persona | undefined> {
    const bytes = await this.tryRead(path.join(this.root, 'personas', `${safeFileName(name)}.json`))
    if (bytes === undefined) return undefined
    return JSON.parse(Buffer.from(bytes).toString('utf8')) as Persona
  }

  async listPersonas(): Promise<string[]> {
    const files = await this.listDir('personas')
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort()
  }

  async deletePersona(name: string): Promise<boolean> {
    let deleted = false
    const json = path.join(this.root, 'personas', `${safeFileName(name)}.json`)
    const avatar = path.join(this.root, 'personas', 'avatars', `${safeFileName(name)}.png`)
    try {
      await fs.unlink(json)
      deleted = true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
    }
    await fs.rm(avatar, { force: true })
    return deleted
  }

  /* ------------------------------ 分支 ------------------------------ */

  /**
   * 从 messageId（含）截断复制为新聊天；chat_metadata.bookmark_link 记录回链。
   * 分支命名 `${stem} - branch N.jsonl`（N 递增至不冲突，字符集安全）。
   */
  async branchChat(
    characterName: string,
    chatId: string,
    messageId: number,
    expectedRevision?: string,
    name?: string,
    metadata?: Record<string, unknown>,
  ): Promise<{ chatId: string; chat: ChatLogIR }> {
    return this.mutateChat(async () => {
      const dir = path.join(this.root, 'chats', safeFileName(characterName))
      const source = path.join(dir, safeChatFileName(chatId))
      await this.assertChatRevision(source, expectedRevision)
      const bytes = await this.tryRead(source)
      if (bytes === undefined) throw new Error(`chat '${chatId}' not found`)
      const log = parseChatLog(Buffer.from(bytes).toString('utf8'))
      if (messageId < 0 || messageId >= log.messages.length) {
        throw new Error(`branch messageId ${messageId} out of range (0..${log.messages.length - 1})`)
      }
      const branchMessages = log.messages.slice(0, messageId + 1).map((m) => ({ ...m }))
      const header = structuredClone(log.header)
      header.chat_metadata = {
        ...(header.chat_metadata ?? {}),
        bookmark_link: { character: characterName, chatId, messageId },
        ...(metadata ?? {}),
      }
      const stem = (name !== undefined && name.trim() !== ''
        ? name.trim()
        : chatId.replace(/\.jsonl$/i, '')).replace(/\.jsonl$/i, '')
      const safeStem = stem.replace(/[^A-Za-z0-9@ _.-]/g, '_').slice(0, 80) || 'chat'
      let nextId = `${safeStem} - branch 1.jsonl`
      let counter = 1
      while (await this.tryRead(path.join(dir, nextId)) !== undefined) {
        counter += 1
        nextId = `${safeStem} - branch ${counter}.jsonl`
      }
      const branchLog: ChatLogIR = { header, messages: branchMessages }
      const branchFile = path.join(dir, nextId)
      await this.writeAtomic(branchFile, chatBytes(branchLog))
      this.invalidateChatSnapshot(branchFile)
      await this.copyChatOverlay(this.chatWorldsFile(characterName, chatId), this.chatWorldsFile(characterName, nextId))
      await this.copyChatOverlay(this.chatScriptsFile(characterName, chatId), this.chatScriptsFile(characterName, nextId))
      return { chatId: nextId, chat: branchLog }
    })
  }

  /**
   * 宿主原生会话分叉的收养物化（decisions/2026-10-11-agent-tavern-host-fork）：
   * 克隆父聊天 header（guides / MVU 回执环随行），messages 置空——楼层由
   * AgentTavern 投影器从子会话事件回放回填，不复制父 JSONL（身份幂等键是
   * (子 sessionId, eventSeq)，复制会引入第二份身份语义）。chat_metadata 写
   * `agentTavernFork` 谱系标记（收养崩溃恢复的复用判据）与 `bookmark_link`
   * 回链（复用消息分支的元数据形状，client「↩ linked from」行同款消费）。
   * 命名 `${stem} - fork N.jsonl`（branchChat 同款字符集安全与递增规则）。
   */
  async forkChat(
    characterName: string,
    parentChatId: string,
    fork: { sessionId: string; parentSessionId: string; bookmarkMessageId?: number },
  ): Promise<{ chatId: string; chat: ChatLogIR }> {
    if (typeof fork.sessionId !== 'string' || fork.sessionId === ''
      || typeof fork.parentSessionId !== 'string' || fork.parentSessionId === '') {
      throw new Error('forkChat requires sessionId and parentSessionId')
    }
    return this.mutateChat(async () => {
      const dir = path.join(this.root, 'chats', safeFileName(characterName))
      const source = path.join(dir, safeChatFileName(parentChatId))
      const bytes = await this.tryRead(source)
      if (bytes === undefined) throw new Error(`chat '${parentChatId}' not found`)
      const log = parseChatLog(Buffer.from(bytes).toString('utf8'))
      const header = structuredClone(log.header)
      const messageId = typeof fork.bookmarkMessageId === 'number' && Number.isSafeInteger(fork.bookmarkMessageId)
        && fork.bookmarkMessageId >= 0 && fork.bookmarkMessageId < log.messages.length
        ? fork.bookmarkMessageId
        : Math.max(0, log.messages.length - 1)
      header.chat_metadata = {
        ...(header.chat_metadata ?? {}),
        bookmark_link: { character: characterName, chatId: parentChatId, messageId },
        agentTavernFork: { sessionId: fork.sessionId, parentSessionId: fork.parentSessionId },
      }
      const stem = parentChatId.replace(/\.jsonl$/i, '').replace(/\.jsonl$/i, '')
      const safeStem = stem.replace(/[^A-Za-z0-9@ _.-]/g, '_').slice(0, 80) || 'chat'
      let nextId = `${safeStem} - fork 1.jsonl`
      let counter = 1
      while (await this.tryRead(path.join(dir, nextId)) !== undefined) {
        counter += 1
        nextId = `${safeStem} - fork ${counter}.jsonl`
      }
      const forkLog: ChatLogIR = { header, messages: [] }
      const forkFile = path.join(dir, nextId)
      await this.writeAtomic(forkFile, chatBytes(forkLog))
      this.invalidateChatSnapshot(forkFile)
      await this.copyChatOverlay(this.chatWorldsFile(characterName, parentChatId), this.chatWorldsFile(characterName, nextId))
      await this.copyChatOverlay(this.chatScriptsFile(characterName, parentChatId), this.chatScriptsFile(characterName, nextId))
      return { chatId: nextId, chat: forkLog }
    })
  }

  /* ------------------------------ 状态 ------------------------------ */

  /**
   * Reads the current Tavern state.
   *
   * The result is shared and deep-frozen: callers must treat it as read-only;
   * mutation throws. Every session event, pre-step and panel request reads this
   * state, so a cached assembly is served while all three state files keep
   * their fingerprints, and only a changed file pays a read + parse.
   *
   * The read path never writes: no write, no mkdir, no mtime change. A legacy
   * state.json (one that still embeds a large table) is assembled in memory
   * from the values it carries — they are the source of truth until a write
   * moves them — so a read-only data root keeps serving reads. The layout only
   * moves on the first write (updateState/patchState), which is rewriting
   * state.json anyway.
   */
  async getState(): Promise<TavernState> {
    await this.stateMutationTail.drain()
    return (await this.readStateSnapshot()).state
  }

  /**
   * Same contract as updateState: the returned state is a frozen copy and must be
   * treated as read-only (mutation throws).
   *
   * Ownership: the patch is serialized, never retained. Every object and array in
   * it is copied into the stored bytes, so the caller keeps its tree and may keep
   * mutating it; those edits do not reach the stored state.
   *
   * No state clone is taken, and that stays safe only while three invariants
   * hold:
   * 1. `base` (current.state) is a deep-frozen snapshot shared with every other
   *    reader, so spreading it cannot alias anything a caller may still mutate.
   * 2. `updateState` hands its callback a `structuredClone`, so what the callback
   *    mutates is never `base` and every in-place edit lands on a fresh
   *    reference — which is exactly what writeState's `!==` comparison detects.
   * 3. Every state that leaves this store is deep-frozen again before it is
   *    returned (writeState), so a caller cannot mutate the shared copy either.
   * Drop the `structuredClone` and the callback gets `base` itself, so an
   * in-place edit returned as-is (`s.activeWorlds.push(x); return s`) keeps the
   * same array reference the write path compares against: it judges the slice
   * unchanged and silently writes nothing (and with invariant 1 gone it does not
   * even throw). `patchState` never sees the state, so it needs none of that
   * protection (a structuredClone of the 2.5 MB state costs ~3.5 ms).
   */
  async patchState(patch: Partial<TavernState>): Promise<TavernState> {
    return this.mutateState(async () => {
      const current = await this.readStateSnapshot()
      return await this.writeState({ ...current.state, ...patch }, current)
    })
  }

  /**
   * Applies one state patch and reports the persisted state.
   *
   * Ownership: the tree returned by `update` is serialized, not retained. Nested
   * objects and arrays are copied into the stored bytes, so the caller keeps
   * ownership of that tree and mutating it afterwards cannot reach the state.
   *
   * The returned object describes the bytes on disk, is a fresh copy, and is
   * deep-frozen: callers must treat it as read-only; mutation throws.
   *
   * Write amplification: only the slices whose values changed are rewritten
   * (reference comparison against the state just read — `update` returns a new
   * object for anything it replaces), plus either table that a legacy state.json
   * still embeds. state.json keeps the light keys and is always rewritten.
   */
  async updateState(update: (state: TavernState) => Partial<TavernState>): Promise<TavernState> {
    return this.mutateState(async () => {
      const current = await this.readStateSnapshot()
      // `update` receives its own clone so it can mutate freely; freezing starts
      // only after the write payload exists.
      const next: TavernState = { ...current.state, ...update(structuredClone(current.state)) }
      return await this.writeState(next, current)
    })
  }

  /**
   * Removes the session bindings named in `remove`, in ONE write.
   *
   * `remove` is the caller's decision and is never re-derived here: only ids in
   * `observed ∩ remove` are dropped. Re-deriving them from a fresh snapshot
   * inside this call is what deleted a binding another path wrote between the
   * caller's decision and this write; deleting the intersection keeps a write
   * this call did not decide about alive. A table with nothing to drop is left
   * untouched — no write, same file — which is what keeps a report-only run
   * inert.
   *
   * This method proves nothing about the sessions themselves: `remove` must come
   * from signals the caller can justify (decision
   * 2026-11-02-stale-session-binding-reclaim). Only `sessionBindings` is
   * filtered; the light state.json split (2026-11-01-tavern-state-asset-split)
   * is unchanged because the patch carries no slice key.
   */
  async pruneSessionBindings(remove: ReadonlySet<string>): Promise<SessionBindingPruneResult> {
    const observed = Object.keys((await this.getState()).sessionBindings)
    const doomed = observed.filter((sessionId) => remove.has(sessionId))
    if (doomed.length === 0) return { removed: [], retained: observed.length }
    const doomedIds = new Set(doomed)
    const next = await this.updateState((state) => ({
      sessionBindings: Object.fromEntries(
        Object.entries(state.sessionBindings).filter(([sessionId]) => !doomedIds.has(sessionId)),
      ),
    }))
    return { removed: doomed, retained: Object.keys(next.sessionBindings).length }
  }

  /**
   * Writes `next` in the split layout and reports the state a reader builds.
   *
   * This is also the migration trigger: a state.json that still embeds a large
   * table (or a slice orphaned by a first write that died before its commit)
   * makes the next write materialize that slice, so the layout moves exactly
   * once per data root, on the first write — never on a read.
   *
   * Order is fixed: every touched slice first, state.json last as the commit
   * point. A slice that landed without its state.json is still the newer copy
   * on the next read (assembleStatePayload prefers a slice over the same key
   * still embedded in state.json), so an interrupted write never loses the
   * patch and never resurrects the old value; a slice write that fails leaves
   * state.json untouched, so the failure leaves the old state readable.
   */
  private async writeState(next: TavernState, current: StateSnapshot): Promise<TavernState> {
    const base = current.state
    // A table the light layout does not carry yet must be materialized even when
    // the patch did not touch it: the light write below strips the key (or, with
    // no state.json at all, reports a fresh install), so skipping the slice
    // would delete the data the read just served.
    const writeRegex = current.legacy.regex
      || next.regexScripts !== base.regexScripts
      || next.regexScriptOwners !== base.regexScriptOwners
      || next.regexScriptPresetOwners !== base.regexScriptPresetOwners
    const writeFrontend = current.legacy.frontend || next.frontendStorage !== base.frontendStorage
    const regexFile = path.join(this.root, REGEX_SLICE_FILE_NAME)
    const frontendFile = path.join(this.root, FRONTEND_SLICE_FILE_NAME)
    const lightFile = path.join(this.root, STATE_FILE_NAME)
    const regexBytes = writeRegex ? jsonBytes(toRegexScriptsSlice(next)) : undefined
    const frontendBytes = writeFrontend ? jsonBytes(toFrontendStorageSlice(next)) : undefined
    if (regexBytes !== undefined) await this.writeAtomic(regexFile, regexBytes)
    if (frontendBytes !== undefined) await this.writeAtomic(frontendFile, frontendBytes)
    const lightBytes = jsonBytes(withoutStateSlices(next))
    await this.writeAtomic(lightFile, lightBytes)
    // Report the shape a fresh loader parses out of these bytes, not `next`:
    // JSON drops undefined-valued keys and the loader re-applies every
    // normalizer. Slices that were not rewritten are reported from `next`, whose
    // values already came from a parse of that same file.
    const light = parseStateLightFile(lightFile, lightBytes)
    const regex = regexBytes === undefined
      ? toRegexScriptsSlice(next)
      : parseRegexScriptsSlice(regexFile, regexBytes)
    const frontend = frontendBytes === undefined
      ? toFrontendStorageSlice(next)
      : parseFrontendStorageSlice(frontendFile, frontendBytes)
    this.markStateCacheStale()
    return deepFreeze(this.normalizeState(assembleStatePayload(light, regex, frontend)))
  }

  /**
   * Marks the cached assembly as written past instead of dropping it.
   *
   * Dropping the whole entry would re-parse the 2.2 MB regex slice on the next
   * read; marking only the light half stale re-reads exactly the file this
   * instance rewrote. The marker is intentionally not replaced by a fresh
   * cache filled from a post-write stat: another writer can land in between,
   * and the entry would then pin this instance's state under that writer's
   * fingerprint for every later read.
   */
  private markStateCacheStale(): void {
    if (this.stateCache !== undefined) this.stateCache = { ...this.stateCache, stale: true }
  }

  /**
   * 解析 regex 脚本并合并进全局状态（scriptName 相同即覆盖）；返回导入的脚本数。
   * 手动导入的脚本是全局脚本：同名覆盖会解除旧的卡级归属。
   */
  async importRegexScripts(input: unknown): Promise<number> {
    const imported = parseRegexScripts(input)
    if (imported.length === 0) return 0
    await this.updateState((current) => {
      const merged = mergeRegexScripts(current.regexScripts, imported)
      const owners = pruneRegexScriptOwners(current.regexScriptOwners, merged)
      const presetOwners = pruneRegexScriptOwners(current.regexScriptPresetOwners, merged)
      for (const script of imported) {
        if (owners !== undefined) delete owners[script.id]
        if (presetOwners !== undefined) delete presetOwners[script.id]
      }
      return {
        regexScripts: merged,
        ...(owners !== undefined ? { regexScriptOwners: owners } : {}),
        ...(presetOwners !== undefined ? { regexScriptPresetOwners: presetOwners } : {}),
      }
    })
    return imported.length
  }

  /** 面板全量替换脚本列表；同时剪掉已删除脚本的归属记录。 */
  async replaceRegexScripts(scripts: RegexScriptIR[]): Promise<TavernState> {
    return this.updateState((current) => {
      const owners = pruneRegexScriptOwners(current.regexScriptOwners, scripts)
      const presetOwners = pruneRegexScriptOwners(current.regexScriptPresetOwners, scripts)
      return {
        regexScripts: scripts,
        ...(owners !== undefined ? { regexScriptOwners: owners } : {}),
        ...(presetOwners !== undefined ? { regexScriptPresetOwners: presetOwners } : {}),
      }
    })
  }

  /**
   * 从已导入角色卡回填卡内嵌 regex_scripts（导入时自动物化上线前的存量卡）：
   * 只为「没有全局同名脚本、且本卡还没有自己的同名实体」的来源补条目；同名
   * 跨卡各持一条（2026-10-23 识别修复）；单条非法只跳过该条。
   */
  async backfillRegexScriptsFromCharacters(): Promise<RegexBackfillReceipt> {
    const names = await this.listCharacters()
    const existing = await this.getState()
    const counters: RegexBackfillCounters = { skipped: 0, invalid: 0 }
    const pending: StagedRegexScript[] = []
    for (const name of names) {
      let file: CharacterFile | undefined
      try {
        file = await this.getCharacter(name)
      } catch (cause) {
        throw new Error(`failed to read character '${name}' for regex backfill: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
      }
      if (file === undefined) continue
      const embedded = file.card.data.extensions['regex_scripts']
      if (embedded === undefined || embedded === null) continue
      pending.push(...stageRegexBackfillEntries(embedded, existing, counters, { kind: 'character', name: file.card.data.name }))
    }
    return await this.commitRegexBackfill(pending, counters, names.length)
  }

  /**
   * 从已导入预设回填 extensions.regex_scripts（ST preset-scoped regex 的落盘
   * 位置）：同角色卡回填语义——只补缺、同名跨来源各持一条、单条容错、一次写盘。
   */
  async backfillRegexScriptsFromPresets(): Promise<RegexBackfillReceipt> {
    const names = await this.listPresets()
    const existing = await this.getState()
    const counters: RegexBackfillCounters = { skipped: 0, invalid: 0 }
    const pending: StagedRegexScript[] = []
    for (const name of names) {
      let preset: Record<string, unknown> | undefined
      try {
        preset = await this.getPreset(name)
      } catch (cause) {
        throw new Error(`failed to read preset '${name}' for regex backfill: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
      }
      if (preset === undefined) continue
      const embedded = presetExtensions(preset)['regex_scripts']
      if (embedded === undefined || embedded === null) continue
      pending.push(...stageRegexBackfillEntries(embedded, existing, counters, { kind: 'preset', name }))
    }
    return await this.commitRegexBackfill(pending, counters, names.length)
  }

  /** 回填收口：一次写盘，按 (来源, scriptName) 复用/追加（并发导入时不重复）。 */
  private async commitRegexBackfill(
    pending: StagedRegexScript[],
    counters: RegexBackfillCounters,
    scanned: number,
  ): Promise<RegexBackfillReceipt> {
    if (pending.length === 0) {
      return { imported: 0, skipped: counters.skipped, invalid: counters.invalid, scanned }
    }
    let imported = 0
    await this.updateState((current) => {
      let scripts = current.regexScripts
      let cardOwners = current.regexScriptOwners
      let presetOwners = current.regexScriptPresetOwners
      // 保持首次出现顺序；同一来源的多条一次性并发入。
      const groups = new Map<string, { source: RegexScriptSource; scripts: RegexScriptIR[] }>()
      for (const { script, owner } of pending) {
        if (owner === undefined) {
          // 无来源的暂存项按旧语义并入全局（当前两条回填路由都不会产生）。
          scripts = mergeRegexScripts(scripts, [script])
          continue
        }
        const key = `${owner.kind}\u0000${owner.name}`
        const group = groups.get(key)
        if (group === undefined) groups.set(key, { source: owner, scripts: [script] })
        else group.scripts.push(script)
      }
      for (const { source, scripts: incoming } of groups.values()) {
        const result = applySourceRegexScripts(scripts, cardOwners, presetOwners, source, incoming, {
          claimUnownedByName: true,
          replaceExisting: false,
        })
        scripts = result.scripts
        cardOwners = result.cardOwners
        presetOwners = result.presetOwners
        imported += result.added
      }
      return {
        regexScripts: scripts,
        regexScriptOwners: pruneRegexScriptOwners(cardOwners ?? {}, scripts) ?? {},
        regexScriptPresetOwners: pruneRegexScriptOwners(presetOwners ?? {}, scripts) ?? {},
      }
    })
    return { imported, skipped: counters.skipped + pending.length - imported, invalid: counters.invalid, scanned }
  }

  /**
   * 正则归属管理入口（bootstrap / GET regex 调用）：先跑版本迁移，再清掉来源
   * 文件已不存在的卡级/预设级脚本。后者是旧版本删卡/删预设只删文件留下的脏
   * 数据：脚本仍带着已删来源的归属，同名新来源导入后会被当成它的脚本重新生效。
   */
  async ensureRegexScriptOwners(): Promise<void> {
    await this.migrateRegexScriptOwners()
    await this.pruneOrphanedCardRegexScripts()
    await this.pruneOrphanedPresetRegexScripts()
  }

  /**
   * 归属表迁移（版本 3，2026-10-23）：扫描全部角色卡/预设，确保每个来源的
   * 每条内嵌脚本都有自己的实体与归属；同名跨来源拆分，修复「别的卡同名脚本
   * 把本卡脚本占掉后开关失灵」的识别问题。v3 额外修复 v2 按名认领造成的
   * 「归属是 A、内容却是 B」错位（见 repairForeignRegexContent）。只跑一次
   * （写盘版本号后跳过）；来源文件不可读/条目非法时跳过该来源，不阻断面板加载。
   */
  private async migrateRegexScriptOwners(): Promise<void> {
    const current = await this.getState()
    const needsMigration = current.regexScriptOwners === undefined
      || current.regexScriptPresetOwners === undefined
      || (current.regexOwnershipVersion ?? 1) < 3
    if (!needsMigration) return

    const sources: Array<{ source: RegexScriptSource; scripts: RegexScriptIR[] }> = []
    for (const name of (await this.listCharacters()).sort()) {
      let file: CharacterFile | undefined
      try {
        file = await this.getCharacter(name)
      } catch {
        continue
      }
      if (file === undefined) continue
      const embedded = file.card.data.extensions['regex_scripts']
      if (embedded === undefined || embedded === null) continue
      sources.push({ source: { kind: 'character', name: file.card.data.name }, scripts: parseBackfillEntries(embedded) })
    }
    for (const name of (await this.listPresets()).sort()) {
      let preset: Record<string, unknown> | undefined
      try {
        preset = await this.getPreset(name)
      } catch {
        continue
      }
      if (preset === undefined) continue
      const embedded = presetExtensions(preset)['regex_scripts']
      if (embedded === undefined || embedded === null) continue
      sources.push({ source: { kind: 'preset', name }, scripts: parseBackfillEntries(embedded) })
    }

    await this.updateState((state) => {
      let scripts = state.regexScripts
      let cardOwners = state.regexScriptOwners
      let presetOwners = state.regexScriptPresetOwners
      for (const { source, scripts: incoming } of sources) {
        const result = applySourceRegexScripts(scripts, cardOwners, presetOwners, source, incoming, {
          claimUnownedByName: true,
          replaceExisting: false,
        })
        scripts = result.scripts
        cardOwners = result.cardOwners
        presetOwners = result.presetOwners
      }
      scripts = repairForeignRegexContent(scripts, sources, cardOwners, presetOwners)
      return {
        regexScripts: scripts,
        regexScriptOwners: pruneRegexScriptOwners(cardOwners ?? {}, scripts) ?? {},
        regexScriptPresetOwners: pruneRegexScriptOwners(presetOwners ?? {}, scripts) ?? {},
        regexOwnershipVersion: 3,
      }
    })
  }

  /**
   * 卡级脚本由卡文件派生：卡文件已不存在时（旧版本删卡只删文件，或外部直接删
   * 文件），这些脚本不能再留在列表里——同名新卡导入后会继承旧卡的归属并生效。
   * 只在确有孤儿时写盘，常规 bootstrap 轮询不产生额外水位变化。
   */
  private async pruneOrphanedCardRegexScripts(): Promise<void> {
    const state = await this.getState()
    const owners = state.regexScriptOwners
    if (owners === undefined) return
    const stems = new Set(await this.listCharacters())
    const orphaned = new Map<string, string>()
    for (const [id, owner] of Object.entries(owners)) {
      if (!stems.has(safeFileName(owner))) orphaned.set(id, owner)
    }
    if (orphaned.size === 0) return
    await this.updateState((current) => {
      // 只删仍挂在同一归属下的条目：读盘到写盘之间同 id 可能已被别的来源接管。
      const ids = new Set(Object.entries(current.regexScriptOwners ?? {})
        .filter(([id, owner]) => orphaned.get(id) === owner)
        .map(([id]) => id))
      return ids.size === 0 ? {} : dropRegexScriptsById(current, ids)
    })
  }

  /**
   * 预设级脚本同样由预设文件派生：预设文件已不存在时（旧版本删预设只删文件，
   * 或外部直接删文件），清除这些物化副本，避免归属表指向不存在的预设。
   * 只在确有孤儿时写盘，常规 bootstrap 轮询不产生额外水位变化。
   */
  private async pruneOrphanedPresetRegexScripts(): Promise<void> {
    const state = await this.getState()
    const owners = state.regexScriptPresetOwners
    if (owners === undefined) return
    const stems = new Set(await this.listPresets())
    const orphaned = new Map<string, string>()
    for (const [id, owner] of Object.entries(owners)) {
      if (!stems.has(safeFileName(owner))) orphaned.set(id, owner)
    }
    if (orphaned.size === 0) return
    await this.updateState((current) => {
      const ids = new Set(Object.entries(current.regexScriptPresetOwners ?? {})
        .filter(([id, owner]) => orphaned.get(id) === owner)
        .map(([id]) => id))
      return ids.size === 0 ? {} : dropRegexScriptsById(current, ids)
    })
  }

  /* ------------------------------ 内部 ------------------------------ */

  /**
   * Reads state.json with its two slices, or DEFAULT_STATE when none exists.
   *
   * Read-only by construction: it stats, reads and parses, and that is all — a
   * legacy state.json is assembled here but never rewritten, so a read-only
   * data root keeps working (the migration lands on the next write).
   *
   * A warm entry is served after one stat per file and is returned by reference:
   * the state is shared and deep-frozen, so callers must treat it as read-only;
   * mutation throws instead of corrupting every later read. Every file carries
   * the same size+mtimeMs+ctimeMs+ino quartet the chat snapshot cache uses, so a
   * write from another process, or a hand edit of either state.json or a slice,
   * invalidates without any in-process invalidation hook.
   */
  private async readStateSnapshot(): Promise<StateSnapshot> {
    const lightFile = path.join(this.root, STATE_FILE_NAME)
    const regexFile = path.join(this.root, REGEX_SLICE_FILE_NAME)
    const frontendFile = path.join(this.root, FRONTEND_SLICE_FILE_NAME)
    // A slice can change while state.json does not (hand edit, another
    // process), so all three are stat-ed on every read; a warm read costs three
    // stats and nothing else.
    const [lightFingerprint, regexFingerprint, frontendFingerprint] = await Promise.all([
      statChatFile(lightFile),
      statChatFile(regexFile),
      statChatFile(frontendFile),
    ])
    const reusable = this.stateCache !== undefined && !this.stateCache.stale ? this.stateCache : undefined
    if (reusable !== undefined
      && sameOptionalFingerprint(reusable.light.fingerprint, lightFingerprint)
      && sameOptionalFingerprint(reusable.regex.fingerprint, regexFingerprint)
      && sameOptionalFingerprint(reusable.frontend.fingerprint, frontendFingerprint)) {
      return { state: reusable.state, legacy: reusable.legacy }
    }
    // After a write of this instance the light parse is known to be outdated
    // (state.json was just rewritten), while the slice entries still describe
    // their files: those are reused unless their own fingerprint moved.
    const cached = this.stateCache
    const [light, regex, frontend] = await Promise.all([
      loadStateFile(lightFile, lightFingerprint, reusable?.light, parseStateLightFile),
      loadStateFile(regexFile, regexFingerprint, cached?.regex, parseRegexScriptsSlice),
      loadStateFile(frontendFile, frontendFingerprint, cached?.frontend, parseFrontendStorageSlice),
    ])
    const legacy = slicesToMaterialize(
      light.entry.payload,
      regex.entry.payload !== undefined,
      frontend.entry.payload !== undefined,
    )
    // 旧 state.json 可能残留已下线的 text-completion 管线字段（pipelineMode/
    // textCompletion，含 Kobold 端点与密钥），normalizeState 读取时丢弃，下次
    // 写盘即清除。
    //
    // 盘上没有 state.json 时返回改动前那个分支的返回值：DEFAULT_STATE 的深冻结
    // 副本。state.json 是提交点，没有它就等于没有提交过的状态；切片若还在，是
    // 同一次写崩在提交前留下的孤儿（下一次写会用即将提交的值覆盖它们）。这里
    // 不能走 normalizeState({})：它会多出 `compaction` 和 `memoryEmbedding` 两个
    // 值为 undefined 的 own key（JSON 里看不见，Object.keys 里看得见），对外形状
    // 就和改动前不一致了。
    const state = light.entry.payload === undefined
      ? deepFreeze(structuredClone(DEFAULT_STATE))
      : deepFreeze(this.normalizeState(
          assembleStatePayload(light.entry.payload, regex.entry.payload, frontend.entry.payload),
        ))
    // An unverifiable read (a file kept moving between stat and read) is served
    // but not cached, matching the chat snapshot cache.
    this.stateCache = light.verified && regex.verified && frontend.verified
      ? { stale: false, state, legacy, light: light.entry, regex: regex.entry, frontend: frontend.entry }
      : undefined
    return { state, legacy }
  }

  /**
   * Applies persisted-state defaults and normalizers to one parsed payload.
   *
   * This is the single definition of what a state read looks like: the read
   * path feeds it state.json merged with its slices, and writeState feeds it the
   * bytes just written so the value it reports is the one a later read would
   * build (a raw patch can carry legacy binding shapes that only this pass
   * normalizes).
   */
  private normalizeState(
    parsed: Partial<TavernState> & { pipelineMode?: unknown; textCompletion?: unknown },
  ): TavernState {
    const { pipelineMode: _legacyPipelineMode, textCompletion: _legacyTextCompletion, ...rest } = parsed
    const regexScriptOwners = normalizeRegexScriptOwners(parsed.regexScriptOwners)
    const regexScriptPresetOwners = normalizeRegexScriptOwners(parsed.regexScriptPresetOwners)
    return {
      ...structuredClone(DEFAULT_STATE),
      ...rest,
      activeWorlds: parsed.activeWorlds ?? [],
      sessionBindings: normalizeSessionBindings(parsed.sessionBindings),
      defaultArchitecture: parsed.defaultArchitecture === 'st' ? 'st' : 'agent-tavern',
      defaultContextMode: parsed.defaultContextMode === 'agent-managed' ? 'agent-managed' : 'dsh-native',
      agentTavernPreloadAssets: parsed.agentTavernPreloadAssets === true,
      agentTavernAllowGlobalWrites: parsed.agentTavernAllowGlobalWrites === true,
      frontendAutoOpen: parsed.frontendAutoOpen === true,
      cardScriptsAutoRun: parsed.cardScriptsAutoRun === true,
      frontendAllowExternalResources: parsed.frontendAllowExternalResources === true,
      gamesDisableResign: parsed.gamesDisableResign === true,
      cardWorkbenchPresetEnabled: parsed.cardWorkbenchPresetEnabled === true,
      cardWorkbenchNativeAgentMode: parsed.cardWorkbenchNativeAgentMode === true,
      agentNovelPresetEnabled: parsed.agentNovelPresetEnabled === true,
      worldFollowsCharacter: parsed.worldFollowsCharacter !== false,
      disabledAutoWorlds: normalizeStringList(parsed.disabledAutoWorlds),
      ...(typeof parsed.regexOwnershipVersion === 'number' && Number.isFinite(parsed.regexOwnershipVersion)
        ? { regexOwnershipVersion: parsed.regexOwnershipVersion }
        : {}),
      modelSelections: parsed.modelSelections ?? {},
      // 快速回复/收藏/Agent 注入（契约 2026-11-12 §2.6/§2.10）：旧 state.json
      // 缺键即默认（总开关开、收藏空表、注入关）；世界书设置逐键合并默认。
      quickReplies: normalizeQuickReplySets(parsed.quickReplies),
      quickRepliesEnabled: parsed.quickRepliesEnabled !== false,
      characterFavorites: normalizeStringList(parsed.characterFavorites),
      agentContextInjection: parsed.agentContextInjection === true,
      worldInfoSettings: worldInfoSettingsOf(parsed),
      chats: parsed.chats ?? {},
      regexScripts: parsed.regexScripts ?? [],
      ...(regexScriptOwners !== undefined
        ? { regexScriptOwners: pruneRegexScriptOwners(regexScriptOwners, parsed.regexScripts ?? []) }
        : {}),
      ...(regexScriptPresetOwners !== undefined
        ? { regexScriptPresetOwners: pruneRegexScriptOwners(regexScriptPresetOwners, parsed.regexScripts ?? []) }
        : {}),
      scriptGlobals: parsed.scriptGlobals ?? {},
      characterVariables: normalizeCharacterVariables(parsed.characterVariables),
      frontendStorage: normalizeFrontendStorage(parsed.frontendStorage),
      compaction: normalizeCompactionOverride(parsed.compaction),
      // Mod 三层开关的前两层（提案 0015 §3.2）：双默认 false，只有显式 true 才开。
      modsEnabled: parsed.modsEnabled === true,
      mods: { enabled: normalizeModEnables(parsed.mods) },
      memoryEmbedding: normalizeMemoryEmbedding(parsed.memoryEmbedding),
      imSettings: normalizeImSettings(parsed.imSettings),
      imPeers: normalizeImPeers(parsed.imPeers),
      imSenders: normalizeImSenders(parsed.imSenders),
      imOwners: normalizeImOwners(parsed.imOwners),
      imAccountOwners: normalizeImAccountOwners(parsed.imAccountOwners),
    }
  }

  private async assertChatRevision(file: string, expectedRevision?: string): Promise<void> {
    if (expectedRevision === undefined) return
    const current = await this.tryRead(file)
    const actualRevision = current === undefined ? undefined : chatRevision(current)
    if (actualRevision !== expectedRevision) {
      throw new ChatRevisionConflictError(expectedRevision, actualRevision)
    }
  }

  private mutateChat<T>(operation: () => Promise<T>): Promise<T> {
    return this.chatMutationTail.enqueue(operation)
  }

  /**
   * Stores one parse under its fingerprint and evicts least-recently-used
   * entries beyond the cap. Only complete snapshots reaching this point are
   * cached: a parse that throws never lands here, and concurrent misses on the
   * same chat each cache a complete snapshot (last writer wins; the fingerprint
   * keeps a stale loser from ever matching the file again).
   */
  private cacheChatSnapshot(file: string, fingerprint: ChatFileFingerprint, snapshot: ChatSnapshot): void {
    this.chatSnapshotCache.delete(file)
    this.chatSnapshotCache.set(file, { ...fingerprint, snapshot })
    while (this.chatSnapshotCache.size > MAX_CHAT_SNAPSHOT_CACHE_ENTRIES) {
      const oldest = this.chatSnapshotCache.keys().next().value
      if (oldest === undefined) break
      this.chatSnapshotCache.delete(oldest)
    }
  }

  /** Drops one chat's cached parse; every chat write path calls this. */
  private invalidateChatSnapshot(file: string): void {
    this.chatSnapshotCache.delete(file)
  }

  /** Drops every cached parse below one chat directory (character rename/delete). */
  private invalidateChatSnapshotDir(dir: string): void {
    const prefix = `${dir}${path.sep}`
    for (const key of this.chatSnapshotCache.keys()) {
      if (key.startsWith(prefix)) this.chatSnapshotCache.delete(key)
    }
  }

  /**
   * Stores one parsed card under its fingerprint and evicts least-recently-used
   * entries beyond the cap (same policy as the chat snapshot cache). Only a
   * complete parse reaches this point: a corrupt card throws before caching.
   */
  private cacheCharacter(file: string, fingerprint: ChatFileFingerprint, card: CharacterFile): void {
    this.characterCache.delete(file)
    this.characterCache.set(file, { ...fingerprint, file: card })
    while (this.characterCache.size > MAX_CHARACTER_CACHE_ENTRIES) {
      const oldest = this.characterCache.keys().next().value
      if (oldest === undefined) break
      this.characterCache.delete(oldest)
    }
  }

  private chatWorldsFile(characterName: string, chatId: string): string {
    return path.join(this.root, 'chats', safeFileName(characterName), `${safeChatFileName(chatId)}.worlds.json`)
  }

  private chatScriptsFile(characterName: string, chatId: string): string {
    return path.join(this.root, 'chats', safeFileName(characterName), `${safeChatFileName(chatId)}.scripts.json`)
  }

  private async readChatWorlds(file: string): Promise<ChatWorldsFile> {
    const bytes = await this.tryRead(file)
    return bytes === undefined ? { version: 1, worlds: {} } : parseChatWorldsFile(file, bytes)
  }

  /** Copies a session overlay file to a new chat (branch/fork inheritance). */
  private async copyChatOverlay(from: string, to: string): Promise<void> {
    const bytes = await this.tryRead(from)
    if (bytes === undefined) return
    await this.writeAtomic(to, bytes)
  }

  /** Moves a session overlay file with its chat; an existing target is dropped. */
  private async moveChatOverlay(from: string, to: string): Promise<void> {
    await fs.rm(to, { force: true })
    if (await this.tryRead(from) !== undefined) await fs.rename(from, to)
  }

  private mutateState<T>(operation: () => Promise<T>): Promise<T> {
    return this.stateMutationTail.enqueue(operation)
  }

  private async listDir(dir: string): Promise<string[]> {
    try {
      return await fs.readdir(path.join(this.root, dir))
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw cause
    }
  }

  /**
   * A write may proceed only when no OTHER entry already owns the sanitised stem.
   *
   * `safeFileName` folds distinct display names onto one file (`a/b` and `a_b`),
   * so an unchecked write can silently replace another entity. Imports keep
   * working — rewriting a name stays allowed and a repeated import of the same
   * name is still an overwrite — but a write onto a file whose recorded display
   * name is different is refused. `ownerNameOf` returns the name persisted inside
   * the occupying entry, or undefined when the format records none or the file is
   * absent; undefined keeps the pre-existing ST overwrite because a collision
   * cannot be proven then.
   */
  private async assertStemFree(
    stem: string,
    name: string,
    label: string,
    ownerNameOf: (stem: string) => Promise<string | undefined>,
  ): Promise<void> {
    const owner = await ownerNameOf(stem)
    // Only a recorded name that itself claims this stem can be an alias of it; a
    // free-form `name` field pointing elsewhere (common in raw ST world/preset
    // files) says nothing about the destination file and must not block a write.
    if (owner === undefined || owner === name || safeFileName(owner) !== stem) return
    throw new Error(
      `${label} '${name}' collides with existing entry '${owner}': both names sanitise to the file name '${stem}'`,
    )
  }

  /**
   * Display name recorded at the top level of a JSON entry file (groups,
   * personas, and world/preset files that carry one). Missing or unreadable files
   * return undefined; the write itself surfaces any corruption that matters.
   */
  private async recordedJsonName(file: string): Promise<string | undefined> {
    const bytes = await this.tryRead(file)
    if (bytes === undefined) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
    } catch {
      return undefined
    }
    if (typeof parsed !== 'object' || parsed === null || !('name' in parsed)) return undefined
    const name = parsed.name
    return typeof name === 'string' ? name : undefined
  }

  private async tryRead(file: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await fs.readFile(file))
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw cause
    }
  }

  private async writeAtomic(file: string, bytes: Uint8Array): Promise<void> {
    await writeAtomicBytes(file, bytes)
  }
}

/**
 * Normalizes persisted bindings at the read seam. Bindings from before the
 * architecture split are ST sessions so an upgrade cannot silently change
 * their generation semantics. Unsupported group AgentTavern bindings also
 * fail closed to ST until actor metadata exists in the host event stream.
 */
export function normalizeTavernSessionBinding(value: unknown): TavernSessionBinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  // AgentNovel bindings are identified by novelId alone (proposal 0005 §4.2);
  // the legacy character/chatId fields are compatibility-only and may be
  // empty strings, so this branch must run before their presence checks.
  if (candidate.architecture === 'agent-novel') {
    if (typeof candidate.novelId !== 'string' || candidate.novelId.trim() === '') return undefined
    return {
      character: typeof candidate.character === 'string' ? candidate.character : '',
      chatId: typeof candidate.chatId === 'string' ? candidate.chatId : '',
      architecture: 'agent-novel',
      novelId: candidate.novelId,
    }
  }
  // CardWorkbench bindings（提案 0013）与 agent-novel 同理：character/chatId
  // 为空串，必须在非空存在性检查之前识别，否则会被降级成 st 绑定。
  // sourceCharacter/sourceChatId 缺失（旧数据）时补空串 = 自由工作台；
  // createdCard 同理补空串 = 尚未出卡。title 只接受非空字符串（空串/畸形
  // 视为未显式改名，回落派生标签）。
  if (candidate.architecture === 'card-workbench') {
    return {
      character: typeof candidate.character === 'string' ? candidate.character : '',
      chatId: typeof candidate.chatId === 'string' ? candidate.chatId : '',
      architecture: 'card-workbench',
      sourceCharacter: typeof candidate.sourceCharacter === 'string' ? candidate.sourceCharacter : '',
      sourceChatId: typeof candidate.sourceChatId === 'string' ? candidate.sourceChatId : '',
      targetCharacter: typeof candidate.targetCharacter === 'string' ? candidate.targetCharacter : '',
      targetWorld: typeof candidate.targetWorld === 'string' ? candidate.targetWorld : '',
      createdCard: typeof candidate.createdCard === 'string' ? candidate.createdCard : '',
      ...(typeof candidate.title === 'string' && candidate.title.trim() !== '' ? { title: candidate.title } : {}),
    }
  }
  if (typeof candidate.character !== 'string' || candidate.character.trim() === '') return undefined
  if (typeof candidate.chatId !== 'string' || candidate.chatId.trim() === '') return undefined
  const base = {
    character: candidate.character,
    chatId: candidate.chatId,
    ...(candidate.group === true ? { group: true as const } : {}),
  }
  if (candidate.architecture === 'agent-tavern' && base.group !== true) {
    return {
      ...base,
      architecture: 'agent-tavern',
      contextMode: candidate.contextMode === 'agent-managed' ? 'agent-managed' : 'dsh-native',
      ...(candidate.initializationPending === true ? { initializationPending: true } : {}),
    }
  }
  return { ...base, architecture: 'st' }
}

function normalizeSessionBindings(value: unknown): Record<string, TavernSessionBinding> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value)
    .map(([sessionId, binding]) => [sessionId, normalizeTavernSessionBinding(binding)] as const)
    .filter((entry): entry is readonly [string, TavernSessionBinding] => entry[1] !== undefined))
}

/** 压缩覆盖逐字段归一：模型成对非空才保留，比例必须在 (0,1]；
 * 没有任何有效字段时视为未设置。 */
function normalizeCompactionOverride(value: unknown): TavernCompactionOverride | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const provider = typeof record.curatorProvider === 'string' ? record.curatorProvider.trim() : ''
  const model = typeof record.curatorModel === 'string' ? record.curatorModel.trim() : ''
  const rawRatio = record.usageThresholdRatio
  const usageThresholdRatio = typeof rawRatio === 'number' && Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio <= 1
    ? rawRatio
    : undefined
  const pair = provider !== '' && model !== ''
  if (!pair && usageThresholdRatio === undefined) return undefined
  return {
    ...(pair ? { curatorProvider: provider, curatorModel: model } : {}),
    ...(usageThresholdRatio === undefined ? {} : { usageThresholdRatio }),
  }
}

/** 从 regex 来源回填时的逐条计数（skipped = 已存在/跨来源重名）。 */
interface RegexBackfillCounters {
  skipped: number
  invalid: number
}

export interface RegexBackfillReceipt {
  imported: number
  skipped: number
  invalid: number
  scanned: number
}

/** 回填暂存项：脚本 + 可选来源归属（角色卡或预设）。 */
interface StagedRegexScript {
  script: RegexScriptIR
  owner?: { kind: 'character' | 'preset'; name: string }
}

/** 字符串列表容错：去空白、去重；非法形状按空表。 */
function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/**
 * 快速回复集合读取容错（契约 2026-11-12 §2.6）：集合缺名即丢弃（`/qr <name>`
 * 没有可匹配的键）；缺 id 用名字派生，id 冲突保留首个；`commands` 只保留非空
 * 字符串行（空行在脚本解析里就是语法噪音）；`automationId` 空串等价缺省。
 */
function normalizeQuickReplySets(value: unknown): QuickReplySet[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: QuickReplySet[] = []
  for (const item of value) {
    if (!isPlainRecord(item)) continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (name === '') continue
    const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : `qr-${name}`
    if (seen.has(id)) continue
    seen.add(id)
    const automationId = typeof item.automationId === 'string' ? item.automationId.trim() : ''
    result.push({
      id,
      name,
      enabled: item.enabled === true,
      isGlobal: item.isGlobal === true,
      ...(automationId === '' ? {} : { automationId }),
      commands: Array.isArray(item.commands)
        ? item.commands.filter((line): line is string => typeof line === 'string' && line.trim() !== '')
        : [],
    })
  }
  return result
}

/**
 * 归属表读取容错：字段缺省保持 undefined（触发存量迁移），非法形状按空表，
 * 非字符串/空白归属丢弃。
 */
function normalizeRegexScriptOwners(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isPlainRecord(value)) return {}
  const owners: Record<string, string> = {}
  for (const [id, owner] of Object.entries(value)) {
    if (typeof owner === 'string' && owner.trim() !== '') owners[id] = owner.trim()
  }
  return owners
}

/** 只保留仍存在的脚本 id 的归属；字段原本缺省时保持缺省。 */
function pruneRegexScriptOwners(
  owners: Record<string, string> | undefined,
  scripts: RegexScriptIR[],
): Record<string, string> | undefined {
  if (owners === undefined) return undefined
  const ids = new Set(scripts.map((script) => script.id))
  const pruned: Record<string, string> = {}
  for (const [id, owner] of Object.entries(owners)) {
    if (ids.has(id)) pruned[id] = owner
  }
  return pruned
}

/** 按 id 删除脚本并同步剪掉两张归属表；删除卡级脚本的唯一出口。 */
function dropRegexScriptsById(
  state: Pick<TavernState, 'regexScripts' | 'regexScriptOwners' | 'regexScriptPresetOwners'>,
  ids: ReadonlySet<string>,
): Partial<TavernState> {
  const scripts = state.regexScripts.filter((script) => !ids.has(script.id))
  const owners = pruneRegexScriptOwners(state.regexScriptOwners, scripts)
  const presetOwners = pruneRegexScriptOwners(state.regexScriptPresetOwners, scripts)
  return {
    regexScripts: scripts,
    ...(owners === undefined ? {} : { regexScriptOwners: owners }),
    ...(presetOwners === undefined ? {} : { regexScriptPresetOwners: presetOwners }),
  }
}

/** 预设扩展袋（ST preset extension 的读写位置）；非对象按空袋处理。 */
function presetExtensions(preset: Record<string, unknown>): Record<string, unknown> {
  const extensions = preset['extensions']
  return typeof extensions === 'object' && extensions !== null && !Array.isArray(extensions)
    ? extensions as Record<string, unknown>
    : {}
}

/**
 * 展开一个来源的内嵌 regex 条目并逐条解析：已存在的 scriptName 计入 skipped，
 * 非法条目计入 invalid，不中断同源其余条目。
 */
/** 单个来源的内嵌脚本逐条解析；整个容器非法或单条非法都只跳过，用于存量归属迁移。 */
function parseBackfillEntries(embedded: unknown): RegexScriptIR[] {
  let entries: unknown[]
  try {
    entries = listRegexScriptEntries(embedded)
  } catch {
    return []
  }
  const scripts: RegexScriptIR[] = []
  for (const entry of entries) {
    try {
      scripts.push(parseRegexScript(entry))
    } catch {
      // A malformed entry must not hide the rest of this source.
    }
  }
  return scripts
}

/**
 * 单个来源的内嵌脚本逐条解析并筛掉不需要回填的条目：本来源已有同名实体、或
 * 已存在同名全局脚本（无归属）时计入 skipped；非法条目计入 invalid。
 */
function stageRegexBackfillEntries(
  embedded: unknown,
  existing: {
    regexScripts: RegexScriptIR[]
    regexScriptOwners?: Record<string, string>
    regexScriptPresetOwners?: Record<string, string>
  },
  counters: RegexBackfillCounters,
  owner: { kind: 'character' | 'preset'; name: string },
): StagedRegexScript[] {
  let entries: unknown[]
  try {
    entries = listRegexScriptEntries(embedded)
  } catch {
    counters.invalid += 1
    return []
  }
  const ownedNames = new Set(existing.regexScripts
    .filter((script) => owner.kind === 'character'
      ? existing.regexScriptOwners?.[script.id] === owner.name
      : existing.regexScriptPresetOwners?.[script.id] === owner.name)
    .map((script) => script.scriptName))
  const globalNames = new Set(existing.regexScripts
    .filter((script) => existing.regexScriptOwners?.[script.id] === undefined
      && existing.regexScriptPresetOwners?.[script.id] === undefined)
    .map((script) => script.scriptName))
  const staged: StagedRegexScript[] = []
  entries.forEach((entry, index) => {
    let script: RegexScriptIR
    try {
      script = parseRegexScript(entry, index)
    } catch {
      counters.invalid += 1
      return
    }
    if (ownedNames.has(script.scriptName) || globalNames.has(script.scriptName)) {
      counters.skipped += 1
      return
    }
    staged.push({ script, owner })
  })
  return staged
}

/** Regex 来源标识（角色卡/预设）；同名脚本在跨来源时各持一条独立实体。 */
export interface RegexScriptSource {
  kind: 'character' | 'preset'
  name: string
}

interface SourceRegexReconcile {
  scripts: RegexScriptIR[]
  cardOwners: Record<string, string>
  presetOwners?: Record<string, string>
  added: number
}

/**
 * Import/backfill copies an embedded script verbatim; an edited panel copy no
 * longer matches its source. Used to tell "same script, stale id" from "same
 * name, different card".
 */
function sameRegexContent(left: RegexScriptIR, right: RegexScriptIR): boolean {
  return left.findRegex === right.findRegex
    && left.replaceString === right.replaceString
    && JSON.stringify(left.trimStrings ?? []) === JSON.stringify(right.trimStrings ?? [])
}

/**
 * 把某个来源的内嵌脚本并入全局列表（2026-10-23 识别修复）：按
 * (scriptName, 来源) 复用实体，跨来源同名脚本各建一条，避免一张卡的脚本被
 * 另一张卡同名脚本「顶掉」后既不可见也不可切换。仅当同名条目无归属（全局
 * 脚本）且调用方允许时按旧语义认领，保持回填期的「全局优先」。
 */
function applySourceRegexScripts(
  current: RegexScriptIR[],
  cardOwners: Record<string, string> | undefined,
  presetOwners: Record<string, string> | undefined,
  source: RegexScriptSource,
  incoming: RegexScriptIR[],
  options: { claimUnownedByName: boolean; replaceExisting: boolean },
): SourceRegexReconcile {
  const scripts = [...current]
  const owners: Record<string, string> = { ...(cardOwners ?? {}) }
  let preset = presetOwners === undefined ? undefined : { ...presetOwners }
  const ownerName = (id: string): string | undefined => owners[id] ?? preset?.[id]
  const ownedBySource = (entry: RegexScriptIR): boolean => source.kind === 'character'
    ? owners[entry.id] === source.name
    : preset?.[entry.id] === source.name
  const assign = (id: string): void => {
    if (source.kind === 'character') {
      owners[id] = source.name
      if (preset !== undefined) delete preset[id]
      return
    }
    preset = preset ?? {}
    preset[id] = source.name
    delete owners[id]
  }
  let added = 0
  for (const script of incoming) {
    let index = scripts.findIndex((entry) => entry.scriptName === script.scriptName && ownedBySource(entry))
    if (index < 0) {
      // 同一来源重导/回填时 id 通常稳定；同 id + 同名且尚无人认领时直接接管。
      index = scripts.findIndex((entry) => entry.id === script.id
        && entry.scriptName === script.scriptName
        && ownerName(entry.id) === undefined)
    }
    if (index < 0 && options.claimUnownedByName) {
      // Claim a legacy global entry only when its content is byte-identical.
      // The pre-ownership table merged by scriptName, so a same-name unowned
      // entry usually carries ANOTHER card's body; claiming it by name would
      // attach this source to foreign content (status panels rendering the
      // wrong card). Different content means "same name, different script":
      // keep the unowned entry for its real source and append a new one.
      index = scripts.findIndex((entry) => entry.scriptName === script.scriptName
        && ownerName(entry.id) === undefined
        && sameRegexContent(entry, script))
    }
    if (index >= 0) {
      const id = scripts[index]!.id
      if (options.replaceExisting) scripts[index] = { ...script, id }
      assign(id)
      continue
    }
    const id = uniqueRegexScriptId(script.id, scripts)
    scripts.push({ ...script, id })
    assign(id)
    added += 1
  }
  return { scripts, cardOwners: owners, ...(preset !== undefined ? { presetOwners: preset } : {}), added }
}

function uniqueRegexScriptId(base: string, scripts: RegexScriptIR[]): string {
  const used = new Set(scripts.map((script) => script.id))
  const seed = base.trim() !== '' ? base : 'regex'
  if (!used.has(seed)) return seed
  let counter = 2
  while (used.has(`${seed}#${counter}`)) counter += 1
  return `${seed}#${counter}`
}

/**
 * v2 → v3 content repair (2026-10-23): the v2 ownership migration claimed an
 * unowned same-name entry by name, so a source could end up owning a body that
 * belonged to another card (old imports merged by scriptName, last writer won).
 * Repair only the unambiguous case: the stored body is byte-identical to
 * ANOTHER source's same-name embedded script and differs from its own source's.
 * A panel-edited copy matches neither and is left alone; id, owner and the
 * user's switches (disabled / placement / depth) are preserved.
 */
function repairForeignRegexContent(
  scripts: RegexScriptIR[],
  sources: Array<{ source: RegexScriptSource; scripts: RegexScriptIR[] }>,
  cardOwners: Record<string, string> | undefined,
  presetOwners: Record<string, string> | undefined,
): RegexScriptIR[] {
  const bySource = new Map(sources.map((entry) => [
    `${entry.source.kind}\u0000${entry.source.name}`,
    entry.scripts,
  ]))
  return scripts.map((script) => {
    const cardOwner = cardOwners?.[script.id]
    const presetOwner = presetOwners?.[script.id]
    const ownerKey = cardOwner !== undefined
      ? `character\u0000${cardOwner}`
      : presetOwner !== undefined ? `preset\u0000${presetOwner}` : undefined
    if (ownerKey === undefined) return script
    const ownScripts = bySource.get(ownerKey)
    const own = ownScripts?.find((candidate) => candidate.scriptName === script.scriptName)
    if (own === undefined || sameRegexContent(script, own)) return script
    const foreign = [...bySource.entries()].some(([key, candidates]) => key !== ownerKey
      && candidates.some((candidate) => candidate.scriptName === script.scriptName && sameRegexContent(script, candidate)))
    if (!foreign) return script
    return {
      ...script,
      findRegex: own.findRegex,
      replaceString: own.replaceString,
      trimStrings: [...(own.trimStrings ?? [])],
    }
  })
}

/** 按 scriptName 合并脚本；同名覆盖，新名追加（保持既有顺序）。 */
function mergeRegexScripts(current: RegexScriptIR[], imported: RegexScriptIR[]): RegexScriptIR[] {
  const merged = [...current]
  for (const script of imported) {
    const index = merged.findIndex((item) => item.scriptName === script.scriptName)
    if (index >= 0) merged[index] = script
    else merged.push(script)
  }
  return merged
}

export function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  // Reject dot segments before they reach path.join: `..` would escape the data
  // root (deleteCharacter recursively removes chats/<name>) and `.` would target
  // the chats directory itself, wiping every chat.
  if (cleaned === '.' || cleaned === '..') throw new Error(`invalid file name '${name}'`)
  return cleaned.length > 0 ? cleaned.slice(0, 120) : '_unnamed'
}

/**
 * Validates a caller-supplied name for an explicit RENAME or creation write.
 *
 * `safeFileName` rewrites names for READ compatibility with data already on disk,
 * which makes it non-injective: `a/b` and `a_b` address the same file, two names
 * differing past the 120-character cut collide, and a name of only dots or spaces
 * still yields a file. A rename moves an existing entity onto a new file, so the
 * new name must be the caller's name verbatim; this accepts only then, and also
 * rejects the terminal `.` that `safeFileName` passes through unchanged.
 *
 * Not used for imports: a third-party card or book whose display name contains
 * `/` or `?` must still land somewhere, and `assertStemFree` protects the file it
 * lands on instead.
 */
export function assertNewFileName(name: string, label: string): string {
  const stem = safeFileName(name)
  const reason = stem !== name
    ? 'it must be 1-120 characters, must not contain \\ / : * ? " < > | or control characters, and must not start or end with a space'
    : name.endsWith('.')
      ? 'it must not end with a dot'
      : undefined
  if (reason !== undefined) {
    throw new Error(`${label} '${name}' is not a safe file name: ${reason}`)
  }
  return stem
}

/** Session world overlay file: `{ version: 1, worlds: { [worldName]: WorldBookIR } }`. */
interface ChatWorldsFile {
  version: 1
  worlds: Record<string, WorldBookIR>
}

/**
 * Parses the per-chat world overlay. A corrupted file must fail loudly with its
 * path: silently falling back to the base world would make scripts believe their
 * writes landed while the chat keeps reading different lore.
 */
function parseChatWorldsFile(file: string, bytes: Uint8Array): ChatWorldsFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch (cause) {
    throw new Error(`chat world book file is not valid JSON: ${file}`, { cause })
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed['worlds'])) {
    throw new Error(`chat world book file has an invalid shape (expected { version, worlds }): ${file}`)
  }
  const worlds: Record<string, WorldBookIR> = {}
  for (const [name, raw] of Object.entries(parsed['worlds'])) {
    if (!isPlainRecord(raw) || !Array.isArray(raw['entries'])) {
      throw new Error(`chat world book '${name}' has an invalid shape (expected { name, entries: [] }): ${file}`)
    }
    const entries = raw['entries'].map((entry: unknown, index: number) => {
      if (!isPlainRecord(entry)) {
        throw new Error(`chat world book '${name}' entry ${index} must be an object: ${file}`)
      }
      return normalizeEntry(entry)
    })
    worlds[name] = {
      name,
      entries,
      ...(isPlainRecord(raw['extra']) ? { extra: raw['extra'] } : {}),
    }
  }
  return { version: 1, worlds }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Session regex overlay: one script array per JSR source scope. */
export interface ChatRegexScriptsFile {
  global?: unknown[]
  character?: unknown[]
  preset?: unknown[]
}

/** Session script-tree overlay: `{ version: 1, scriptTrees: unknown[] }`. */
export interface ChatScriptsFile {
  version: 1
  scriptTrees: unknown[]
  /** v2: per-source trees (global / preset / character) plus script-container state. */
  trees?: {
    character?: unknown[]
    preset?: Record<string, unknown[]>
    global?: unknown[]
  }
  scriptVariables?: Record<string, Record<string, unknown>>
  presets?: Record<string, Record<string, unknown>>
  personas?: Record<string, Record<string, unknown>>
  /**
   * v3: per-chat regex overlay. A present scope shadows that source's base
   * scripts for this chat only; the base regex assets stay read-only.
   */
  regexScripts?: ChatRegexScriptsFile
}

/**
 * Validates the per-chat regex overlay. Every present scope must be an array of
 * script objects; an unknown scope fails loudly so a typo cannot silently drop
 * a session write on the next read.
 */
function parseChatRegexScripts(file: string, raw: unknown): ChatRegexScriptsFile | undefined {
  if (raw === undefined) return undefined
  if (!isPlainRecord(raw)) {
    throw new Error(`chat script tree file regexScripts must be an object: ${file}`)
  }
  const scripts: ChatRegexScriptsFile = {}
  for (const [scope, list] of Object.entries(raw)) {
    if (scope !== 'global' && scope !== 'character' && scope !== 'preset') {
      throw new Error(`chat script tree file regexScripts has an unsupported scope '${scope}' (expected global, character, preset): ${file}`)
    }
    if (!Array.isArray(list)) {
      throw new Error(`chat script tree file regexScripts.${scope} must be an array: ${file}`)
    }
    list.forEach((script, index) => {
      if (!isPlainRecord(script)) {
        throw new Error(`chat script tree file regexScripts.${scope}[${index}] must be an object: ${file}`)
      }
    })
    if (scope === 'global') scripts.global = list
    else if (scope === 'character') scripts.character = list
    else scripts.preset = list
  }
  return scripts
}

/** Rejects malformed overlay payloads before they reach the chat directory. */
function validateJsrOverlay(overlay: ChatScriptsFile, file: string): void {
  const checkTrees = (nodes: unknown[], label: string): void => {
    if (!Array.isArray(nodes)) throw new Error(`${label} must be an array of script nodes: ${file}`)
    nodes.forEach((node, index) => {
      if (!isPlainRecord(node)) throw new Error(`${label}[${index}] must be an object: ${file}`)
    })
  }
  checkTrees(overlay.scriptTrees, 'scriptTrees')
  if (overlay.trees?.character !== undefined) checkTrees(overlay.trees.character, 'trees.character')
  if (overlay.trees?.global !== undefined) checkTrees(overlay.trees.global, 'trees.global')
  if (overlay.trees?.preset !== undefined) {
    for (const [name, nodes] of Object.entries(overlay.trees.preset)) checkTrees(nodes, `trees.preset.${name}`)
  }
  for (const [key, table] of [['scriptVariables', overlay.scriptVariables], ['presets', overlay.presets], ['personas', overlay.personas]] as const) {
    if (table === undefined) continue
    for (const [name, value] of Object.entries(table)) {
      if (!isPlainRecord(value)) throw new Error(`${key}.${name} must be an object: ${file}`)
    }
  }
  parseChatRegexScripts(file, overlay.regexScripts)
}

/**
 * Parses the per-chat script-tree overlay. Corrupted JSON or a non-array node
 * list fails loudly with its path: silently falling back to the card original
 * would hide the fact that a GM-panel edit was lost.
 */
function parseChatScriptsFile(file: string, bytes: Uint8Array): ChatScriptsFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch (cause) {
    throw new Error(`chat script tree file is not valid JSON: ${file}`, { cause })
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed['scriptTrees'])) {
    throw new Error(`chat script tree file has an invalid shape (expected { version, scriptTrees: [] }): ${file}`)
  }
  const scriptTrees = parsed['scriptTrees'].map((node, index) => {
    if (!isPlainRecord(node)) {
      throw new Error(`chat script tree file node ${index} must be an object: ${file}`)
    }
    return node
  })
  const trees = isPlainRecord(parsed['trees']) ? parsed['trees'] : undefined
  if (trees !== undefined) {
    if (trees['character'] !== undefined && !Array.isArray(trees['character'])) {
      throw new Error(`chat script tree file trees.character must be an array: ${file}`)
    }
    if (trees['global'] !== undefined && !Array.isArray(trees['global'])) {
      throw new Error(`chat script tree file trees.global must be an array: ${file}`)
    }
    if (trees['preset'] !== undefined && !isPlainRecord(trees['preset'])) {
      throw new Error(`chat script tree file trees.preset must be an object: ${file}`)
    }
  }
  const regexScripts = parseChatRegexScripts(file, parsed['regexScripts'])
  return {
    version: 1,
    scriptTrees,
    ...(trees === undefined ? {} : { trees: trees as ChatScriptsFile['trees'] }),
    ...(isPlainRecord(parsed['scriptVariables']) ? { scriptVariables: parsed['scriptVariables'] as ChatScriptsFile['scriptVariables'] } : {}),
    ...(isPlainRecord(parsed['presets']) ? { presets: parsed['presets'] as ChatScriptsFile['presets'] } : {}),
    ...(isPlainRecord(parsed['personas']) ? { personas: parsed['personas'] as ChatScriptsFile['personas'] } : {}),
    ...(regexScripts === undefined ? {} : { regexScripts }),
  }
}

function timestamp(): string {
  const d = new Date()
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}@${pad(d.getHours())}h ${pad(d.getMinutes())}m ${pad(d.getSeconds())}s ${pad(d.getMilliseconds(), 3)}ms`
}

function safeChatFileName(name: string): string {
  if (!isChatId(name)) throw new Error('invalid chat id')
  return name
}

function chatBytes(log: ChatLogIR): Uint8Array {
  return new Uint8Array(Buffer.from(serializeChatLog(log), 'utf8'))
}

function chatRevision(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('base64url')
}

/**
 * Deep copy of one chat snapshot.
 *
 * `structuredClone` is the obvious choice, but it runs the full V8 serializer
 * path: on a 4,000-message / 3.2 MB chat it costs ~5.8 ms, as much as the
 * read+parse+sha256 it replaces (~7.0 ms, measured 2026-10-29 on this repo),
 * which would erase the cache's win. Chat data is always `JSON.parse` output,
 * so this narrower walk (arrays, plain objects, primitives) is equivalent for
 * it and costs ~0.9 ms. A `__proto__` key is written as an own data property
 * so a crafted chat line cannot turn the copy into a prototype assignment.
 */
function cloneChatSnapshot(snapshot: ChatSnapshot): ChatSnapshot {
  return {
    chat: {
      header: cloneChatRecord(snapshot.chat.header),
      // Rows go through the value cloner, not the record cloner: a legacy or
      // damaged line can parse as an array, and `Object.keys` on it would turn
      // the cached copy into a plain object — a cache hit would then return a
      // different shape than a miss.
      messages: snapshot.chat.messages.map((message) => cloneChatValue(message) as typeof message),
    },
    revision: snapshot.revision,
  }
}

function cloneChatRecord<T extends object>(value: T): T {
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    const clone = cloneChatValue((value as Record<string, unknown>)[key])
    if (key === '__proto__') {
      Object.defineProperty(copy, key, { value: clone, enumerable: true, writable: true, configurable: true })
    } else {
      copy[key] = clone
    }
  }
  return copy as T
}

function cloneChatValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneChatValue)
  if (typeof value === 'object' && value !== null) return cloneChatRecord(value)
  return value
}

/** One chat read plus the fingerprint that describes exactly those bytes. */
interface ReadChatFile {
  bytes: Uint8Array
  /** Absent when the file kept moving; such a read is served but not cached. */
  fingerprint?: ChatFileFingerprint
}

/** `fs.stat` for one chat file; only a missing file is `undefined`. */
async function statChatFile(file: string): Promise<ChatFileFingerprint | undefined> {
  try {
    const stat = await fs.stat(file)
    return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw cause
  }
}

function sameChatFingerprint(left: ChatFileFingerprint, right: ChatFileFingerprint): boolean {
  return left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.ino === right.ino
}

/**
 * Matches a cached state fingerprint against the current one.
 *
 * Both absent means "state.json did not exist when the cache was filled"; one
 * absent and one present (file created or removed) is always a change.
 */
function sameOptionalFingerprint(
  left: ChatFileFingerprint | undefined,
  right: ChatFileFingerprint | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  return sameChatFingerprint(left, right)
}

/**
 * Freezes a value graph in place.
 *
 * The store hands every caller one shared object per file version instead of a
 * per-call copy: structuredClone on the 3.3 MB state costs ~3.5 ms, which is
 * the read this cache exists to remove. Freezing turns a caller that mutates a
 * result into a loud TypeError in strict mode instead of silently corrupting
 * every later read. Values reaching here are JSON-parsed (acyclic plain objects
 * and arrays), so the walk is bounded by the document depth.
 */
function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  return value
}

/**
 * Reads a chat file together with a fingerprint that is guaranteed to describe
 * the bytes that were read: `stat` runs on both sides of `readFile` and the
 * pair is accepted only when it did not move. Without the second stat, a write
 * landing between read and stat would cache the old parse under the new mtime,
 * and every later read would serve stale content as fresh.
 */
async function readChatFile(file: string): Promise<ReadChatFile | undefined> {
  let last: Uint8Array | undefined
  for (let attempt = 0; attempt < CHAT_SNAPSHOT_READ_ATTEMPTS; attempt += 1) {
    const before = await statChatFile(file)
    if (before === undefined) return last === undefined ? undefined : { bytes: last }
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await fs.readFile(file))
    } catch (cause) {
      // The file vanished between `stat` and `readFile`: that is a missing
      // file, not a corrupt one, so the read path keeps its `undefined`
      // contract instead of surfacing a raw ENOENT.
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
        return last === undefined ? undefined : { bytes: last }
      }
      throw cause
    }
    const after = await statChatFile(file)
    if (after !== undefined && after.size === bytes.byteLength && sameChatFingerprint(before, after)) {
      return { bytes, fingerprint: after }
    }
    last = bytes
  }
  // An external writer kept replacing the file: serve a fresh parse without
  // caching. The next read retries instead of trusting an unverifiable pair.
  return last === undefined ? undefined : { bytes: last }
}

/**
 * Reads one state file, reusing the cached parse when its fingerprint still
 * describes the file on disk.
 *
 * `verified` is false when the bytes could not be pinned to one fingerprint
 * (the file kept moving); the caller then serves that parse but caches nothing.
 */
async function loadStateFile<T>(
  file: string,
  fingerprint: ChatFileFingerprint | undefined,
  cached: StateFileEntry<T> | undefined,
  parse: (file: string, bytes: Uint8Array) => T,
): Promise<{ entry: StateFileEntry<T>; verified: boolean }> {
  if (cached !== undefined && sameOptionalFingerprint(cached.fingerprint, fingerprint)) {
    return { entry: cached, verified: true }
  }
  const read = await readChatFile(file)
  if (read === undefined) return { entry: {}, verified: true }
  return {
    entry: { fingerprint: read.fingerprint, payload: parse(file, read.bytes) },
    verified: read.fingerprint !== undefined,
  }
}

/** Own-key test that keeps a stored `undefined` distinct from a missing key. */
function hasOwnStateKey(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/**
 * Parses one state file. The error names the file and the table it holds, so a
 * hand edit that broke one slice does not read like "state is corrupt".
 */
function parseStateFileJson(file: string, bytes: Uint8Array, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch (cause) {
    throw new Error(`${label} is not valid JSON: ${file}`, { cause })
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`${label} has an invalid shape (expected a JSON object): ${file}`)
  }
  return parsed
}

function parseStateLightFile(file: string, bytes: Uint8Array): Record<string, unknown> {
  return parseStateFileJson(file, bytes, 'tavern state file')
}

function parseRegexScriptsSlice(file: string, bytes: Uint8Array): RegexScriptsSlice {
  const parsed = parseStateFileJson(file, bytes, 'tavern regex slice')
  const version = parsed['version']
  if (version !== STATE_SLICE_VERSION) {
    throw new Error(
      `tavern regex slice has unsupported version ${String(version)} (expected ${STATE_SLICE_VERSION}): ${file}`,
    )
  }
  return {
    version: STATE_SLICE_VERSION,
    ...(hasOwnStateKey(parsed, 'regexScripts') ? { regexScripts: parsed['regexScripts'] } : {}),
    ...(hasOwnStateKey(parsed, 'regexScriptOwners') ? { regexScriptOwners: parsed['regexScriptOwners'] } : {}),
    ...(hasOwnStateKey(parsed, 'regexScriptPresetOwners')
      ? { regexScriptPresetOwners: parsed['regexScriptPresetOwners'] }
      : {}),
  }
}

function parseFrontendStorageSlice(file: string, bytes: Uint8Array): FrontendStorageSlice {
  const parsed = parseStateFileJson(file, bytes, 'tavern frontend storage slice')
  const version = parsed['version']
  if (version !== STATE_SLICE_VERSION) {
    throw new Error(
      `tavern frontend storage slice has unsupported version ${String(version)} (expected ${STATE_SLICE_VERSION}): ${file}`,
    )
  }
  return {
    version: STATE_SLICE_VERSION,
    ...(hasOwnStateKey(parsed, 'frontendStorage') ? { frontendStorage: parsed['frontendStorage'] } : {}),
  }
}

/**
 * Merges state.json with its slices into the payload normalizeState reads.
 *
 * CONTRACT: a slice wins over the same key still embedded in state.json, and a
 * slice owns its whole group — an absent ownership map in the slice means "no
 * map", never "keep the one state.json has".
 *
 * This is not "newer bytes win", it is "the slice is the only copy": the two
 * sources cannot be reconciled, and a merge would silently pick a loser.
 *
 * - Every write lands its slices before state.json, so a crash between the two
 *   leaves the slice ahead and the embedded table stale: the slice is newer.
 * - An old process still running on a pre-split binary writes the whole table
 *   back into state.json and never touches the slices: there the embedded table
 *   is newer, and it is byte-for-byte indistinguishable from the crash window
 *   above (same slice bytes, same embedded keys, no version marker to tell the
 *   two apart). Preferring the embedded table would silently roll a completed
 *   migration back instead.
 *
 * Whichever rule is picked, one of the two windows loses its newer copy, so the
 * rule is fixed instead of guessed: the slice wins, always, and an upgrade must
 * stop the old process before the new one writes (see the decision doc,
 * "升级窗口与恢复语义"). A merge that tried to be clever here (per-key
 * timestamps, union tables) would invent a third answer that is right in
 * neither window.
 */
function assembleStatePayload(
  light: Record<string, unknown> | undefined,
  regex: RegexScriptsSlice | undefined,
  frontend: FrontendStorageSlice | undefined,
): Partial<TavernState> {
  const merged: Record<string, unknown> = { ...(light ?? {}) }
  if (regex !== undefined) {
    for (const key of REGEX_SLICE_KEYS) delete merged[key]
    if (hasOwnStateKey(regex, 'regexScripts')) merged['regexScripts'] = regex.regexScripts
    if (hasOwnStateKey(regex, 'regexScriptOwners')) merged['regexScriptOwners'] = regex.regexScriptOwners
    if (hasOwnStateKey(regex, 'regexScriptPresetOwners')) {
      merged['regexScriptPresetOwners'] = regex.regexScriptPresetOwners
    }
  }
  if (frontend !== undefined) {
    delete merged['frontendStorage']
    if (hasOwnStateKey(frontend, 'frontendStorage')) merged['frontendStorage'] = frontend.frontendStorage
  }
  return merged as Partial<TavernState>
}

/**
 * Which large tables state.json still embeds.
 *
 * A write of any kind must then materialize both slices: the light payload
 * strips these keys, so skipping a slice would delete the table it holds.
 */
function legacyStateKeys(light: Record<string, unknown> | undefined): { regex: boolean; frontend: boolean } {
  if (light === undefined) return { regex: false, frontend: false }
  return {
    regex: REGEX_SLICE_KEYS.some((key) => hasOwnStateKey(light, key)),
    frontend: hasOwnStateKey(light, 'frontendStorage'),
  }
}

/**
 * Which slices the next write must (re)materialize.
 *
 * True in two situations:
 * - state.json still embeds the table (a file that predates the split), and
 * - state.json is missing while its slice file exists: the read reports a fresh
 *   install, so those bytes are orphans of a first write that died before its
 *   commit point and must be replaced by the values the write is committing.
 *
 * Leaving either slice in place would let the next read prefer bytes that the
 * write just reported as gone — the value on disk would contradict the value the
 * write returned.
 */
function slicesToMaterialize(
  light: Record<string, unknown> | undefined,
  regexSliceFound: boolean,
  frontendSliceFound: boolean,
): { regex: boolean; frontend: boolean } {
  if (light !== undefined) return legacyStateKeys(light)
  return { regex: regexSliceFound, frontend: frontendSliceFound }
}

/** state.json payload: every state key except the tables that live in slices. */
function withoutStateSlices(state: TavernState): Record<string, unknown> {
  const light: Record<string, unknown> = { ...state }
  for (const key of REGEX_SLICE_KEYS) delete light[key]
  delete light['frontendStorage']
  return light
}

/**
 * The regex slice payload. An absent ownership map is omitted rather than
 * written as `{}`: normalizeState reads "missing" as "run the ownership
 * migration once", while `{}` means "migrated, nothing belongs to anyone".
 */
function toRegexScriptsSlice(state: TavernState): RegexScriptsSlice {
  return {
    version: STATE_SLICE_VERSION,
    regexScripts: state.regexScripts,
    ...(state.regexScriptOwners === undefined ? {} : { regexScriptOwners: state.regexScriptOwners }),
    ...(state.regexScriptPresetOwners === undefined
      ? {}
      : { regexScriptPresetOwners: state.regexScriptPresetOwners }),
  }
}

function toFrontendStorageSlice(state: TavernState): FrontendStorageSlice {
  return {
    version: STATE_SLICE_VERSION,
    ...(state.frontendStorage === undefined ? {} : { frontendStorage: state.frontendStorage }),
  }
}

function jsonBytes(obj: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(obj, null, 2), 'utf8'))
}
