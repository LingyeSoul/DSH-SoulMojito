# 侧栏单滚动：宿主 scrollport 独占滚动 + 分区预览/展开

日期：2026-12-02。相关：`packages/plugin/client-src/87-ui-sidebar.js`、`95-ui-styles.js`、`94-panels-tail.js`、`40-i18n-en.js`、`41-i18n-zh.js`、`packages/plugin/tests/tavern-sidebar-layout.spec.ts`、`packages/plugin/scripts/gates/run.mjs`。前篇：`decisions/2026-10-16-sidebar-region-scroll-and-workbench-collapsed.md`、`decisions/2026-11-13-sidebar-collapse-memory.md`。

## 问题

用户反馈「工作区区域存在嵌套滚动」。在真实 DSH Web（link 安装，1440×900 / 390×844）测量后确认这不是单一滚动条，而是三个问题叠加：

1. **宿主插槽挂错位置**：`useSidebarHost` 找到 `[role="tree"]` 后插在 `tree.parentElement`，实际是原生树 body（`.bhn1Oq_treeBody`）内部，而不是树视口外。插槽高度直接挤占原生树的高度，312/424px 的原生会话列表被 `[data-sidebar-list-area]` 的 `overflow:hidden` 裁掉。
2. **属性拼写不一致**：代码写 `dataset.dshSoulMojitoSidebarHost`，实际 DOM 是 `data-dsh-soul-mojito-sidebar-host`；CSS/树过滤却查 `data-dsh-soulmojito-sidebar-host`。所有宿主规则（`flex:none`、边距、排除选择器）静默失效。
3. **内外双滚动**：`.dt-sidebar-scroll` 仍是 `max-height:min(320px,32vh);overflow-y:auto`，嵌在宿主 `[data-sidebar-scrollport]` 的 `overflow-y:auto` 里。滚轮在酒馆列表上先滚内层，到边界才交接外层；移动端同理。管理面板「聊天」分区也把同一内层滚动嵌在 `.dt-panel-body` 里。

实测基线（1440×900）：inner `.dt-sidebar-scroll` `646/288`、原生 `listArea` `782/668`（原生列表底部被裁）、外层 scrollport `822/704`。DOM 链上同时存在两个 `overflow-y:auto`。

## 方案

1. **插槽挂到原生列表区域之前**：`useSidebarHost` 用 `tree.closest('[data-sidebar-list-area]')` 定位列表视口，`mount = listArea.parentElement`，`mount.insertBefore(host, listArea)`。宿主成为工作区根节点的 flex 子项，位于「工作区标题」之后、原生会话列表之前；原生树不再被插槽挤压。没有该 hook 的旧宿主回退到 `tree.parentElement` 原行为。
2. **修正属性拼写**：`current.dataset.dshSoulmojitoSidebarHost = ''`，实际 DOM 为 `data-dsh-soulmojito-sidebar-host`，与既有 CSS/树过滤选择器一致。
3. **原生列表改内容高度**：注入 `div:has(> [data-dsh-soulmojito-sidebar-host]) > [data-sidebar-list-area]{flex:none!important;height:auto!important}`。只在插件宿主存在时生效，宿主不存在时原生列表保持原 flex 行为。列表视口随会话内容增长，外层 scrollport 负责滚动，不再裁掉底部会话。
4. **取消真实内层滚动**：保留 `.dt-sidebar-scroll` 基础规则作为非挂载面兜底，但两个真实挂载点覆盖为 `max-height:none;overflow:visible`：
   - `[data-dsh-soulmojito-sidebar-host] .dt-sidebar-scroll`
   - `.dt-panel-body .dt-sidebar-scroll`
   侧栏只剩宿主 `[data-sidebar-scrollport]` 一个滚动条；管理面板只剩 `.dt-panel-body` 一个滚动条。
5. **分区预览 + 展开全部**：宿主侧栏给两个分区各包一层 `.dt-sidebar-preview`（`max-height:min(320px,32vh);overflow:hidden`），保留 2026-10-16 的「原生会话始终可见」目标；内容超过上限时在 preview 上方显示 `.dt-sidebar-more`「展开全部」。点击后切换 `dt-sidebar-preview-expanded`（`max-height:none`），整段内容由外层 scrollport 承接，按钮变「收起列表」。预览底部用 mask 渐隐提示还有内容。溢出检测用 `ResizeObserver`（预览框高度/展开态）+ `MutationObserver`（聊天列表/角色行变化），只在布尔值变化时更新 state。
6. **面板挂载点不传 preview**：`TavernSidebar` 新增 `preview` 参数；`PanelHost` 的 portal 传 `preview: true`，管理面板「聊天」分区保持完整列表，由 `.dt-panel-body` 滚动。展开态只是临时 UI 状态，分区折叠时自动复位为 preview。

## 代价与边界

- **宿主会话不再永远同屏可见**：默认 preview 保留约 5 行原生会话；「展开全部」后原生会话被推到下方，需要滚动外层 scrollport。这是「单滚动」的必然交换，折叠/收起按钮始终在分区顶部。
- **依赖宿主 DOM 钩子**：`[data-sidebar-list-area]`、`[data-sidebar-scrollport]`、`[role="tree"]` 是当前宿主提供的稳定属性；没有 `data-sidebar-list-area` 的旧宿主走回退分支，但仍保留基础内滚动规则，不在本次兼容承诺内。
- **原生列表改成内容高度**：会话极多时侧栏 scrollport 的 scrollHeight 会线性增长；当前没有虚拟化，列表 DOM 本来也是全量渲染，未新增数量级。
- **面板「聊天」分区变成整段滚动**：角色/聊天很多时面板 body 很长，但只有一个滚动条；这是用户要求的去嵌套方向。
- **preview 高度仍是 320px/32vh**：沿用 2026-10-16 经 900/700/1200 三档实测的值，没有重新做像素级最优；展开全部是新的显式出口。
- **`dt-sidebar-scroll` 基础规则仍在**：它是浮动/其他未来挂载点的兜底，真实两个挂载点均已覆盖；测试同时锁住覆盖规则和基础规则，防止只删一处造成悬挂。

## 否决项

- **滚轮事件转发到宿主会话树**：需要监听 wheel/touch 并手动改另一个容器的 scrollTop，滚动惯性、触控板与键盘都会漏；这是补丁不是结构。
- **继续保留内滚动，只加 `overscroll-behavior`**：外层是祖先 scrollport 时链式滚动可以工作，但两个滚动条和「到边界才交接」的手感仍在，用户报告的嵌套感不消失。
- **删掉插槽高度上限、让原生列表永远同屏**：这正是 2026-10-16 反馈的原始问题「会话被挤到看不见」；单滚动 + preview 是同时满足两端的最小结构。
- **把原生会话列表整体隐藏或搬进管理面板**：改变 DSH 原生导航的产品面，超出插件边界。
- **自绘目录抽屉/浮层**：需要新的焦点陷阱与关闭协议；原生列表 + preview 已能承载同一信息架构。
- **给 `[data-sidebar-scrollport]` 加 `max-height`**：会在宿主 scrollport 外再造一层嵌套，2026-10-16 已因此否决。

## 验证

- `node scripts/build-plugin.mjs`：成功重建 client/server bundles。
- `npx vitest run --pool=forks`：221 个文件、3583 项通过、2 项跳过。
- `npx vitest run --pool=forks --poolOptions.forks.singleFork=true packages/plugin/tests/tavern-sidebar-layout.spec.ts packages/plugin/tests/tavern-panel-layout.spec.ts`：35 项通过。
  - `tavern-sidebar-layout` 锁：插槽锚点/属性拼写、宿主内滚动覆盖、原生列表内容高度、preview 规则、`sectionBody` 包装、`aria-controls`、show-all 状态与观察器、面板挂载不传 preview、基础规则兜底与近邻负样本。
- `node packages/plugin/scripts/gates/run.mjs`：21 gates 全 PASS；`frontend-runtime` 新增 5 条单滚动 marker 与 5 条负样本（宿主覆盖回退、preview 上限回退、原生列表 flex 回退、属性拼写退回 `dshSoulMojito`、宿主挂载去掉 preview）。
- 真实 DSH Web（1440×900）：
  - 宿主属性为 `data-dsh-soulmojito-sidebar-host`，是 `[data-sidebar-list-area]` 的前一个兄弟；`listArea` `flex:0 0 auto`、`424/424`，原生 13 条会话全部可达。
  - DOM 中只有 `[data-sidebar-scrollport]` 一个 `overflow-y:auto`（`966/704`）；`.dt-sidebar-scroll` 为 `overflow:visible`，preview `646/288`。
  - 滚轮在酒馆 preview 上滚动时 `scrollport.scrollTop=176`，preview/inner 的 `scrollTop` 均保持 0。
  - 点「展开全部」：preview 高度 288→646、按钮「收起列表」、scrollport `1324/704`；再点「收起列表」回到 288，按钮复位「展开全部」。
  - 管理面板「聊天」分区：`.dt-panel-body` `1099/631`，`.dt-sidebar-scroll` `overflow:visible`，无 preview，无内滚动。
  - 390×844：宿主同样在列表前，preview `270/270`、scrollport `948/648`，原生会话可见且页面无横向溢出。
