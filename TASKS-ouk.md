# Ouk 2.0 适配器化任务单

规则：2.0 已并入 `master`（发布版）；未勾选的是后续增强，不是发布阻塞项。判断标准见 `docs/ADAPTER-CONTRACT.md`。

## A. 内核去厂商化

- [x] 提示词去掉 `Delta Chat` 字样，改 `{{transport}}` + `[Transport]` 段落（`packages/core/lib/persona.js`）
- [x] `core.transportBrief(adapterId)`：标签与说明由 `adapter.brief()` 提供
- [x] `bindOwner()` 不默认 `delta-chat`（取第一个适配器）
- [x] 内核日志前缀 `[delta-chat]` → `[ouk]`
- [ ] `core.js` 里的 `viewType`/`sticker` 收成通用 `kind`（`text|sticker|file|voice`），原始字段放 `raw`
- [x] `migrate.js` 保留 `delta-chat` 只作为“迁移来源”，文档写清（`docs/RELEASE-2.0.md`）

## B. 适配器自带工具

- [x] `adapter.tools()` 挂载机制 + owner 闸门 + detach 卸载（`packages/core/lib/adapter-tools.js`）
- [x] Delta：`ouk_contacts`（`get_contacts` 翻译成一行一人）
- [x] Delta：`ouk_relay`（add/list/set/remove/login，`packages/delta/lib/tools.js`）
- [ ] Delta：`ouk_welcome`（邀请链接、配对码）
- [x] Delta：`ouk_send_file` 指令式发图（校验存在/≤50MB）
- [x] Delta：`ouk_delete` + `/delete`、`/move`（换新朋友入口，非邮箱搬家）
- [ ] 把 `ouk_rpc` 从内核移到 Delta（内核只保留 `adapter-tools` 挂载）
- [ ] QQ/微信：空骨架包（`packages/qq`），只实现 `send`/`receiveMessage`，证明契约通用

## C. 通用能力补齐（内核 API + 适配器实现）

- [x] ~~presence（`core.setPresence` + `adapter.setOnline`）~~ 已按产品决定移除（绿点语义不够通用）
- [x] typing / readReceipts / deleteMessages 的低层方法（`Outbound`）
- [ ] 内核工具层暴露：`ouk_typing`、`ouk_mark_read`、`ouk_delete`（按人/会话，套 owner 闸门）
- [ ] 会话列表：`core.chats()` 给设置页和模型用（适配器 `chats()` 拉取）
- [ ] 群操作：`createGroup` / `addMembers` / `renameChat`（能力 `groups`）
- [ ] 语音消息：入站 `voice` 类型进 history，出站 `sendVoice`

## D. 命令与配对

- [x] 斜杠命令：内核 `/` 前缀分发（`/help`、`/pair` + 适配器 `commands()`）
- [x] 配对：`/pair 六位码`（5 次锁定），指纹仍在 `person.fingerprints`
- [ ] 主人转移/解绑命令 + 设置页按钮

## E. 设置页

- [x] 内核 Tab（核心/提示词/记忆/时间/适配器）
- [x] 适配器 Tab slot（`ouk.settings.tab`）
- [ ] 适配器设置 schema 由适配器自报（现在 Delta 设置项写死在 `packages/delta/lib/client.js`，可接受但应走 `adapter.settingsSchema()`）

## F. 文档与验证

- [x] `docs/ADAPTER-CONTRACT.md`
- [x] README「移植对照」补适配器契约一节
- [ ] e2e：两个适配器同时在线（loopback + delta 模拟），主人/好友权限、拆条、引用各跑一遍

## 2.0 收尾（2026-12-12）

- [x] 设置页六个 Tab 恢复并改名为「用户」；表头/边框/滚动条对齐 DSH
- [x] 下拉改用宿主 `Menu`（模型、推理档位）
- [x] 深色模式切 Tab 闪暗：离场快照取真实页面背景
- [x] 切 Tab 抖动：滚动容器 `scrollbar-gutter: stable`
- [x] 记忆按人显示（`ouk_note` 笔记 + 长期记忆），自动压缩默认关（`memoryAuto`）
- [x] 好友会话权限可配（`friendPermissions`，默认 `read-only`）
- [x] Delta 指纹：从 `get_contact_encryption_info` 解析，跨地址合并同一个人
- [x] 适配器工具/命令下沉；`/relay /delete /move`、`ouk_chatlist/members/react`
- [x] 文档：`docs/ARCHITECTURE.md`、`docs/ADAPTER-CONTRACT.md`、`docs/DEVELOPMENT.md`
