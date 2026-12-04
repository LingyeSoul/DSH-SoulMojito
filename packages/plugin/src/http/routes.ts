// Explicit route table for the top-level API domains. Each entry owns one
// prefix family. Table position is behavior: PRE_STORE_ROUTES run before the
// Tavern store is opened, EARLY_STORE_ROUTES run immediately after it, and
// STORE_ROUTES carry the post-store domain branches in their old if-chain
// order.

import type { TavernStore } from '../../../tavern-store/src/index.js'
import { handleGamesApi, isGamesRoute } from '../games/http.js'
import type { PluginContext } from '../host-contract.js'
import { getGamesServicePromise, getImRuntime } from '../runtime.js'
import { handleAgentTavernBodyApi } from './body-api.js'
import { handleDataBankRoute } from './data-bank-routes.js'
import {
  handleCharacterImportRoute,
  handlePresetImportRoute,
  handlePresetReadRoute,
  handlePresetUpdateRoute,
  handleWorldImportRoute,
} from './asset-import-routes.js'
import {
  handleCharacterDeleteRoute,
  handleCharacterExportRoute,
  handleCharacterUpdateRoute,
} from './character-routes.js'
import { handleBackupExportRoute, handleBackupImportRoute } from './backup-routes.js'
import {
  handleChatRoute,
  handleGenerateRoute,
  handleTavernScriptRoute,
} from './chat-generation-routes.js'
import {
  handleAuditRoute,
  handleAvatarRoute,
  handleCharacterReadRoute,
  handleCompactRoute,
  handleProjectionReplayRoute,
  handleProjectionRoute,
} from './domain-routes.js'
import {
  handleCardScriptsRoute,
  handleDisplayRoute,
  handleFrontendGenerateRoute,
  handleFrontendLatestRoute,
  handleFrontendStorageRoute,
  handleHelperBindRoute,
  handleHelperRoute,
  handleHelperUnbindRoute,
  handleIdbGetRoute,
  handleIdbPutRoute,
} from './frontend-routes.js'
import {
  handleCandidatesRoute,
  handleMvuRoute,
  handlePreviewRoute,
} from './generation-variable-routes.js'
import { handleImApi } from './im.js'
import type { HttpRequest, HttpResponse } from './io.js'
import { handleModsApi } from './mods.js'
import { handleNovelsApi } from './novel.js'
import { handleGuidesApi, handleScriptApi } from './panel.js'
import {
  handleMemoryEmbedRoute,
  handleMemoryMaintenanceRoute,
  handlePromptsRoute,
  handleWorkbenchRoute,
} from './panel-management-routes.js'
import {
  handleModelsRoute,
  handleModelSelectionRoute,
  handleStateUpdateRoute,
} from './panel-state-routes.js'
import {
  handleGroupCreateRoute,
  handleGroupDeleteRoute,
  handleGroupsListRoute,
  handleGroupUpdateRoute,
  handlePersonaAvatarRoute,
  handlePersonaDeleteRoute,
  handlePersonaImportRoute,
  handlePersonaUpdateRoute,
} from './persona-group-routes.js'
import { handleBootstrapApi, handleBootstrapInitApi, handleStateSlicesApi, handleStoreRevisionApi } from './read-routes.js'
import { handleQuickRepliesRoute } from './quick-replies-routes.js'
import {
  handleBindingCreateRoute,
  handleBindingDeleteRoute,
  handleBindingsPruneRoute,
  handleBranchRoute,
  handleChatCheckpointRoute,
  handleChatCheckpointsRoute,
  handleChatCreateRoute,
  handleChatDuplicateRoute,
  handleChatExportRoute,
  handleChatGreetingRoute,
  handleChatImportRoute,
  handleChatsListRoute,
} from './session-routes.js'
import {
  handlePresetDeleteRoute,
  handlePresetExportRoute,
  handleWorldDeleteRoute,
  handleWorldExportRoute,
  handleWorldReadRoute,
  handleWorldUpdateRoute,
} from './world-preset-routes.js'
import {
  handleRegexImportRoute,
  handleRegexReadRoute,
  handleRegexSyncCardsRoute,
  handleRegexSyncPresetsRoute,
  handleRegexUpdateRoute,
  handleVariablesReadRoute,
  handleVariablesUpdateRoute,
} from './variables-regex-routes.js'
import { handleUpdateApi } from './update.js'

export interface RouteContext {
  readonly ctx: PluginContext
  readonly req: HttpRequest
  readonly res: HttpResponse
  readonly url: URL
  readonly route: string
  readonly method: string
}

export interface StoreRouteContext extends RouteContext {
  readonly db: TavernStore
}

export interface RouteEntry<C extends RouteContext> {
  readonly name: string
  readonly matches: (route: string, method: string) => boolean
  readonly handle: (context: C) => Promise<void>
}

export const PRE_STORE_ROUTES: readonly RouteEntry<RouteContext>[] = [
  // Self-update answers even when the store cannot open; upgrading is the way
  // out of a broken data or compatibility state.
  {
    name: 'update',
    matches: (route, _method) => route === 'update' || route.startsWith('update/'),
    handle: ({ ctx, req, res, url, route, method }) => handleUpdateApi(ctx, req, res, url, route, method),
  },
  // The games bridge keeps its own games/ directory and session storage, so it
  // must not wait for the Tavern store either.
  {
    name: 'games',
    matches: (route, _method) => isGamesRoute(route),
    handle: ({ req, res, url, route, method }) => handleGamesApi({
      resolveService: () => getGamesServicePromise(),
      req,
      res,
      url,
      route,
      method,
    }),
  },
]

export const EARLY_STORE_ROUTES: readonly RouteEntry<StoreRouteContext>[] = [
  // IM management stays reachable while channels are offline; a disabled or
  // unmounted runtime reports its reasons instead of failing the panel.
  {
    name: 'im',
    matches: (route, _method) => route === 'im' || route.startsWith('im/'),
    handle: ({ req, res, url, route, method, db }) => handleImApi(req, res, url, route, method, db, getImRuntime()),
  },
  // Panel reads: bootstrap is the light first read, store-revision the change
  // watermark polled while the page is visible, and state-slices the heavy
  // regex table fetched when its section first mounts. Method gating stays in
  // `matches`, so a non-GET request falls through to the unchanged if-chain.
  {
    name: 'bootstrap',
    matches: (route, method) => method === 'GET' && route === 'bootstrap',
    handle: ({ ctx, res, db }) => handleBootstrapApi(ctx, res, db),
  },
  // One-shot session-open write (workspace dirs + regex ownership migration);
  // POST keeps the mutation out of a GET so a cross-site navigation cannot
  // drive it.
  {
    name: 'bootstrap-init',
    matches: (route, method) => method === 'POST' && route === 'bootstrap/init',
    handle: ({ res, db }) => handleBootstrapInitApi(res, db),
  },
  {
    name: 'store-revision',
    matches: (route, method) => method === 'GET' && route === 'store-revision',
    handle: ({ res, db }) => handleStoreRevisionApi(res, db),
  },
  {
    name: 'state-slices',
    matches: (route, method) => method === 'GET' && route === 'state-slices',
    handle: ({ res, db }) => handleStateSlicesApi(res, db),
  },
]

export const STORE_ROUTES: readonly RouteEntry<StoreRouteContext>[] = [
  // Read-only projections and one-shot host commands. Method gating stays in
  // `matches`, so a wrong-method request keeps falling through to the chain.
  {
    name: 'avatar',
    matches: (route, method) => method === 'GET' && route.startsWith('avatar/'),
    handle: ({ db, res, route }) => handleAvatarRoute(db, res, route),
  },
  {
    name: 'character-read',
    matches: (route, method) => method === 'GET' && route.startsWith('character/'),
    handle: ({ db, res, route }) => handleCharacterReadRoute(db, res, route),
  },
  {
    name: 'projection',
    matches: (route, method) => method === 'GET' && route === 'projection',
    handle: ({ res, url }) => handleProjectionRoute(res, url),
  },
  {
    name: 'projection-replay',
    matches: (route, method) => method === 'POST' && route === 'projection/replay',
    handle: ({ ctx, db, req, res, url }) => handleProjectionReplayRoute(ctx, db, req, res, url),
  },
  {
    name: 'compact',
    matches: (route, method) => method === 'POST' && route === 'compact',
    handle: ({ ctx, req, res, url }) => handleCompactRoute(ctx, req, res, url),
  },
  // 持续指引（提案 0009）：guide 属于单局聊天，随 chat_metadata 持久化；
  // 读写走 getChatSnapshot + saveChat 的 revision CAS，与聊天写路径一致。
  // 路径段解码与 character/ 前缀路由同款 decodeURIComponent（角色名可含空格/中文）。
  {
    name: 'guides',
    matches: (route, method) => (method === 'GET' || method === 'POST' || method === 'DELETE') && route.startsWith('guides/'),
    handle: ({ req, res, route, method, db }) => handleGuidesApi(req, res, route, method, db),
  },
  // ---- 剧本游玩（提案 0014 P1）----
  // 剧本库：TXT/MD 素材分块存 <tavern>/scripts/<name>/script.json；绑定在卡
  // data.extensions.agentTavern.scriptId（一对一）；进度在 chat_metadata.scriptProgress，
  // 由生成链路的对齐推进写。进度是展示不是跳章（§4）：没有写进度的路由。
  {
    name: 'script',
    matches: (route, method) => (method === 'GET' || method === 'POST')
      && (route === 'scripts' || route === 'script/import' || route === 'script/bind' || route === 'script/unbind' || route.startsWith('script/')),
    handle: ({ req, res, route, method, db }) => handleScriptApi(req, res, route, method, db),
  },
  {
    name: 'agent-tavern-audit',
    matches: (route, method) => method === 'GET' && route === 'agent-tavern/audit',
    handle: ({ db, res, url }) => handleAuditRoute(db, res, url),
  },
  // ---- AgentTavern body operations (proposal 0021 §7.3) ----
  // GET is a display lookup with a stable empty body (never 500 for a cold or
  // unprojected session); mutations are serialized inside the runtime's
  // per-session `withBodyLock`, so no outer lock is taken here.
  {
    name: 'body',
    matches: (route, method) => ((method === 'GET' || method === 'PUT') && route === 'body')
      || (method === 'POST' && (route === 'body/regenerate' || route === 'body/select')),
    handle: ({ ctx, db, req, res, url, route, method }) => handleAgentTavernBodyApi(ctx, db, req, res, url, route, method),
  },
  // Novel and mod surfaces own their subpaths; the outer table only decides
  // that the family belongs to them.
  {
    name: 'novels',
    matches: (route, _method) => route === 'novels' || route.startsWith('novels/'),
    handle: ({ ctx, req, res, url, route, method }) => handleNovelsApi(ctx, req, res, url, route, method),
  },
  // ---- Mod 管理面与子路由（提案 0015 §3.2/§3.3 P1）----
  // 管理面（GET mods / POST mods/state / enable|disable|reload）在任一层关闭时
  // 仍可用（否则用户无法再打开）；Mod 子路由（mods/<id>/<path>）在任一层关闭、
  // 未装载或无此路由时一律 404，与未知路由不可区分。
  {
    name: 'mods',
    matches: (route, _method) => route === 'mods' || route.startsWith('mods/'),
    handle: ({ ctx, req, res, url, route, method }) => handleModsApi(ctx, req, res, url, route, method),
  },
  // Character writes and exports are post-store; method gating stays in
  // `matches`, so a non-matching request falls through to the unchanged chain.
  {
    name: 'character-write',
    matches: (route, method) => method === 'PUT' && route.startsWith('character/'),
    handle: ({ db, req, res, route }) => handleCharacterUpdateRoute(db, req, res, route),
  },
  {
    name: 'character-delete',
    matches: (route, method) => method === 'DELETE' && route === 'character',
    handle: ({ db, res, url }) => handleCharacterDeleteRoute(db, res, url),
  },
  {
    name: 'character-export',
    matches: (route, method) => method === 'GET' && route.startsWith('export/character/'),
    handle: ({ db, res, route }) => handleCharacterExportRoute(db, res, route),
  },
  // Model catalog and the bulk state patch; these sat before persona/group in
  // the old if-chain, so they keep that position here.
  {
    name: 'models',
    matches: (route, method) => method === 'GET' && route === 'models',
    handle: ({ ctx, res }) => handleModelsRoute(ctx, res),
  },
  {
    name: 'model',
    matches: (route, method) => method === 'POST' && route === 'model',
    handle: ({ db, req, res }) => handleModelSelectionRoute(db, req, res),
  },
  {
    name: 'state',
    matches: (route, method) => method === 'POST' && route === 'state',
    handle: ({ ctx, db, req, res }) => handleStateUpdateRoute(ctx, db, req, res),
  },
  // Asset imports and preset writes; the old if-chain placed them before
  // persona/group, so they keep that position here.
  {
    name: 'character-import',
    matches: (route, method) => method === 'POST' && route === 'import/character',
    handle: ({ db, req, res }) => handleCharacterImportRoute(db, req, res),
  },
  {
    name: 'world-import',
    matches: (route, method) => method === 'POST' && route === 'import/world',
    handle: ({ db, req, res }) => handleWorldImportRoute(db, req, res),
  },
  {
    name: 'preset-import',
    matches: (route, method) => method === 'POST' && route === 'import/preset',
    handle: ({ db, req, res }) => handlePresetImportRoute(db, req, res),
  },
  {
    name: 'preset-read',
    matches: (route, method) => method === 'GET' && route.startsWith('preset/'),
    handle: ({ db, res, route }) => handlePresetReadRoute(db, res, route),
  },
  {
    name: 'preset-update',
    matches: (route, method) => method === 'PUT' && route.startsWith('preset/'),
    handle: ({ db, req, res, route }) => handlePresetUpdateRoute(db, req, res, route),
  },
  // Persona and group routes are post-store; the table keeps the original
  // if-chain order. Only the write handlers emit asset-saved events.
  {
    name: 'persona-import',
    matches: (route, method) => method === 'POST' && route === 'import/persona',
    handle: ({ db, req, res }) => handlePersonaImportRoute(db, req, res),
  },
  {
    name: 'persona-update',
    matches: (route, method) => method === 'PUT' && route === 'persona',
    handle: ({ db, req, res }) => handlePersonaUpdateRoute(db, req, res),
  },
  {
    name: 'persona-delete',
    matches: (route, method) => method === 'DELETE' && route === 'persona',
    handle: ({ db, res, url }) => handlePersonaDeleteRoute(db, res, url),
  },
  {
    name: 'persona-avatar',
    matches: (route, method) => method === 'GET' && route.startsWith('persona-avatar/'),
    handle: ({ db, res, route }) => handlePersonaAvatarRoute(db, res, route),
  },
  {
    name: 'groups-list',
    matches: (route, method) => method === 'GET' && route === 'groups',
    handle: ({ db, res }) => handleGroupsListRoute(db, res),
  },
  {
    name: 'group-create',
    matches: (route, method) => method === 'POST' && route === 'groups',
    handle: ({ db, req, res }) => handleGroupCreateRoute(db, req, res),
  },
  {
    name: 'group-update',
    matches: (route, method) => method === 'PUT' && route === 'group',
    handle: ({ db, req, res }) => handleGroupUpdateRoute(db, req, res),
  },
  {
    name: 'group-delete',
    matches: (route, method) => method === 'DELETE' && route === 'group',
    handle: ({ db, res, url }) => handleGroupDeleteRoute(db, res, url),
  },
  // Session lifecycle: binding create/delete/prune, chat list/create, branch.
  // These sat after the group routes in the old if-chain.
  {
    name: 'binding-create',
    matches: (route, method) => method === 'POST' && route === 'binding',
    handle: ({ ctx, db, req, res }) => handleBindingCreateRoute(ctx, db, req, res),
  },
  {
    name: 'binding-delete',
    matches: (route, method) => method === 'DELETE' && route === 'binding',
    handle: ({ ctx, db, req, res }) => handleBindingDeleteRoute(ctx, db, req, res),
  },
  {
    name: 'bindings-prune',
    matches: (route, method) => method === 'POST' && route === 'bindings/prune',
    handle: ({ ctx, db, req, res }) => handleBindingsPruneRoute(ctx, db, req, res),
  },
  {
    name: 'chats-list',
    matches: (route, method) => method === 'GET' && route === 'chats',
    handle: ({ db, res, url }) => handleChatsListRoute(db, res, url),
  },
  {
    name: 'chat-create',
    matches: (route, method) => method === 'POST' && route === 'chats',
    handle: ({ db, req, res }) => handleChatCreateRoute(db, req, res),
  },
  {
    name: 'branch',
    matches: (route, method) => method === 'POST' && route === 'branch',
    handle: ({ db, req, res }) => handleBranchRoute(db, req, res),
  },
  // ---- 聊天文件（契约 2026-11-12 §2.5）----
  // 导入/导出/整聊复制/checkpoint/开场白切换。全部 post-store、method gating
  // 留在 `matches`；顺序紧跟 branch（同一聊天生命周期族），不改动其余条目
  // 的相对位置。
  {
    name: 'chat-import',
    matches: (route, method) => method === 'POST' && route === 'import/chat',
    handle: ({ db, req, res }) => handleChatImportRoute(db, req, res),
  },
  {
    name: 'chat-export',
    matches: (route, method) => method === 'GET' && route.startsWith('export/chat/'),
    handle: ({ db, res, route }) => handleChatExportRoute(db, res, route),
  },
  {
    name: 'chat-duplicate',
    matches: (route, method) => method === 'POST' && route === 'duplicate',
    handle: ({ db, req, res }) => handleChatDuplicateRoute(db, req, res),
  },
  {
    name: 'chat-checkpoint',
    matches: (route, method) => method === 'POST' && route === 'checkpoint',
    handle: ({ db, req, res }) => handleChatCheckpointRoute(db, req, res),
  },
  {
    name: 'chat-checkpoints',
    matches: (route, method) => method === 'GET' && route === 'checkpoints',
    handle: ({ db, res, url }) => handleChatCheckpointsRoute(db, res, url),
  },
  {
    name: 'chat-greeting',
    matches: (route, method) => method === 'POST' && route === 'greeting',
    handle: ({ db, req, res }) => handleChatGreetingRoute(db, req, res),
  },
  // Quick Replies（契约 §2.6）：资产读写由 C 的模块独占，这里只按 method 分派。
  {
    name: 'quick-replies-read',
    matches: (route, method) => method === 'GET' && route === 'quick-replies',
    handle: ({ db, req, res, method }) => handleQuickRepliesRoute(db, req, res, method),
  },
  {
    name: 'quick-replies-update',
    matches: (route, method) => method === 'PUT' && route === 'quick-replies',
    handle: ({ db, req, res, method }) => handleQuickRepliesRoute(db, req, res, method),
  },
  // Generation and MVU surface: candidates, preview, retry/undo/status.
  {
    name: 'candidates',
    matches: (route, method) => method === 'POST' && route === 'candidates',
    handle: ({ ctx, db, req, res }) => handleCandidatesRoute(ctx, db, req, res),
  },
  {
    name: 'preview',
    matches: (route, method) => method === 'POST' && route === 'preview',
    handle: ({ ctx, db, req, res }) => handlePreviewRoute(ctx, db, req, res),
  },
  {
    name: 'mvu',
    matches: (route, method) => (method === 'POST' && (route === 'mvu/retry' || route === 'mvu/receipts/undo'))
      || (method === 'GET' && route.startsWith('mvu/status/')),
    handle: ({ db, req, res, route, method }) => handleMvuRoute(db, req, res, route, method),
  },
  // Workbench plans, memory settings/maintenance and the prompt viewer.
  {
    name: 'card-workbench',
    matches: (route, method) => (method === 'POST' && route === 'card-workbench/rename')
      || (method === 'GET' && route === 'card-workbench/plans')
      || (method === 'POST' && route.startsWith('card-workbench/plans/') && route.endsWith('/decision')),
    handle: ({ db, req, res, url, route, method }) => handleWorkbenchRoute(db, req, res, url, route, method),
  },
  {
    name: 'memory-embed',
    matches: (route, method) => ((method === 'GET' || method === 'PUT') && route === 'memory/embed')
      || (method === 'POST' && (route === 'memory/embed/test'
        || route === 'memory/embed/local/install'
        || route === 'memory/embed/local/quantizations')),
    handle: ({ db, req, res, route, method }) => handleMemoryEmbedRoute(db, req, res, route, method),
  },
  {
    name: 'memory-maintenance',
    matches: (route, method) => (method === 'POST' && route === 'memory/maintenance')
      || (method === 'GET' && (route === 'memory/maintenance' || route === 'memory/maintenance/recent')),
    handle: ({ ctx, db, req, res, url, route, method }) => handleMemoryMaintenanceRoute(ctx, db, req, res, url, route, method),
  },
  {
    name: 'prompts',
    matches: (route, method) => method === 'GET' && route === 'prompts',
    handle: ({ res, url }) => handlePromptsRoute(res, url),
  },
  // World-book and preset asset operations; order mirrors the old if-chain.
  {
    name: 'world-read',
    matches: (route, method) => method === 'GET' && route.startsWith('world/'),
    handle: ({ db, res, route }) => handleWorldReadRoute(db, res, route),
  },
  {
    name: 'world-update',
    matches: (route, method) => method === 'PUT' && route.startsWith('world/'),
    handle: ({ db, req, res, route }) => handleWorldUpdateRoute(db, req, res, route),
  },
  {
    name: 'world-export',
    matches: (route, method) => method === 'GET' && route.startsWith('export/world/'),
    handle: ({ db, res, route }) => handleWorldExportRoute(db, res, route),
  },
  {
    name: 'world-delete',
    matches: (route, method) => method === 'DELETE' && route === 'world',
    handle: ({ db, res, url }) => handleWorldDeleteRoute(db, res, url),
  },
  {
    name: 'preset-delete',
    matches: (route, method) => method === 'DELETE' && route === 'preset',
    handle: ({ db, res, url }) => handlePresetDeleteRoute(db, res, url),
  },
  {
    name: 'preset-export',
    matches: (route, method) => method === 'GET' && route.startsWith('export/preset/'),
    handle: ({ db, res, route }) => handlePresetExportRoute(db, res, route),
  },
  // Global variables and regex scripts; order mirrors the old if-chain.
  {
    name: 'variables-read',
    matches: (route, method) => method === 'GET' && route === 'variables',
    handle: ({ db, res }) => handleVariablesReadRoute(db, res),
  },
  {
    name: 'variables-update',
    matches: (route, method) => method === 'PUT' && route === 'variables',
    handle: ({ db, req, res }) => handleVariablesUpdateRoute(db, req, res),
  },
  {
    name: 'regex-read',
    matches: (route, method) => method === 'GET' && route === 'regex',
    handle: ({ db, res }) => handleRegexReadRoute(db, res),
  },
  {
    name: 'regex-update',
    matches: (route, method) => method === 'PUT' && route === 'regex',
    handle: ({ db, req, res }) => handleRegexUpdateRoute(db, req, res),
  },
  {
    name: 'regex-import',
    matches: (route, method) => method === 'POST' && route === 'import/regex',
    handle: ({ db, req, res }) => handleRegexImportRoute(db, req, res),
  },
  {
    name: 'regex-sync-cards',
    matches: (route, method) => method === 'POST' && route === 'regex/sync-cards',
    handle: ({ db, res }) => handleRegexSyncCardsRoute(db, res),
  },
  {
    name: 'regex-sync-presets',
    matches: (route, method) => method === 'POST' && route === 'regex/sync-presets',
    handle: ({ db, res }) => handleRegexSyncPresetsRoute(db, res),
  },
  // Helper binding handshake and the sandboxed frontend reading surface; order
  // mirrors the old if-chain.
  {
    name: 'helper-bind',
    matches: (route, method) => method === 'POST' && route === 'helper/bind',
    handle: ({ db, req, res }) => handleHelperBindRoute(db, req, res),
  },
  {
    name: 'helper-unbind',
    matches: (route, method) => method === 'POST' && route === 'helper/unbind',
    handle: ({ req, res }) => handleHelperUnbindRoute(req, res),
  },
  {
    name: 'helper',
    matches: (route, method) => method === 'POST' && route === 'helper',
    handle: ({ db, req, res }) => handleHelperRoute(req, res, db),
  },
  {
    name: 'frontend-generate',
    matches: (route, method) => method === 'POST' && route === 'frontend/generate',
    handle: ({ db, req, res }) => handleFrontendGenerateRoute(req, res, db),
  },
  {
    name: 'card-scripts',
    matches: (route, method) => method === 'GET' && route === 'card/scripts',
    handle: ({ db, res, url }) => handleCardScriptsRoute(db, res, url),
  },
  {
    name: 'frontend-idb-get',
    matches: (route, method) => method === 'GET' && route === 'frontend/idb/get',
    handle: ({ res, url }) => handleIdbGetRoute(res, url),
  },
  {
    name: 'frontend-idb-put',
    matches: (route, method) => method === 'POST' && route === 'frontend/idb/put',
    handle: ({ req, res, url }) => handleIdbPutRoute(req, res, url),
  },
  {
    name: 'frontend-storage',
    matches: (route, method) => method === 'GET' && route === 'frontend/storage',
    handle: ({ db, res, url }) => handleFrontendStorageRoute(db, res, url),
  },
  {
    name: 'frontend-latest',
    matches: (route, method) => method === 'GET' && route === 'frontend/latest',
    handle: ({ db, res, url }) => handleFrontendLatestRoute(db, res, url),
  },
  {
    name: 'display',
    matches: (route, method) => method === 'GET' && route === 'display',
    handle: ({ db, res, url }) => handleDisplayRoute(db, res, url),
  },
  // `chat/<id>` dispatches GET/PUT/PATCH/DELETE itself; no later branch matches
  // the prefix, so the handler owns the wrong-method 404 as well.
  {
    name: 'chat',
    matches: (route, _method) => route.startsWith('chat/'),
    handle: ({ db, req, res, url, route, method }) => handleChatRoute(db, req, res, url, route, method),
  },
  {
    name: 'generate',
    matches: (route, method) => method === 'POST' && route === 'generate',
    handle: ({ ctx, db, req, res }) => handleGenerateRoute(ctx, req, res, db),
  },
  {
    name: 'script-run',
    matches: (route, method) => method === 'POST' && route === 'script',
    handle: ({ ctx, db, req, res }) => handleTavernScriptRoute(ctx, req, res, db),
  },
  // ---- 整库备份/恢复（Wave 2 契约 §3）----
  // 两个精确路径，与其它前缀族无交集；放在表尾，既有条目的相对求值顺序不动。
  // 导出是整根目录打包（二进制），导入是 base64 body + merge/replace；两者
  // 都先等 store 的写尾巴排空，不在半截补丁上读写。
  {
    name: 'backup-export',
    matches: (route, method) => method === 'GET' && route === 'export/backup',
    handle: ({ db, res }) => handleBackupExportRoute(db, res),
  },
  {
    name: 'backup-import',
    matches: (route, method) => method === 'POST' && route === 'import/backup',
    handle: ({ db, req, res }) => handleBackupImportRoute(db, req, res),
  },
  // ---- 数据银行（Wave 2 契约 §2）----
  // 精确路径族：导入/列表/检索/聊天附件/删除；表尾，既有条目的相对顺序不动。
  {
    name: 'data-bank',
    matches: (route, method) =>
      (method === 'POST' && (route === 'import/data-bank' || route === 'data-bank/search'))
      || (method === 'GET' && route === 'data-bank')
      || (method === 'PUT' && route === 'chat-data-bank')
      || (method === 'DELETE' && route.startsWith('data-bank/')),
    handle: ({ db, req, res, route, method }) => handleDataBankRoute(db, req, res, route, method),
  },
]
