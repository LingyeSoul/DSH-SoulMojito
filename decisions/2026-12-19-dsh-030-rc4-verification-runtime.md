# 全局 DSH 与验证 runtime 升级到 0.3.0-rc.4（宿主 API 增量审计）

> 日期：2026-12-19。状态：已实施。相关：`decisions/2026-12-15-dsh-030-rc2-verification-runtime.md`（上一轮宿主升级）、`decisions/2026-10-18-dsh-021-rc2-compat.md`（bind 全 seam 审计）。

## 用户需求

「再次检查DSH宿主更新，更新全局和仓库测试用的，然后深度检查新版本兼容性，保证每个宿主调用都适配。」

## Problem

全局 `dsh` 与仓库隔离验证 runtime 仍为 `0.3.0-rc.2`，npm `latest`/`next` 已到 `0.3.0-rc.4`。
宿主连续发了 rc.3 与 rc.4 两个版本；若不提升真实验证宿主，插件对最新版的宿主调用兼容性只能停留在旧 runtime 的证据上。
本机 Node 已升级到 `v24.24.0`，满足 rc.4 的 `engines.node: ^24.22.3 || >=26.13.1`，上一轮记录的 Node engine 告警不再存在。

## Decision

- 全局升级：`npm install -g @deepseek-ai/dsh@latest --no-audit --no-fund` → `0.3.0-rc.4`，`dsh --version` 实测为 `0.3.0-rc.4`。
- 隔离 runtime 按原布局重建：取 `@deepseek-ai/dsh@0.3.0-rc.4` tarball 解包为 `.npm-cache/dsh-runtime` 根（保留 dsh 自身 `package.json` 与 `lib/bin.js`）。
  - 先装到临时目录 `.npm-cache/dsh-runtime-next`，临时移除根 `package.json` 的 `devDependencies` 后执行 `npm install --omit=dev --no-audit --no-fund --ignore-scripts`，再恢复 `package.json`；验证通过后才替换旧 runtime。
  - 结果与上一轮一致：664 个安装包 / 387 个 `@deepseek-ai/*` 宿主包，宿主包集合无增删（版本全部为 `0.3.0-rc.4`；cordis 4.2.0 → 4.2.1、schemastery 3.20.0 → 3.20.1）。
  - `.npm-cache/` 仍被 gitignore；不新增安装脚本或缓存层；旧 runtime 备份与临时探针在验证通过后删除。
- 兼容口径保持「面向最新、旧版本宿主随缘」：本轮不改插件源码，旧宿主特性检测分支保留；未在旧 runtime 上回归。
- 本轮只更新版本口径、验证证据与决策记录；插件版本号 `0.8.1` 不变。`build:plugin` 将生成物中的提交戳从旧的 `b5c59ae` 刷新为当前 HEAD `02b43ca`。

## 宿主 API 审计（0.3.0-rc.2 → 0.3.0-rc.4）

逐包比对 rc.2 与 rc.4 安装树（排除 `package.json` 版本与 source map）：只有 33 个 `@deepseek-ai/*` 包存在非版本文件变化；其余包（含本仓库调用的全部核心 seam）的 JS 与类型文件逐字节一致。根 `@deepseek-ai/dsh` 的 `lib/*.js` 也完全一致。

| 面 | rc.2 → rc.4 变化 | 本仓库处置 |
|---|---|---|
| `dsh-tool-registry-native` | `apply(ctx, config?)` 新增可选 `Config.allow` 白名单；省略 `allow` 仍安装不限流的 native root；模块新增 `Config` 导出 | 本仓库直接调用的宿主模块中唯一有代码变更的面。`packages/bind/src/ptc.ts` 的 PTC root 挂载/卸载恢复路径以无配置方式 `ctx.plugin(nativeModule)`；真实 rc.4 探针验证挂载 PTC root、卸载后恢复 native root 均成功，单独无配置挂载 native 模块也成功 |
| `dsh-tool-bash` | 模型 schema 仍以 `required: ['description', 'command']` 呈现；执行层把 `description` 视为可选，`presentBashCall` 仅在提供时输出描述 | 本仓库只在 preset 中声明该宿主行，不直调其工具实现，也无配置键变化；`preset-host-rows` gate 对 rc.4 通过 |
| `dsh-working-directory` / `dsh-working-directory-context` | context 插件新增 `required` 配置（默认 true）与 scoped `required: false` 抑制；强制校验监听器在可选作用域下不安装 | 本仓库不挂载、不调用该包；无影响 |
| `dsh-tools` | 代码与类型无变化，仅 README 更新；`restrict({ allow, deny })` 契约保持不变 | `agent-reasoning.ts` 的 `restrict({ allow: [] })` 与 body runtime 的 `restrict({ deny })` 保持兼容；真实 rc.4 探针验证继承工具被 `allow: []` 遮蔽且 disposer 可恢复 |
| `dsh-system-prompt` / `dsh-agent-loop` / `dsh-agent-preset` / `dsh-agent-preset-registry` | 代码与类型无变化，仅文档/skill 文本更新 | `section` / `context` / `toolStep` / `recompose` / `mount` / `compositionInventory` 调用面不变；相关测试与 `preset-host-rows` 全绿 |
| `dsh-session` / `dsh-session-store` / `dsh-session-persistence-*` / `dsh-session-format-*` / `dsh-session-persistence-jsonl` | 代码与类型无变化 | `appendPluginRecord` / `pluginRecordOf` 双包解析、批量 `append(inputs[])`、v4 准入校验不变；真实宿主 session 回归与 `v4-session-admission` gate 全绿 |
| `dsh-compaction-basic` / `dsh-compaction` / `dsh-llm` | 代码与类型无变化 | `BasicCompactionEngine`、`sessionProjections` 注入、`BlockAssembler` / `createUserMessage` / `contentHasImage` / `LlmError` 与 `ctx.llm.stream` 调用面不变；压缩装配测试通过 |
| `dsh-client-ui-primitives` | 代码与类型无变化 | 0.3.0 的 module-loader `lib/client.js` 导出表、图标命名与 `MarkdownText` labels 包装不变；`client-vm-mount` gate 对 rc.4 通过 |
| `dsh-client-ui-sidebar` | `lib/client.js` 仅构建版本串 `0.3.0-rc.2-7196f87` → `0.3.0-rc.4-63fc956`，源码内容一致 | 无 API 变化；client gate 通过 |
| `dsh-client-ui-tool` / `dsh-client-ui-approval` / `dsh-client-ui-user-questions` / `dsh-user-questions` / `dsh-app-cast` / `dsh-cua*` | 电脑操作、审批、用户问题与 app-cast 的专属界面/服务变更 | 本仓库不调用这些宿主服务或槽位，无影响 |
| `dsh-cordis-client-runner` | slot catalog 新增 `app-cast.overlay` 等条目，未移除既有槽位 | client slot 名称与注册面不变；client gate 通过 |
| `dsh-web-app` / `dsh-sdk-preset` | `presets/chat.patch.yml` 为内置 Chat preset 增加可选工作目录 context 与 native root allowlist | 本仓库 preset 与 standard preset 行未变；`preset-host-rows` 通过 |
| `dsh-host-webserver` / `dsh-plugin-manager` / `dsh-subagent` / `dsh-commands` / `dsh-agent-default-model` / `dsh-ptc-runtime` / `dsh-tool-registry-ptc` | 代码与类型无变化 | 路由、升级、安装事件、子代理、命令、模型选择与 PTC root 调用面不变；全量测试与 21 gates 通过 |
| `@deepseek-ai/cordis` | 仅版本号 4.2.0 → 4.2.1，文件内容逐字节一致 | `ctx.plugin` / `ctx.inject` / `ctx.effect` / `Service` 行为不变；真实 rc.4 探针挂载 PTC/工具服务成功 |

## 验证

2026-12-19，Windows，Node `v24.24.0`。runtime 自检与全量 check：

```
node .npm-cache/dsh-runtime/lib/bin.js --version
0.3.0-rc.4

pnpm run check
Test Files  223 passed (223)
Tests       3634 passed | 2 skipped (3636)
21 gates    全部 PASS
built       v0.8.1 (02b43ca)
```

- `pnpm run check` 依次通过 `tsc -b`、安全与插件两份 typecheck、vitest 全量、`build:plugin` 与 21 个 gates；`preset-host-rows`、`client-vm-mount`、`node-half-mount`、`v4-session-admission` 等读取真实 rc.4 宿主产物的 gates 全绿。
- 2 项跳过仍为既有环境条件（Windows 上的 POSIX-only `host-package` 用例、Win32 无 0600 mode）。
- 真实 rc.4 宿主探针（临时脚本，验证后已删除，不入库）：
  - PTC root seam：`inspectPtcCapabilities` 命中 `root`；`mountPtc` 挂载 `@deepseek-ai/dsh-tool-registry-ptc` 并选中 PTC root；卸载后 `@deepseek-ai/dsh-tool-registry-native` 恢复 native root（含 `getAll`）；在空 scope 单独无配置挂载 native 模块也成功，证明新增 `Config` 导出不影响本仓库挂载方式。
  - 工具面：真实 `ToolsService` + `NativeToolRegistry` 下，子作用域继承工具被 `tools.restrict({ allow: [] })` 遮蔽，disposer 后恢复；作用域内 `tools.register(tool)` 返回精确 disposer，调用后工具移除 — 覆盖 IM 工具无 `when` 注册路径所依赖的 scoped register 与 reasoning 空允许集两条路径。
- 新增/更新的回归测试：本轮不改源码，不新增测试；沿用现有 rc.2 适配测试、真实宿主 session 回归与 21 个 gates。

## 残余风险与边界

- runtime 仍按既有布局省略根 `devDependencies`（仅安装生产依赖树）；`dsh-llm-mock-server` 等 dev-only 测试包不在 runtime 中，与本仓库测试面无关。
- 0.2.x 旧宿主的 `presentation` / `executor` PTC 分支、`when` 条件注册与 `schemas()` 回退保留，但本轮未在旧 runtime 上回归；按「面向最新、旧版本宿主随缘」口径不承诺。
- 客户端仅完成 module-loader 导出面、组件属性类型与 client VM mount gate 验证，未在本轮进行真实浏览器视觉截图回归。
- 旧 runtime 备份与临时探针脚本在验证通过后删除，`.npm-cache/dsh-runtime` 只保留 `0.3.0-rc.4` 一份。
