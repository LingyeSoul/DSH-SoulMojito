# 管理面板导航深度改进：搜索可达性、键盘闭环与能力原因本地化

日期：2026-12-02。相关：`packages/plugin/client-src/94-panels-tail.js`、`95-ui-styles.js`、`83-ui-prompts.js`、`61-session-binding.js`、`50-store-core.js`、`40-i18n-en.js`、`41-i18n-zh.js`、`packages/plugin/src/agent-tavern/capabilities.ts`、`packages/plugin/tests/tavern-panel-layout.spec.ts`、`behavior-settings-client.spec.ts`、`agent-tavern-capabilities.spec.ts`。前篇：`decisions/2026-10-21-panel-navigation-ux-rework.md`、`decisions/2026-11-18-panel-manual.md`。

## 问题

在真实 DSH Web（本仓库 link 安装，1440×900 与 390×844 视口）实测，管理面板导航有七个断点：

1. **Esc 语义冲突**：搜索框有值时按 Esc，输入框自己的清词逻辑与宿主 Modal 的关闭监听同时触发。实测 `panelOpen=false`，用户想清词却关掉了整个面板。
2. **搜索只认当前语言标签**：过滤条件是 `item.label(t).toLowerCase().includes(query)`。中文界面输入 `qq`、`onebot`、`prompt` 没有结果，功能名与分区名对不上。
3. **搜索框是键盘死路**：↓/↑/Enter 不进入结果，只能 Tab 或鼠标。
4. **外部跳区不显影**：从使用手册按钮跳到「聊天渠道」后，`panelSection` 已变，但桌面 navlist 的 `scrollTop` 仍为 0，活动项停在可视区外（实测 `activeTop=966`、`navTop=0`）。
5. **移动端目录不可达**：700px 以下 25 个分区横滑，过滤框被 `display:none`；远处分区只能反复滑动。
6. **键盘顺序与视觉顺序不一致**：nav 按 content/session/system 分组重排，键盘却按注册表顺序移动；从「角色」按 ↓ 会跳到视觉上不相邻的「聊天」。
7. **中文界面泄漏英文**：`Agent 记忆不可用` 的原因来自宿主 `reasons`，实测显示 `The host does not expose...`；新建聊天遇到能力不可用时，409 错误也复用同一串英文。

## 方案

1. **别名感知的多词搜索。** `panelSectionAliases` 为每个内置分区提供中英双语功能别名（`qq`/`onebot`/`prompt`/`mvu`/`lore` 等）；搜索 haystack 折入分区 id、当前语言标签、所属组名与别名。查询按空白拆 token，每个 token 都必须命中，`qq 渠道` 比单 token 更窄。占位文案改为「搜索分区或功能…」。
2. **搜索框键盘闭环。** Esc 先清词并 `stopPropagation`，不再触达宿主 Modal 的关闭；↓/↑ 聚焦第一个/最后一个匹配项但不立即打开；Enter 打开第一个匹配项。过滤词在进入分区后保留，用户仍可用 Esc 或原生 search 清空。
3. **活动项显影。** 统一 effect 同时处理两种滚动容器：桌面用 `navlistRef` 纵向滚动，移动端用 `navRef` 横向居中。外部导航（总览数字卡、手册跳转、会话头入口）改变分区后，活动 chip 自动滚入可视区；过滤词变化也触发一次位置校正。
4. **键盘顺序对齐渲染顺序。** `visibleIds` 不再取注册表顺序，而是 `topUngrouped → groupedSections → bottomUngrouped` 的渲染顺序；方向键跟随当前焦点按钮而不是仅跟随活动分区，因此从搜索框进入列表时不会跳项。
5. **移动端分区目录。** 面板 header 增加 `.dt-panel-jump` 原生 `<select>`，仅 ≤700px 显示；闭合态显示通用「跳转分区」占位，展开后按同一渲染顺序分组（`optgroup`），包含全部 25 个分区，不受桌面过滤词影响。选择后写 `panelSection` 并复位占位，既有显影 effect 会把横条滚到活动 chip。横条保留用于相邻滑动。
6. **能力原因结构化本地化。** `AgentTavernCapabilityStatus` 增加 `details: string[]`：静态 seam 原因继续放在 `reasons`，动态诊断（如 `preset root is read-only`）放 `details`，服务端不再把两者混在一起。客户端 `capabilityReasonText` 把 `missing` 映射到 `settings.capability.*` 本地化键，追加 `details` 原文；无已知键时回退到 `reasons`。行为设置与 `newChatPolicy` 的 409 都走同一函数，旧宿主响应缺 `details` 时按空数组处理。

## 代价与边界

- **别名需要维护**：新增内置分区若不在 `panelSectionAliases` 中，仍可按 id、标签与组名搜到，但功能别名缺失；测试只锁关键别名，不锁全量。
- **移动端 select 只做跳转**：闭合态固定显示「跳转分区」，不重复标题里的当前分区名；选择后复位，下一次仍是完整目录。
- **横条没有退场**：本次只增加目录入口，不重做 25 个 chip 的横滑结构；避免再次触碰 2026-10-14/10-21 的移动端布局契约。
- **动态诊断仍是英文**：`details` 来自宿主或预设挂载错误的原文，不做机器翻译；静态 seam 原因已经本地化。
- **过滤词不自动清空**：选择分区后保留当前结果集，方便连续打开同一批匹配项；要回到完整目录用 Esc 或 search 的清除按钮。
- **`details` 是增量字段**：旧服务端不返回时客户端按空数组处理；旧客户端忽略该字段。没有迁移或持久化影响。

## 否决项

- **命令面板（Ctrl+K palette）**：2026-10-21 已以 YAGNI 否决；本次用别名搜索 + 键盘闭环覆盖「找不到分区」，不再加一层命令抽象。
- **客户端硬编码英文原因映射**：会把 `preset root is read-only` 这类动态诊断一起吞掉；结构化 `details` 才能同时保留本地化摘要与原始错误。
- **Esc 只清词、不关面板（全局拦截）**：会破坏「Esc 关闭面板」的既有行为；只在输入框有值时拦截一次，空值时继续交给宿主 Modal。
- **把移动端横条改成整页目录抽屉**：需要新的焦点陷阱与关闭协议，收益与原生 select 重叠；先用最小、可访问的系统控件解决远距离跳转。
- **键盘移动只聚焦不激活**：会与现有「方向键即切区」的手感冲突；改为跟随焦点，但保持方向键激活目标分区。

## 验证

- `node scripts/build-plugin.mjs`：成功，重建 `client/main.js`、`client/index.js` 与 server bundles。
- `npx tsc -b`、`tsc -p packages/plugin/tsconfig.security.json`、`tsc -p packages/plugin/tsconfig.json`：全部通过。
- `npx vitest run --pool=forks`：221 个测试文件、3579 项通过、2 项跳过。
- 说明：本机 Node 24 下默认 threads pool 会在 tinypool 初始化时崩溃（与本改动无关的环境问题），因此全量验证使用 `--pool=forks`。
- `npx vitest run --pool=forks --poolOptions.forks.singleFork=true packages/plugin/tests/tavern-panel-layout.spec.ts packages/plugin/tests/behavior-settings-client.spec.ts packages/plugin/tests/agent-tavern-capabilities.spec.ts packages/plugin/tests/panel-active-session.spec.ts`：4 个文件、32 项通过。
  - `tavern-panel-layout` 新增别名匹配 VM 行为测试（`qq`/`onebot`/`微信 渠道`/组名/负样本）、Esc 清词、键盘顺序、桌面/移动显影与移动目录结构。
  - `behavior-settings-client` 新增 `capabilityReasonText` VM 行为测试：本地化 `missing`、保留 `details`、旧响应回退到 `reasons`。
  - `agent-tavern-capabilities` 锁定 `details: []` 与动态细节不再混入 `reasons`。
- `node packages/plugin/scripts/gates/run.mjs`：21 gates 全 PASS。
- 真实浏览器（本地 link 安装，重启 DSH Web 后）：
  - 中文界面搜索 `qq` 只命中「聊天渠道」；Esc 后面板保持打开且过滤词为空。
  - 搜索 `qq` 后 ↓ 聚焦「聊天渠道」、Enter 打开；`聊` 的 ↓↓ 顺序为「群组 → 聊天 → 聊天注记 → 聊天渠道」，与视觉顺序一致。
  - 从使用手册跳「聊天渠道」后 `navTop=212`，活动项在 navlist 可视区内。
  - 390×844 下 `.dt-panel-jump` 为 `display:block`、25 个分区选项 + 1 个「跳转分区」占位（共 26 项）、页面无横向溢出；选择「备份」后标题与横条活动 chip 同步，select 复位到占位。
  - 行为设置显示「宿主未提供 agent/context 历史投影缝。宿主无法按 AgentTavern 的实际投影度量压缩。」，不再出现英文原因。
