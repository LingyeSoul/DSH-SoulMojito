# SillyTavern 导入兼容：Unicode 聊天名、1.18 instruct 预设与预设正则清理

日期：2026-11-30。状态：已实施。相关：`packages/tavern-format/src/chat.ts`（`isChatId`）、`packages/tavern-store/src/store.ts`（`safeChatFileName`、`deletePreset`、`ensureRegexScriptOwners`）、`packages/tavern-format/src/textcompletion.ts`（`detectPresetKind`、`parseInstructTemplate`）、`packages/plugin/src/session/store.ts`（`importChatFile`）。

## 问题

1. 聊天导入的 `name` 只接受 ASCII 字符集，SillyTavern 导出的大量中文 `.jsonl` 文件名无法导入。
2. instruct 预设只识别 legacy `input_prefix`/`output_prefix`，而 ST 1.18 的 `preset-manager.js::isPossiblyInstructData` 与 `default/content/presets/instruct/*.json` 使用 `input_sequence`/`output_sequence`，导入被格式闸门拒绝。
3. 预设内嵌 `extensions.regex_scripts` 在导入时物化为全局脚本，但删除预设只删文件，`regex-scripts.json` 里的副本与 `regexScriptPresetOwners` 归属仍指向已不存在的预设；历史脏数据也不会自愈。

## 决策

- **聊天 id 使用 Unicode 文件名安全集**：允许中文等 Unicode 字符，仍拒绝路径分隔符、Windows 禁用字符、URL 分隔符 `#`/`%`、控制/格式字符与 `..`；`tavern-format` 的 `isChatId` 是唯一判据，store 不再复制正则。导入时的非法名字由 `HttpError(400)` 返回可读原因，不再落成空响应/500。
- **instruct 预设两代字段并存**：`detectPresetKind` 与 `parseInstructTemplate` 优先读 `input_sequence`/`output_sequence`，缺失时回落 `input_prefix`/`output_prefix`；ST 1.18 的字符串 `names_behavior`（`none`/`force`/`always`）映射为既有数值 IR。生成路径与“只解析不投影”的边界不变。
- **删除预设即清理派生正则**：`TavernStore.deletePreset` 删除文件后按 `regexScriptPresetOwners` 清掉该预设的物化脚本并同步两张归属表；重命名走 `removePresetFile`（先 remap 归属、再删旧文件），避免并发 bootstrap 把仍有效的脚本判成孤儿。`ensureRegexScriptOwners` 增加预设孤儿清理，历史脏数据在下次 bootstrap/`GET regex` 时自愈。

## 边界

- 无归属的手动全局脚本、角色卡级脚本不受影响；预设文件本身仍保留 `extensions.regex_scripts`，导出回 ST 不丢数据。
- 删除预设不删除其聊天级覆盖层（`chats/<character>/<chat>.jsonl.scripts.json`），该覆盖层随聊天生命周期管理。
- 不恢复 Text Completion 生成管线；instruct 预设仍只做导入/导出识别，AgentTavern 明确记录“不投影”。

## 见证

- `packages/tavern-format/tests/textcompletion.spec.ts`：sequence 识别与解析。
- `packages/plugin/tests/prompt-context.spec.ts`：ST 1.18 预设通过导入闸门。
- `packages/tavern-store/tests/chat-files.spec.ts`：中文/全角标点聊天 id 被接受，路径分隔符/`#` 仍拒绝。
- `packages/plugin/tests/http-route-table.spec.ts`：中文名 JSONL 端到端导入。
- `packages/tavern-store/tests/store.spec.ts`：删除预设清脚本、缺失预设文件的历史孤儿自愈。
- `packages/plugin/tests/tavern-command.spec.ts`：`DELETE preset` 路由清理其物化脚本。