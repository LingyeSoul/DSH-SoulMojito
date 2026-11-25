# IM 单轮回复上限、未放行群聊的面板发现与待办内存化

日期：2026-11-25。相关：`packages/plugin/src/im/agent.ts`、`packages/plugin/src/im/pending.ts`、`packages/plugin/src/im/router.ts`、`packages/plugin/src/im/commands.ts`、`packages/plugin/src/im/runtime.ts`、`packages/plugin/src/im/handle.ts`、`packages/plugin/src/http/im.ts`、`packages/tavern-store/src/im-state.ts`、`packages/tavern-store/src/store.ts`、`packages/plugin/client-src/97-ui-im.js`、`packages/plugin/client-src/97f-ui-im-peers.js`。前篇：`decisions/2026-11-09-im-group-bind-allowlist.md`、`decisions/2026-11-01-im-global-owner-and-commands.md`、`decisions/2026-11-23-im-send-auto-retry.md`。

## 问题

1. **单轮回复没有硬上限。** AgentTavernIM 预设只说「短句、多条」，QQ 的被动回复额度却是按触发消息计算：同一条消息最多 4 条，第 5 条起被拒或降级成主动推送。模型一轮写很多句时会直接撞平台上限，用户看到的是回复丢失或部分送达。
2. **未放行的群聊在面板上不可见。** 群聊默认 `groupMode: 'allowlist'` 且名单为空；群消息在 `im/router.ts` 的访问控制处就被丢弃，走不到 `rememberPendingPeer`。结果是面板「未绑定对端」为空，用户只能去日志或外部调试里找 `group_openid`，再手填 `groupAllow`——这正是要消灭的步骤。
3. **未绑定待办被写进了 `state.json`。** 未绑定的陌生人不是持久事实：重启后它们仍占着面板，旧 state 文件也会无限期携带陌生 peer 的 id。只有绑定才是用户明确做出的持久决定。

## 方案

1. **预设提示词加单轮上限。** `IM_MODE_PROMPT` 增加一条硬规则：单轮最多 4 句话、最多 4 条 `im_send`；到 4 句就收尾，没说完的等对端下一条消息。同时把「长内容拆成 2–5 条」改成「整轮合计不超过 4 句 / 4 条」，避免两条规则互相矛盾。文案只陈述平台事实与操作约束，不暴露实现细节。
2. **待办只活在进程内存。** `ImPendingPeer` 从 tavern-store 移到 `im/types.ts`；`ImRouter` 用一张有界 `Map`（最近 50 条）保存待办，新增 `pendingPeers()` / `forgetPendingPeer()` / `forgetPendingPeersForAccount()`。`imPendingPeers` 从 `TavernState`、默认状态、解析与归一化中删除：旧 state.json 里的同名字段在下一次读取时被忽略，重启后待办为空。
3. **访问拒绝时记录群待办。** `consumeEntry` 在 `!imAccessAllows(...)` 分支里，对 `scope === 'group'` 且 `groupMode === 'allowlist'` 的入站调用 `rememberPendingPeer`，写入上面的内存表（只有 `lastAt` 与安全昵称）。不落正文、不物化媒体、不回执、不写 `imSenders`/`imOwners`、不写 state。`groupMode: 'disabled'` 是明确关闭，不记录；私聊被拒也不记录（不把陌生人 openid 写进内存待办）。
4. **面板投影区分「未放行」。** `GET im` 的 `pendingPeers` 来自 `runtime.pendingPeers()`，每行增加 `accessAllowed`（按当前设置计算）。面板在 `accessAllowed === false` 的群行上提示「绑定到当前会话会同时加入群聊白名单」。
5. **绑定群聊时幂等放行并清待办。** `POST im/peers` 在 `scope === 'group'` 且当前 `groupAllow` 不含该 `peerId` 时，与绑定同一次 `updateState` 追加 `groupAllow`；随后调用 `runtime.forgetPendingPeer(key)` 清掉内存待办。响应增加 `allowlisted`，面板把自动放行写进成功回执。`/bind <sessionId>` 同样在成功后清待办；`/unbind` 用 `hasPendingPeer()` 区分「只在待办里」与「本来就没有」。
6. **账号解绑同步清内存。** `removeAccount` 删完绑定后调用 `router.forgetPendingPeersForAccount(channel, accountId)`，面板不再列已删账号的陌生人。

## 代价与边界

- **重启即失**：待办不再跨进程恢复。用户重开面板后需要让对端再发一条消息；这是「未绑定不是持久事实」的直接代价，绑定（`imPeers`）与设置仍然持久。
- **名单外的群会出现在管理员面板**：只暴露群 `peerId`（本来就在待办键里）、时间与群成员显示名；陌生群可以刷待办，沿用既有 50 条上限与去重，不会无限增长。待办不落盘，刷屏也不会写坏 state.json。
- **群名称拿不到**：官方「获取群基本信息」`GET /v2/groups/{group_openid}/info` 只对白名单机器人开放（错误码 11253），不能作为依赖。面板显示稳定 alias、最近发言人昵称与时间，用户据此识别；不新增按群名展示的承诺。
- **被丢弃的那条消息不重放**：绑定/放行之后需要群成员再 @ 一次机器人。平台只投递 @ 消息，这条边界无法在插件侧补投。
- **只写 `groupAllow`，不改 `groupMode`**：`disabled` 仍是明确关闭，不能被一次面板绑定静默改开。
- **只在 `allowlist` 模式记录**：`open` 模式不会有拒绝分支；`disabled` 不产生待办。
- **面板绑定仍要求当前会话**：本次只消灭「翻日志找 id」，不引入自动建会话或改绑目标选择。
- **旧 state.json 的 `imPendingPeers` 被丢弃**：不迁移、不回填；这是刻意的一次性遗忘，避免陌生人 id 继续留在磁盘上。

## 否决项

- **在面板放一个 group_openid 输入框**：用户仍要翻日志，正是要消灭的步骤。
- **给未放行的群回执**：破坏「名单外无回执」的访问控制边界（决策 2026-11-09）。
- **把触发消息正文或摘录存进待办**：改变未绑定对端的隐私契约（提案 0024 §3.3）。
- **把未绑定待办继续写进 `state.json`**：未绑定的陌生人不是持久事实；磁盘上的 peer id 会跨重启残留，也需要额外的迁移/清理路径。
- **调用 QQ 群信息接口补群名**：仅白名单应用可用，普通部署必然 11253，不能作为面板依赖。
- **绑定后顺手把 `groupMode` 改成 `allowlist`**：静默改安全设置比拒绝更危险。
- **把未放行的私聊也记进待办**：本次需求只针对群聊；记录陌生人私聊 openid 没有对应收益。

## 验证

- `packages/plugin/tests/im-agent-preset.spec.ts`：预设文本含「单轮最多 4 句话」「最多 4 条 `im_send`」「不超过 4 句 / 4 条」，旧的「2–5 条」不再出现。
- `packages/plugin/tests/im-router.spec.ts`：默认空名单下未放行的群进入进程内待办（保留安全昵称），不回执、不物化媒体、不插会话；私聊被拒不落待办；`groupMode: 'disabled'` 不记录；`forgetPendingPeersForAccount` 只清目标账号；待办裁剪到最近 50 条。
- `packages/plugin/tests/im-commands.spec.ts`：`/bind <sessionId>` 清内存待办并写白名单；bare `/bind` 保留待办；`/unbind` 同时清绑定与待办。
- `packages/plugin/tests/im-http-accounts.spec.ts`：`GET im` 从运行时待办投影并带 `accessAllowed: false`；绑定未放行群同时写 `groupAllow`、返回 `allowlisted: true` 并调用 `forgetPendingPeer`；越界时间戳在投影层丢弃。
- `packages/plugin/tests/im-runtime-accounts.spec.ts`：删账号只清该账号的绑定与账号级主人，不影响另一账号。
- `packages/tavern-store/tests/state-slices.spec.ts` / `store.spec.ts`：默认 state 不再包含 `imPendingPeers`，旧字段不复活。
- `packages/plugin/tests/im-panel.spec.ts`：新 locale 键中英齐备；未放行群的渲染冒烟断言「绑定会加入白名单」提示与自动放行回执接线。
- 全量：`pnpm run check`（tsc 三份配置、vitest、构建六个 bundle、gates）。