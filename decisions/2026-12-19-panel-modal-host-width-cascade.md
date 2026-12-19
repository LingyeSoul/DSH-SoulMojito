# 管理面板被宿主 Modal 默认宽度压窄（选择器同权重被覆盖）

> 日期：2026-12-19。用户反馈：截图显示 SoulMojito 管理面板只占屏幕中间一条窄栏，右侧「当前配置」字段与「第一次用 SoulMojito？」卡片被压到逐字换行。

## 问题

宿主 `@deepseek-ai/dsh-client-ui-primitives` 的 `Modal.module.css` 内嵌了默认对话框样式：

```
._7dXmda_dialog { width: min(380px, 100%); padding: 0 0 24px; gap: 20px; ... }
```

插件 `95-ui-styles.js` 的自定义弹窗规则（`.dt-panel-modal`、`.dt-editor-modal`、`.dt-novel-modal`、`.dt-persona-editor`、`.dt-asset-modal`、`.dt-greeting-modal`）只用单个类选择器，与宿主 `._7dXmda_dialog` 同为 `(0,1,0)` 权重。实机中插件样式标签先于宿主 Modal 样式表生效时，宿主规则按后者胜出：

- 面板宽度从 `min(1080px, 100vw - 48px)` 掉到 `380px`；
- `padding` 被改成 `0 0 24px`，`gap` 被改成 `20px`；
- 左侧导航固定占用 198px（加 padding 共 214px），右侧主区只剩约 166px，导致标题与配置网格挤压换行；
- 同类的编辑器、小说、人设、资产查看与初次问候弹窗同样受影响，只是面板最先被用户看到。

## 决策

- 给全部自定义弹窗根选择器加 `[role="dialog"]` 前缀（权重升到 `(0,2,0)`），使其无论插件样式标签与宿主 Modal 样式表先后顺序如何，都稳定覆盖宿主的 `width` / `height` / `padding` / `gap` / `background` 等默认值。
- 同步覆盖 `700px` 断点里的编辑器/人设/资产弹窗规则，以及后置主题层里的面板圆角与阴影规则，避免媒体查询或主题叠加时重新掉回单类权重。
- `dt-panel-modal-full` 的 `!important` 宽高规则保持不变；Mod 确认弹层使用宿主默认 `Modal`，不修改。
- 不改任何组件结构、交互状态、路由或存储格式；仅调整 CSS 选择器权重。

## 验证

- 真实级联复现（Edge headless，宿主真实 `Modal.module.css` + 插件 CSS 两种加载顺序）：
  - 修复前：插件先加载时 `width=380px` / `padding=0 0 24px` / `gap=20px`；宿主先加载时 `width=1080px`。
  - 修复后：两种顺序均为面板 `width=1080px`、`padding=0`、`gap=0`，主区约 `866px`（1280 视口）；桌面上编辑器 `900px`、资产查看 `760px`、问候弹窗 `620px`。
  - 997×1133 截口视口：面板 `919px`，主区约 `705px`（修复前主区约 166px）。
- 新增回归测试 `packages/plugin/tests/tavern-panel-layout.spec.ts`：锁定六类自定义弹窗的角色选择器、禁止裸类尺寸规则、锁定 700px 断点与主题层角色选择器。
- `frontend-runtime` gate 增加 `[role="dialog"].dt-panel-modal{pointer-events:auto;width:min(1080px,calc(100vw - 48px))` marker，并同步自检 good 串。
- 最终 `pnpm run check`：223 个测试文件、3635 passed / 2 skipped、21 gates 全 PASS。

## 边界

- 不调整面板 1080×700 的基础尺寸、全屏修饰类或移动端 700px 断点布局。
- 不引入 `!important` 到常规自定义弹窗规则；权重覆盖通过结构化的角色属性选择器完成。
- 其他沿用宿主默认 `Modal` 的确认弹层保持宿主视觉契约。
