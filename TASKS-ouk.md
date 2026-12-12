# Ouk 2.0 适配器化任务单

规则：所有改动只落 `api` 分支；每项完成即提交并打勾。判断标准见 `docs/ADAPTER-CONTRACT.md`。

## A. 内核去厂商化

- [x] 提示词去掉 `Delta Chat` 字样，改 `{{transport}}` + `[Transport]` 段落（`packages/core/lib/persona.js`）
- [x] `core.transportBrief(adapterId)`：标签与说明由 `adapter.brief()` 提供
- [x] `bindOwner()` 不默认 `delta-chat`（取第一个适配器）
- [x] 内核日志前缀 `[delta-chat]` → `[ouk]`
- [ ] `core.js` 里的 `viewType`/`sticker` 收成通用 `kind`（`text|sticker|file|voice`），原始字段放 `raw`
- [ ] `migrate.js` 保留 `delta-chat` 只作为“迁移来源”，文档写清

## B. 适配器自带工具

- [x] `adapter.tools()` 挂载机制 + owner 闸门 + detach 卸载（`packages/core/lib/adapter-tools.js`）
- [x] Delta：`ouk_contacts`（`get_contacts` 翻译成一行一人）
- [ ] Delta：`ouk_relay`（add/list/set/remove/login，移植 1.x `service.js` 的 relay 段）
- [ ] Delta：`ouk_welcome`（邀请链接、配对码）
- [ ] Delta：`ouk_send_file` 指令式发图（1.x `[附件] path` 已由内核解析，但 2.0 还应允许工具直接发）
- [ ] Delta：`ouk_delete` / `ouk_move`（删除自己聊天里的消息、把消息移到 DeltaChat 文件夹）
- [ ] 把 `ouk_rpc` 从内核移到 Delta（内核只保留 `adapter-tools` 挂载）
- [ ] QQ/微信：空骨架包（`packages/qq`），只实现 `send`/`receiveMessage`，证明契约通用

## C. 通用能力补齐（内核 API + 适配器实现）

- [x] presence（`core.setPresence` + `adapter.setOnline`）
- [x] typing / readReceipts / deleteMessages 的低层方法（`Outbound`）
- [ ] 内核工具层暴露：`ouk_typing`、`ouk_mark_read`、`ouk_delete`（按人/会话，套 owner 闸门）
- [ ] 会话列表：`core.chats()` 给设置页和模型用（适配器 `chats()` 拉取）
- [ ] 群操作：`createGroup` / `addMembers` / `renameChat`（能力 `groups`）
- [ ] 语音消息：入站 `voice` 类型进 history，出站 `sendVoice`

## D. 命令与配对

- [ ] 斜杠命令：内核 `commands` Map 目前只注册不调用；实现 `receiveMessage` 里的 `/` 前缀分发（`/start`、`/stop`、`/pair`、适配器注册自己的）
- [ ] 配对：`core.pairingCode()` / `core.bindOwnerByFingerprint()`，Delta 用 `contacts()` 校验指纹
- [ ] 主人转移/解绑命令 + 设置页按钮

## E. 设置页

- [x] 内核 Tab（核心/提示词/记忆/时间/适配器）
- [x] 适配器 Tab slot（`ouk.settings.tab`）
- [ ] 适配器设置 schema 由适配器自报（现在 Delta 设置项写死在 `packages/delta/lib/client.js`，可接受但应走 `adapter.settingsSchema()`）

## F. 文档与验证

- [x] `docs/ADAPTER-CONTRACT.md`
- [ ] README「移植对照」补适配器工具一节
- [ ] e2e：两个适配器同时在线（loopback + delta 模拟），主人/好友权限、拆条、引用各跑一遍
