# 全局 DSH 与验证 runtime 升级到 0.3.0-rc.2（宿主 API seam 审计）

> 日期：2026-12-15。状态：已实施。相关：`decisions/2026-11-20-dsh-022-rc5-verification-runtime.md`（上一轮宿主升级）、`decisions/2026-10-18-dsh-021-rc2-compat.md`（bind 全 seam 审计）。

## 用户需求

「帮我更新全局 DSH 版本并且更新本仓库测试用的版本，并且检查本插件对最新版本的兼容性。」

## Problem

全局 `dsh` 与仓库隔离验证 runtime 仍为 `0.2.2-rc.5`，npm `latest` 已到 `0.3.0-rc.2`。0.3.0 不是小版本：宿主把 Session 类与插件记录 seam 拆进 `dsh-session-store`，重写工具注册表（PTC 从 executor 换成 root registry，移除 `when` 条件注册与 `schemas()`），要求 `BasicCompactionEngine` 注入 `sessionProjections`，并且首次把 `dsh-client-ui-primitives` 投递到 runtime（浏览器入口改为 module-loader `lib/client.js`，`MarkdownText` 新增必填 `labels`）。不升验证宿主，插件对最新版的真实兼容性无从证明。

## Decision

- 全局升级：`npm install -g @deepseek-ai/dsh@latest --no-audit --no-fund` → `0.3.0-rc.2`，`dsh --version` 实测为 `0.3.0-rc.2`。
- 隔离 runtime 按原布局重建：取 `@deepseek-ai/dsh@0.3.0-rc.2` tarball 解包为 `.npm-cache/dsh-runtime` 根（保留 dsh 自身 `package.json` 与 `lib/bin.js`）。
  - 0.3.0 的 devDependencies 含尚未发布的 `@deepseek-ai/dsh-llm-mock-server@0.3.0-rc.2`，`npm install --include=dev` 必然解析失败；临时从 runtime 根 `package.json` 删除 `devDependencies` 后执行 `npm install --omit=dev --no-audit --no-fund --ignore-scripts`，再恢复原 `package.json`。得到 664 个安装包 / 387 个 `@deepseek-ai/*` 包（上一轮 695 / 350，包含宿主 dev 测试包）。插件源码、测试与 21 个 gates 的宿主 seam 全部在生产依赖树内。
  - 不新增安装脚本或缓存层；`.npm-cache/` 仍被 gitignore，仓库只提交版本口径、兼容适配、验证证据与决策记录。
- 兼容口径保持「面向最新、旧版本宿主随缘」：新增 0.3.0 分支并保留旧宿主特性检测；旧宿主不再作为承诺面回归。
- 本轮修改插件源码与生成产物；插件版本号 `0.8.1` 不变。

## 宿主 API 审计（0.2.2-rc.5 → 0.3.0-rc.2）

| 面 | 0.3.0 变化 | 处置 |
|---|---|---|
| `dsh-session` / `dsh-session-store` | `Session`、`SessionStore`、`appendPluginRecord`、`pluginRecordOf`、`canonicalHeader`、`foldSurface` 等迁至新包 `dsh-session-store`；`dsh-session` 保留事件/表面校验辅助函数 | `packages/bind/src/host-session.ts` 新增 `resolveHostRecordModule()`，按 `dsh-session` → `dsh-session-store` 探测 plugin-record seam（兼容旧宿主测试替身与 0.3.0）；`body-wiring.ts` / `write-journal.ts` 改用它；`scripts/lib/host-session-persistence.mjs` 的 `SessionStore` 双包探测；`repair-v4-sessions` 仍用 `dsh-session` 的 `KNOWN_SESSION_EVENT_TYPES` 与格式包，不变 |
| `dsh-tools`（PTC） | 移除 `setExecutor` / `selectExecutor` / `definitions` / `scoped` 与 `dsh-tool-executor-ptc`；新增 `setRoot` / `selectBaseRoot` 与 `dsh-tool-registry-ptc` root registry；`PtcToolRegistry` 用捕获的 `ToolStep` 渲染 SDK | `packages/bind/src/ptc.ts` 新增 `root` seam：能力探测、异步预检、`ctx.plugin(@deepseek-ai/dsh-tool-registry-ptc)` 挂载、`declaredBy(toolStep)` / `renderSdk(toolStep)` 渲染 `tools:ptc-only` + `tools:sdk` 到 complete prompt；`agent.ts` 透传 `assembly.toolStep` 并在 prompt viewer 记录每 agent 最近一步 |
| `dsh-tools`（root 卸载） | `tools.setRoot()` 卸载后在该 scope 留下 registry 为空的记录，`selectBaseRoot()` 抛 unavailable，不再回落全局 root | PTC 关闭时在同一 agent scope 重新挂载 `@deepseek-ai/dsh-tool-registry-native` 恢复工具面；用 `WeakMap<scope, nativeInjection>` 记录恢复的 native root，下次开启 PTC 前先释放，保证开关循环可重复 |
| `dsh-tools`（条件注册） | `ToolsService.register(tool, { when })` 参数被移除，条件工具会静默变为始终可见；移除 `schemas()`，新增 `getAll()` | `agent-reasoning.ts` 改用 `tools.restrict({ allow: [] })` 空允许集，一次挂载遮蔽全部继承工具并覆盖后续注册（0.2.2 同样支持）；IM 四个 `im_*` 工具在 0.3.0 按绑定态动态注册/卸载：`agent/created`（serial 等待）先解析绑定，`agent/status`/`agent/disposed` 与 `imPeers` 写入后的 `invalidateImToolBindingCache()` 异步 refresher 同步 live agent；子代理始终不挂 IM 工具 |
| `dsh-compaction-basic` | `BasicCompactionEngine` 构造器注册 answered-route projection，`static inject` 新增 `sessionProjections` | `TavernCompactionCurator` 的 `static inject` 增补 `sessionProjections`；`pressureStateOf` 继续容错读取投影并保留降级日志 |
| `dsh-client-ui-primitives` | 0.3.0 首次投递到 runtime `node_modules`；包根 `lib/index.js` 仅为宿主插件入口，浏览器模块在 `lib/client.js`（module-loader，`exports.X=X` 导出块）；补齐 0.3.0 图标（`Icon*Regular/Medium` 别名）与组件命名；`MarkdownText` 必填 `labels`（复制/代码块/换行/脚注） | `client-vm-mount` gate 优先解析 `lib/client.js` 的 module-loader 导出表（跳过仅导出 `apply` 的宿主根入口），再回退 `lib/index.js` 与前端产物；client 新增 `HostMarkdownText` 包装，按 locale snapshot 缓存并注入稳定 `labels`（新增 zh/en `markdown.*` 词条，复用 `message.copy` / `message.copied`）；Modal 已传 `closeLabel`，Button/Pill/Tooltip/Input/Icon 属性面核对兼容 |
| `dsh-system-prompt` / `dsh-agent-preset-registry` | `AssembleContext` 的 `toolSet` 由 `ToolStep` 取代；`mount(ctx, id?)`、`recompose`、`compositionInventory` 签名保持；complete section 语义保持 | `agent.ts` 同时透传 `toolSet`（旧 executor seam）与 `toolStep`（0.3.0 root seam）；其余插件调用点已审计无破坏性变化 |
| `dsh-subagent` / `dsh-commands` / `dsh-llm` / `dsh-host-webserver` / `dsh-plugin-manager` | 抽审导出与插件使用的签名：`startActivation` 字段、`CommandDefinition`/`CommandInvocation`、`BlockAssembler`/`createUserMessage`/`contentHasImage`/`LlmError`、`webServer.register`/`registerUpgrade` 路由、plugin-manager install 事件与 `installBundle(spec, { requestId, enabled })` 均保持 | 无需修改；`dsh-agent-loop` 删除的 `CONFIGURED_AGENT_IDENTITIES_KEY`、`dsh-llm` 删除的 API-key 辅助、`dsh-ptc-runtime` 删除的保留字常量插件均未使用 |
| client 服务（`dsh-api-session-controller` / `dsh-client-ui-workspace` / `dsh-client-ui-sidebar-right` / `dsh-client-ui-slots` / `dsh-client-locale`） | `ClientSessions.binding(id)`、`list.getSnapshot().byId`、`retain(id, options)`；`IWorkspaces` 的 create/rename/archiveSession；`connectWorkspace`/`openSession`；tab/title/body 槽位与 `openTab`；slots inject/register/entries；locale 两参 `register(ns, dicts)` / `bind(ns)` 均保持 | 无需修改；`SessionFace.command`/`rename` 仍在，`handleBlank` 调用保持可选链（旧新宿主均无该契约） |

## 验证

2026-12-15，Windows，Node 24.22.1。runtime 自检与全量 check：

```
node .npm-cache/dsh-runtime/lib/bin.js --version
0.3.0-rc.2

pnpm run check
Test Files  223 passed (223)
Tests       3634 passed | 2 skipped (3636)
21 gates    全部 PASS
built       v0.8.1 (b5c59ae)
```

- `pnpm run check` 依次通过 `tsc -b`、安全与插件两份 typecheck、vitest 全量、`build:plugin` 与 21 个 gates；`preset-host-rows`、`client-vm-mount`、`node-half-mount`、`v4-session-admission` 等读取真实 0.3.0 宿主产物的 gates 全绿。
- 2 项跳过仍为既有环境条件（Windows 上的 POSIX-only `host-package` 用例、Win32 无 0600 mode）。
- 真实 0.3.0 宿主服务探针（临时脚本，验证后已删除，不入库）：
  - PTC：能力探测命中 `root`；`mountPtc` 挂载后 `ToolStep.capture` 只声明 `run_code`；complete prompt 与宿主 `tools:ptc-only` + `tools:sdk` 逐字节一致；卸载恢复 native；二次开关循环通过。
  - IM 工具：真实 `ToolsService` 下绑定 agent 挂载 4 个 `im_*`，未绑定/子代理为空；绑定写入后 refresher 挂载、解绑后卸载、`agent/created`（serial await）首步前挂载；PTC root 下挂载的 IM 工具进入 SDK bindings，卸载后移除。
  - 无工具推理：真实 `ToolsService` + scope 链上 `restrict({ allow: [] })` 后 agent 可见工具为空，之后追加的全局注册仍被遮蔽，preset 卸载后恢复。
  - 压缩：`TavernCompactionCurator` 以真实 0.3.0 `BasicCompactionEngine` 构造成功，构造器读取 `sessionProjections` 并返回可用服务。
  - Session：真实 `SessionStore` + `PersistedSessionDataService` 下 `resolveHostRecordModule` 解析到 `@deepseek-ai/dsh-session-store`，store-owned Session 的 `appendPluginRecord` / `pluginRecordOf`、`list`/`get` 写入链路通过。
- 新增/更新的回归测试：PTC root seam（能力、挂载、渲染、恢复、开关循环）、Session 拆除期夹具（detached Session 经 `ArraySessionData` / `Session.fromData` 构造）、IM 0.3.0 无 `when` 注册与 refresher、reasoning `allow: []`、body/session admission 对真实 0.3.0 宿主代码。

## 残余风险与边界

- **Node engine 告警**：`@deepseek-ai/dsh@0.3.0-rc.2` 声明 `engines.node: ^24.22.3 || >=26.13.1`，本机为 Node `v24.22.1`；全局安装时 npm 打印 `EBADENGINE` 告警但安装与 `dsh --version` 正常。建议将本机 Node 升到满足范围的版本后再做桌面端实测；本轮未改动系统 Node。
- runtime 不含 DSH 的 devDependencies（其中 `dsh-llm-mock-server@0.3.0-rc.2` 未发布）；若未来测试需要宿主 testkit/mock server，需要等待发布或显式引入可用版本，本轮测试面不依赖它们。
- 0.2.x 旧宿主分支保留特性检测（presentation / executor PTC、`when` 条件注册、`schemas()`），但未在旧 runtime 上回归；按「面向最新、旧版本宿主随缘」口径不承诺。
- 客户端仅完成 module-loader 导出面、组件属性类型与 client VM mount gate 验证，未在本轮进行真实浏览器视觉截图回归；`MarkdownText` 标签已按宿主 zh/en 文案补齐，`PTC`/`IM` 运行时行为已由真实宿主探针覆盖。
- 旧 runtime 备份与临时探针脚本在验证通过后删除，`.npm-cache/dsh-runtime` 只保留 0.3.0-rc.2 一份。
