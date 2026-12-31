# 全局 DSH 与验证 runtime 升级到 0.4.0-rc.2（宿主 API 增量审计）

> 日期：2026-12-31。状态：已实施。相关：`decisions/2026-12-19-dsh-030-rc4-verification-runtime.md`（上一轮宿主升级）。

## 用户需求

「更新全局和仓库dsh版本，然后进行兼容性检查」。

## Problem

全局 `dsh` 与仓库隔离验证 runtime 仍为 `0.3.0-rc.4`，npm `latest`/`next` 已到 `0.4.0-rc.2`。0.4.0 线跨过 `0.3.0-rc.5`、`0.4.0-alpha.1/2/3`、`0.4.0-rc.1/2`，宿主移除了 workflow/Ralph 工具链与 `dsh-agent-tool-presentation`，重做了压缩配置契约、workspace v3 存储与若干客户端 slot/服务。不提升真实验证宿主，插件对最新版的兼容性只能停留在旧 runtime 的证据上。

## Decision

- 全局升级：`npm install -g @deepseek-ai/dsh@latest --no-audit --no-fund` → `0.4.0-rc.2`，`dsh --version` 实测为 `0.4.0-rc.2`。
- 隔离 runtime 按原布局重建：取 `@deepseek-ai/dsh@0.4.0-rc.2` tarball 解包为 `.npm-cache/dsh-runtime` 根（保留 dsh 自身 `package.json` 与 `lib/bin.js`）。
  - 先装到临时目录 `.npm-cache/dsh-runtime-next`；临时移除根 `package.json` 的 `devDependencies` 后执行 `npm install --omit=dev --no-audit --no-fund --ignore-scripts`，再恢复 `package.json`；验证通过后才替换旧 runtime。
  - 结果：安装树 `699 → 702` 个 `package.json`，`@deepseek-ai/*` `387 → 390`（新增 12 个顶层包、移除 9 个）。
  - 新增：`dsh-auxiliary-model`、`dsh-client-commands`、`dsh-client-input-trigger`、`dsh-client-ui-code-viewer`、`dsh-client-ui-worktree`、`dsh-exec-host-policy`、`dsh-progress-updates`、`dsh-session-environment`、`dsh-session-search`、`dsh-session-search-sqlite`、`dsh-util-text-detection`、`unicode-case-folding`。
  - 移除：`dsh-agent-tool-presentation`、`dsh-client-ui-workflow-run`、`dsh-experimental-ralph-bundle`、`dsh-tool-exec-host`、`dsh-tool-ralph`、`dsh-tool-workflow`、`dsh-workflow`、`dsh-workflow-ptc`、`acorn-walk`。
  - `.npm-cache/` 仍被 gitignore；旧 runtime 备份与临时探针在验证通过后删除。
- 兼容口径保持「面向最新、旧版本宿主随缘」：补丁版本号由 `0.8.1` 提升为 `0.8.2`（用户追加要求），旧宿主特性检测分支保留；未在旧 runtime 上回归。
- 本轮随兼容修复调整：
  - `packages/plugin/cordis.patch.yml`：两个原生预设（`preset-agent-tavern-im-native`、`preset-card-workbench-native`）移除宿主已删除的 `workflow-ptc` 与 `tool-workflow` 行；按 0.4.0-rc.2 的 `dsh-web-app/presets/standard.patch.yml` 结构，去掉只用于 workflowEngine 隔离的 `delegation` group，把 `tool-subagent-control`、`tool-subagent`（spawn/fork）提升到预设顶层。`dsh-progress-updates` 是纯 prompt section，会被 AgentTavern 的 `complete` 段丢弃，不重复声明。
  - `packages/plugin/tests/im-agent-preset.spec.ts`：同步移除已删除宿主包的 marker。
  - `packages/plugin/src/compaction/curator.ts`：`BASIC_CONFIG_KEYS` 同步 0.4.0-rc.2 的 `dsh-compaction-basic` 契约（补 `headroomTokens`、`retainTail`、`quoteRatio`、`quoteTokens`、`quoteBeforeSummary`、`includeFailedToolCalls`、`minSummaryTokens`、`maxSummaryOmissions`、`summaryToolResultLimits`、`maxPressureFailures`，删 `compactionRetries`）；静态键表改为 `Record` 查找。
- `pnpm run check` 的 `build:plugin` 将生成物提交戳刷新为当前 HEAD `9173fbe`。

## 宿主 API 审计（0.3.0-rc.4 → 0.4.0-rc.2）

逐包比对 rc.4 与 rc.2 安装树（排除 `package.json` 版本与 source map）：345 个 `@deepseek-ai/*` 包存在非版本文件变化，其余 45 个逐字节一致（含大量 locale/README 与内部实现改动）。按升级指南与直接调用面审计：

| 面 | 0.4.0-rc.2 变化 | 本仓库处置与证据 |
|---|---|---|
| workflow / Ralph | `dsh-workflow*`、`dsh-tool-workflow`、`dsh-tool-ralph`、`dsh-experimental-ralph-bundle`、`dsh-client-ui-workflow-run` 移除 | 两个原生预设仍声明 `workflow-ptc` / `tool-workflow` → `preset-host-rows` FAIL；移除这些行并同步 spec 后 gate PASS |
| 工具呈现选择器 | `dsh-agent-tool-presentation` 移除；改用 `dsh-tool-registry-native` / `dsh-tool-registry-ptc` | 仓库只保留历史注释，无运行时挂载；PTC bind 已走 root registry |
| `dsh-tools` / PTC root | `ToolsService.register` / `restrict` / `setRoot` / `selectBaseRoot` / `getAll` 契约保持不变；PTC registry 仍导出 `declaredBy` / `renderSdk`，`apply(ctx, config)` 未传配置时走 `Config` 默认值 | 真机探针：`inspectPtcCapabilities` 命中 `root`；挂载 PTC root 后 `getAll` 只含 `run_code`；卸载后恢复 native root 与 `probe_tool`；作用域 `restrict({ allow: [] })` 隐藏并恢复继承工具 |
| `dsh-compaction-basic` | `compactionRetries` 变为未知键并拒绝加载；新增 `retainTail` / `quote*` / `quoteBeforeSummary` / `includeFailedToolCalls` / `minSummaryTokens` / `maxSummaryOmissions` / `summaryToolResultLimits` / `maxPressureFailures`；压力触发默认改为 `thresholdRatio: 0.9`、`headroomTokens: 32768` | `curator.ts` 白名单同步；真机探针：含新键的构造成功、`config.quoteTokens` 生效；含 `compactionRetries` 的构造抛 `BasicCompactionConfig: unknown key "compactionRetries"` |
| `dsh-agent` | `agent/request-error` 改为 `agent/request-finish`；移除 `agentCarrier`；`ctx.agents.create/resume` 改为 `AgentHandle` 语义；`AgentRegistry.get/list` 保留 | 仓库只监听 `agent/request`、`agent/created`、`agent/pre-step`、`agent/turn-stopping`、`agent/status`、`agent/disposed`，无 `request-error` / `agentCarrier` / `agentLoop.create` 调用；测试与 mount gate 全绿 |
| `dsh-subagent` | 移除 `outputSchema` / `structured` / `STRUCTURED_OUTPUT`；`startActivation` 的 `provider` / `label` / `request.prompt` / `request.parent` / `agentPreset` / `signal` / `delivery` 不变 | `agent-tavern/deduce.ts` 早已不发 `outputSchema`，按 `stopReason` 与 `output` 结算；无代码改动 |
| `dsh-system-prompt` | `section` / `context` / `assemble` 签名不变；`AssembleContext` 仍带 `agent` / `scope` / `toolStep`；`SECTION_ORDERS` 移除 workflow/Ralph/structured-output 常量 | 仓库使用数值 order（-80/-75/-70/-65 等）和 `complete: true`，不引用被删除常量；`toolSet` 仅保留旧 0.2.2 executor seam 参数，root seam 用 `toolStep` |
| `dsh-agent-preset` | `index.d.ts` 无变化（仅文档/locale/skill） | preset 挂载、`recompose`、`compositionInventory` 无改动；全部测试与 gate 通过 |
| `dsh-session` / `dsh-session-store` | `session/index`、`session-store/index` 类型契约不变；`appendPluginRecord` / `pluginRecordOf` 仍在 `dsh-session-store` 导出；新增 `retired-events` 与 `SessionPreparation.readRequestHeader` | 插件记录 seam 双包解析不变；真实宿主 V4 准入与投影回归（`agent-tavern-session-admission.spec.ts`）通过，`v4-session-admission` gate PASS |
| `dsh-workspace` / workspace controller / client | storage domain v2 → v3（workspace 拥有 `defaultEnvironmentId` + `environments`；实体 `Workspace.path`/`status()` 移除，但浏览器 `WorkspaceView.path` 与 `workspaceId` 保留）；`IWorkspaces` 新增 `environments`/`updateEnvironment`/`checkResources`；`UiWorkspace` 新增 `editProject`；`workspace.rename` 菜单动作改 `workspace.edit`；`workspace/session-stop` 改为 `{ sessionIds }` | 仓库仅消费客户端 `ctx.workspaces.create({ path })` / `rename` / `archiveSession` / `list.getSnapshot().items` 与 `uiWorkspace.openSession` / `connectWorkspace`，签名均保留；不监听 `session-stop`、不注册 `workspace.rename`；DOM 锚点 `[role="tree"]`、`[data-sidebar-list-area]`、`data-row-key` 仍在；host 首次启动自动迁移 `workspace.json` 到 v3 |
| `dsh-token-meter` | `contextPressure` 投影字段 `pressureTokens` / `sampledSurfaceTokens` / `surfaceTokens` / `contextWindow` 与 `stateVersion` 不变 | `curator.ts` 真实用量闸门读取字段不变；无代码改动 |
| `dsh-llm` | 根入口导出 `BlockAssembler` / `createUserMessage` / `contentHasImage` / `LlmError` 保留；新增 `traceId` 与 `output-cap` 类型 | 直接模块探测确认四个运行时导出均为函数/类；curator 摘要调用不变 |
| `dsh-host-webserver` / `dsh-plugin-manager` / `dsh-commands` | `WebRoute` / `WebUpgradeRoute` / `register` / `registerUpgrade` / `getOrigin` 不变；plugin-manager 与 commands 入口类型无变化 | 插件路由注册、OneBot upgrade seat、命令注册与更新链路无改动 |
| `dsh-client-ui-primitives` / chat / conversation / sidebar-right | primitives 导出表有增改；chat 的 `conversation.chat.node` keyed 键 `assistant-step` / `turn-trigger` / `context` 与 `conversation.chat.assistant-actions` list 保留；`conversation.composer` 仍是 chain；sidebar-right 的 `sidebar.right.pane.tab` keyed 契约与 guide 结构保留；sidebar section owner 新增 `collapsed` | `client-vm-mount` gate 对 rc.2 真实 `dsh-client-ui-primitives/lib/client.js` 做 primitives parity，PASS；`frontend-surface` PASS；仓库未注册 sidebar section、未消费 `--dsh-chat-content-width`（composer 的 `--dsh-composer-card-max-width` 不受影响）；`AgentPresetLabel.module.css` 源码与样式标记仍在 |
| `@deepseek-ai/cordis` | `ctx.on/once` 第三参不再接受布尔 `prepend`；关联服务键改用 `:`；timer 服务键改 `std:timer` | 源码扫描无布尔第三参、无 `remote.` / `connection.authentication` / `uiSession.sessionStatus` 服务键、无 `timer` inject 或 `ctx.timer` |
| 其他新增包 | `dsh-auxiliary-model`、`dsh-client-commands`、`dsh-client-input-trigger`、`dsh-client-ui-code-viewer`、`dsh-client-ui-worktree`、`dsh-exec-host-policy`、`dsh-session-environment`、`dsh-session-search(-sqlite)`、`dsh-util-text-detection` | 本插件未直接调用其服务；`dsh-tool-exec-host` 被 `dsh-exec-host-policy` 替换，仓库未挂载；无自定义 Web 组合需要补 `client-commands`/`input-trigger` |

## 验证

2026-12-31，Windows，Node `v24.24.0`。runtime 自检与全量 check：

```
node .npm-cache/dsh-runtime/lib/bin.js --version
0.4.0-rc.2

dsh --version
0.4.0-rc.2

pnpm run check
Test Files  223 passed (223)
Tests       3635 passed | 2 skipped (3637)
21 gates    全部 PASS
built       v0.8.2 (9173fbe)
```

- `pnpm run check` 依次通过 `tsc -b`、安全与插件两份 typecheck、vitest 全量、`build:plugin` 与 21 个 gates；其中 `preset-host-rows`（修复前唯一失败项）、`client-vm-mount`、`node-half-mount`、`v4-session-admission` 全部 PASS。
- 2 项跳过仍为既有环境条件（Windows 上的 POSIX-only `host-package` 用例、Win32 无 0600 mode）。
- 真实 0.4.0-rc.2 宿主探针（临时脚本 `.npm-cache/probe-rc2.mjs`，验证后已删除，不入库）8 项全 PASS：
  - `SystemPrompt` 与 `ToolsService` 在 Cordis `Context` 上真实挂载；
  - native root 挂载后 `getAll` 含探针工具 `probe_tool`；
  - `mountPtc` 选中 PTC root 后 `getAll(scope)` 仅含 `run_code`，`describePtcSelection` 为 `ptc`；
  - PTC disposer 后 native root 恢复，`getAll(scope)` 重新含 `probe_tool`；
  - 作用域 `tools.restrict({ allow: [] })` 隐藏继承工具，disposer 后恢复；
  - `BasicCompactionEngine` 接受 0.4 新配置键并拒绝 `compactionRetries`。
- 新增/更新测试：仅同步 `im-agent-preset.spec.ts` 中已删除宿主包 marker；未新增无必要测试。

## 残余风险与边界

- 0.3.x 旧宿主的 presentation / executor PTC 分支与其它特性检测分支保留，但本轮未在旧 runtime 上回归；按「面向最新、旧版本宿主随缘」口径不承诺。
- 压缩压力行为随宿主默认阈值变化（`thresholdRatio` 0.8 → 0.9、`headroomTokens` 65536 → 32768）：curator 的真实用量闸门默认仍在 0.7，二者之间由 `context-overflow` 兜底路径接管；本轮未改闸门阈值，属宿主默认行为变化的已知产品差异。
- workspace 存储 v3 为宿主单向迁移：若回退到 0.3.0-rc.4，需在首次启动 0.4.0 前备份 `<DSH_HOME>/storages/workspace.json` 与 `schedule.json`；本插件不直接读写这两个文件。
- 客户端验证覆盖 module-loader primitives parity、slot 契约与 gate，未在本轮做真实浏览器截图回归；宿主 `dsh-client-ui-primitives` / `dsh-client-ui-chat` / `sidebar-right` 仅按导出表、slot 名与 DOM 锚点审计。
- 旧 runtime 备份与临时探针在验证通过后删除，`.npm-cache/dsh-runtime` 只保留 `0.4.0-rc.2` 一份。
