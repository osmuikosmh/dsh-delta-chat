# dsh-memory 只读接入调研（2026-12-05）

对象：https://github.com/Starry0214/dsh-memory 5.2.0（MIT，engines.dsh >= 0.2.1-rc.1），本地副本 ~/research/dsh-memory/dsh-memory-main。

## 它是什么

- 一个 **DSH 插件**（cordis plugin），不是可 `import` 的记忆库：入口 index.js ~2.3 万行，用 `agent.inject`、系统提示词段、`session/event` 钩子工作；对外只导出测试钩子（`__memHooks` 等），没有稳定 API。
- 能力：会话开始注入记忆、`memory_search`/`memory_read`/`memory_topics` 检索、压缩检查点自动落盘、笔记/主题整理（dream）、设置面板（`/dsh-memory/api`）、成本记账、云同步（packages/cloud-sync）。

## 数据在哪、长什么样

- 唯一真源：`~/.dsh/memory/.memtopic/mem.db`（SQLite，`MEMTOPIC_DB` 可覆盖）。
- 表：`meta(key,value)`、`topics(id,name,norm,aliases,triggers,state,created_at,updated_at,last_hit_at,write_count)`、`sentences(id,topic_id,ord,sha,body,chars,created_at,updated_at,src)`（**body 明文**）、`audit(...)`、`historic_shas`；可选 `topic_embeddings`（语义检索）。
- `~/.dsh/memory/` 下的 md 只是导出视图（`_export/`、`sessions/`、`tools/`），4.0 起降级为只读。

## 「只读不写」的可行性

- 插件**没有全局只读开关**；写入来自工具（memory_note / memory_write / memory_correct / memory_forget / memory_move_sentences …）+ 压缩检查点自动落盘 + dream 整合 + 会话笔记。
- 装插件 = 对**所有** DSH 会话生效（包括Ouk 的聊天子智能体）：会注入记忆、注册 memory_* 工具。我们能做的只是在自己的 agent 上用 `tools.restrict` 只放读工具——但它的自动注入与自动落盘不受插件外的我们控制，且与Ouk 自己的 memory2 形成双份注入、双份存储（同名主题、重复事实会互相污染）。
- 真正的「只读」只有一条路：**不装插件，只读它的 mem.db**。

## 建议

方案 B（只读适配层，推荐）
- 新增 `lib/foreign-memory.js`：用 `node:sqlite` 以 `readonly: true` 打开 `~/.dsh/memory/.memtopic/mem.db`，实现 `topics()` / `search(text, {topic, limit})`（先 LIKE 过滤 body，必要时按 topics.triggers 匹配），读不到/表缺失就返回空并保持静默。
- 暴露一个工具 `delta_chat_memory_search`（主人会话可见；朋友默认不给，可在 config 开 `foreignMemory: 'owner' | 'all' | 'off'`）。
- 特点：零注入、零写入、不碰它的业务逻辑；升级坏了最多是搜不到。
- 风险：schema 可能随版本变 → 启动时读 `meta` 版本、缺表降级；`journal_mode` 是 WAL，只读打开需要能读到 `-wal`（同机同用户没问题）。

方案 A（装插件、只放读工具）
- 适合「以后想让它管全局知识层」；需要接受它的自动注入/自动落盘，并把大肥鱼的长期记忆降级为「聊天内事实」，否则双库打架。

## 结论

「作为依赖只读」在技术上可行，但不是 `import dsh-memory`——是**读它的 SQLite 真源**。建议先做方案 B 的最小版（一个只读查询层 + 一个主人侧工具），用一周看命中率再决定是否升级为插件共存。
