---
name: ouk-adapter-dev
description: 开发或调试 Ouk（dsh-ouk-core）内核与聊天适配器时用：给 Ouk 加新的传输适配器（QQ/微信/Telegram）、加内核工具/设置项/设置页、修 Delta Chat 适配器的问题、理解内核-适配器契约、迁移或发布 Ouk 插件。涉及根目录内核（index.js / lib/）、packages/delta、ouk_* 工具、Ouk 设置界面时加载。
---

# Ouk kernel & adapter development

Ouk core (package `dsh-ouk-core`) is the 2.0 rewrite of the 1.x Delta Chat
plugin: a transport-neutral **kernel** plus one **adapter** per messenger. The Delta Chat
adapter lives in `packages/delta` (`dsh-ouk-delta-chat`), and the DSH IM bridge
adapter lives in `packages/dsh-im` (`dsh-ouk-dsh-im`). Use this skill when
building a new transport (QQ, WeChat, Telegram), adding a kernel tool or setting,
touching the Ouk settings page, or debugging adapter lifecycle bugs.

Repository: `/path/to/dsh_ext`. The repository root *is* the kernel plugin
(`index.js`, `lib/`, `test/`, `skills/`); `packages/delta/` is the bundled Delta
Chat adapter. The 1.x monolith only exists in git history — do not reintroduce it.

## Mental model

- **Kernel** owns everything that is not transport-specific: people, identities,
  conversations, history, memory, prompts/persona, schedules, commands, the
  owner/配对 gate, tool mounting, the settings page and the audit log.
- **Adapter** owns the messenger: login, polling, sending, attachments,
  reactions, typing, read receipts, relays. It never decides *what* to say.
- Data root `~/.dsh/ouk`: `state.json`, `settings.json`, `audit.jsonl`,
  `people/<personId>/…`, `adapters/<adapterId>/`.
- One person = one fixed workspace `people/<personId>/workspace`; `personId`
  never changes.
- A group chat is its own long-lived entity (`kind:'group'`) with its own
  memory/lessons/workspace, while every message still carries its real human
  sender. The adapter reports group membership/mentions/`addressed`; it never
  drops unaddressed group chatter.
- The bot display name is owned by kernel settings (`core.displayName()`), not
  adapter config; adapters should sync their account name and may implement
  `syncDisplayName(name)` for live updates. The kernel avatar is
  `~/.dsh/ouk/avatar.png`; adapters may implement `syncAvatar(file)` to apply it.
  The kernel checks its SHA256 on every settings save and calls `syncAvatar` when
  the file changed (including after `ouk_self` writes it).
- **Fresh-install adapter switches:** on a brand-new Ouk data directory the two
  bundled adapters (`delta-chat` and `dsh-im`) start **disabled**. They register
  their factories and stay visible in Settings → 适配器, but are not instantiated
  or started until the user enables them (`core.setAdapterEnabled(id, true)` or
  the toggle). Do not assume an adapter is running just because its plugin
  loaded, and enable it before debugging transport startup or tools. Existing
  `state.json` files keep their saved on/off choice.
- User deletion is always confirmed twice in the kernel. Adapters may implement
  optional `deleteUser({personId, name, identities, fingerprints})` to remove
  the contacts belonging to their own transport; return `{deleted, missing,
  error?}`. Only delete the identities passed in, and never touch kernel state.

## Adapter contract (hard rules)

Read `docs/ADAPTER-CONTRACT.md` before writing an adapter. The six rules, in
short:

1. The adapter only implements the interface; it does not keep conversation
   state or decide replies.
2. Incoming messages go through `core.receiveMessage({adapterId, chat, sender,
   message})` exactly once; dedupe by message id. For groups send
   `chat.isGroup: true`, `chat.members` when available, `message.addressed`,
   `message.mentions`, and forward unaddressed messages too (the kernel keeps
   them as context and marks the prompt when the bot was not addressed).
3. **One `send()` call = one bubble.** Splitting on blank lines / length is the
   kernel's job (`outbound.say` → `parseReplyText`).
4. Outgoing echoes must be recognised (`registerSentId`) and never re-delivered
   as incoming.
5. Errors are thrown, not swallowed; the kernel schedules retries and marks the
   adapter down (`markAdapterDown`).
6. Capabilities are declared explicitly (`files`, `typing`, `readReceipts`,
   `groups`, `contacts`, `rpc`, `reactions`, `presence`).

Adapter shape (see `packages/delta/lib/adapter.js` and the loopback test adapter
`test/adapters/loopback.mjs`):

```js
export class MyAdapter {
  id = 'qq'
  capabilities = { files: true, typing: false, readReceipts: true, groups: false, contacts: true, rpc: false, reactions: false }
  async start({ core }) {}            // login, then poll; call core.receiveMessage
  async stop() {}                     // must kill child processes
  async syncDisplayName(name) {}      // optional; keep the account name in step with core.displayName()
  async syncAvatar(file) {}           // optional; apply core.root/avatar.png when the kernel avatar changes
  async deleteUser({ personId, name, identities, fingerprints }) {} // optional; remove this transport's contacts
  async send(ref, { text, replyTo }) { return { messageId } }
  async sendFile(ref, { path, caption }) { return { messageId } }
  async typing(ref, on) {}            // optional
  async markRead(ref, ids) {}         // optional
  // optional: relays(), chatMembers(), moveMessages(), rpcCall()
}
```

Register the factory from the adapter plugin:

```js
export const inject = ['oukCore']
export function apply(ctx) {
  ctx.oukCore.registerAdapter('qq', ({ core }) => new MyAdapter({ core }))
}
```

`cordis.patch.yml` inserts the component; a transport plugin must include only
itself, never `dsh-ouk-core` again (doing so creates two kernels sharing one
data directory).

## Kernel extension points

- Settings: add an entry to `lib/settings.js` (`kind` must be
  `text | number | bool`; use `hidden: true` + a custom client control for
  anything else). Visible entries are rendered in collapsible categories from
  `CORE_SETTING_CATEGORIES` / `SETTING_KEYS_BY_CATEGORY`, all collapsed by
  default. Read with `core.setting('key')`; read at call time, not at
  construction, so the settings page takes effect without a restart.
- Tools: `lib/tools.js` (`ouk_*`, owner gate), adapter-owned tools
  via `adapter.tools()` mounted by `lib/adapter-tools.js` or, as `packages/dsh-im/index.js` does for QQ recall/group tools, directly with `ctx.tools.register` plus `core.isOwnerExecution(exec)` inside `execute`.
- Commands: prefixes belong to the adapter via `commandPrefixes()` returning
  `{ kernel, adapter }` (strings or arrays); the kernel assumes no slash.
  Delta declares `/`+`／` for kernel and `//`+`／／` for its own commands
  (`lib/commands.js`, `packages/delta/lib/commands.js`). Unknown commands
  answer help and never reach the model. Command output uses `remember: false`
  so it stays out of history. The API exposes normalized prefixes as
  `state.adapters[].commandPrefixes`, and each adapter card shows them.
- Persona/prompt: `lib/persona.js` (`SYSTEM_RULES`,
  `OWNER_RULES`), never mention file paths, sandbox/permission jargon or tool
  names to friends. Group context (members, speaker, mentions, relationships,
  relevant member memories) comes from `lib/group.js`.
- Judge model: every non-read-only tool call from a non-owner goes through
  `lib/judge.js`; paths outside the person's workspace are denied
  without asking the model. The owner's tools also get a safety review via
  `createOwnerJudge`: read-only, search and low-risk `ouk_*` tools pass, while
  other calls let the utility judge return `safe` or `confirm`. `confirm`
  sends a chat confirmation with the tool, arguments and reason; only explicit
  owner confirmation lets the tool proceed. Missing or unreadable judge output
  denies. `ask_user_question` bypasses the gate.
- Chat interactions: `lib/interactions.js` (`createInteractions`,
  `installInteractionBridges`) owns per-conversation pending prompts for tool
  confirmations, DSH permissions and user questions. Prompts are sent through
  `core.outbound.say`; replies are matched against confirmation words/options
  first and ambiguous replies are mapped by the utility model. DSH
  `approval/request` and `user-questions/request` are intercepted with
  `{prepend:true}`: ordinary users' permission requests and approval-intent
  questions are rejected immediately; the owner's permission request becomes a
  chat question and consent returns only `allowed-once`; generic questions
  become chat messages whose answers are mapped to `{id,selected,custom?}`.
  The engine consumes a pending reply in `#consumeInteraction` before commands
  or a new brain turn, appends it to history and settles the interaction.
  Pending prompts are serialized per conversation and cleaned up on abort.
- Session permissions: `ownerPermissions` (default `danger-full-access`) and
  `friendPermissions` are select fields in Core → Agents. Their options come
  from DSH's live `permissionPresets.catalog()` through
  `core.permissionCatalog()` / `core.permissionOptions()` and
  `lib/permissions.js`; `auto` appears only while DSH's Auto review
  integration is registered, labeled 自动审查 with an EXP badge. AgentBridge
  pins the chosen preset and sets approval policy to `ask`
  (`#applyApprovalPolicy`) so permission requests reach the interaction bridge.
  Ouk's owner judge stays active for Auto because DSH Auto does not review the
  root `run_code` call. Non-owner sessions retain the existing restrictions.
- Settings UI: `lib/client.js` (bundled React, registered through
  `dsh.client` in `package.json`; bundle id must equal package name).
  Persisted-class toggles, `useNarrow()` for phones, `themeHost()` portals for
  dialogs.
- TUI settings: dsh-tui does not load the Web client. Ouk's `packages/tui`
  bundle row (inject `oukCore`, `tuiScenes`, `commands`, `tuiDialogs`) registers the
  `/ouk` scene from `lib/tui.js`. Ouk intentionally does not register a page
  in TUI's built-in `/settings`; native settings only supports page → group
  → fields and cannot redirect or host dynamic pages, so `/ouk` is the
  single TUI settings UI. `/ouk` top-level tabs mirror Web: core, people,
  prompts, memory, time, adapters and trash; core opens the kernel switch and
  settings categories as a second-level menu. Prompts are editable, adapters
  toggleable and trash entries restorable; people/memory/time are overview
  views. Tab/Shift+Tab switch top tabs; left/right adjust the focused
  option; `m` opens the dsh-tui select dialog for select fields. Short
  text/number settings use `ctx.tuiDialogs.input`; prompt editing uses an
  in-scene bordered editor window with a cursor because dialog input is
  capped at 500 cells. Keep registrations in real plugin rows with those
  services in `inject` (nested `ctx.inject` contexts may not retain TUI
  activation). Use the injected `React`/`ui` props in the scene component.
- TUI plugin admission: the package root `dsh-plugin.json` must follow
  @dsh-std/manifest 0.15 for dsh-tui `/plugin list` not to show "no TUI
  contribution declared". Ouk declares no standard TUI backend/command
  contributions (`contributes.commands: []`); its TUI features are Cordis
  bundle rows, so keep the manifest honest and in sync with package version.

## Pipeline in one line

`adapter poll → core.receiveMessage → engine queue per conversation → command? →
brain (agent session in the person's or group's workspace) → parseReplyText →
outbound.say (one bubble per line) → adapter.send`

For groups, `conversation.personId` points at the group entity, while the
engine passes the real sender separately; unaddressed messages are still
recorded in history and may be summarized into group or member memory.

## Footguns that already cost us days

- Never rely on `core.start().then(...)`: in the host that continuation may not
  run. Poll `core.loaded` with `setInterval` or subscribe to `core.onChange`.
- `workspaceRegistry` (and any optional service) must be listed in the plugin
  `inject` array, or `ctx.get(...)` is silently `undefined`. But do not inject
  services that headless profiles lack (`skills`), or the whole plugin stays
  pending forever.
- Delta Chat locks the account: a leftover `deltachat-rpc-server` keeps
  `accounts.lock` and the next start dies with “Delta Chat is already running”.
  Always kill the child in `stop()` and on process exit.
- `state.json` must never be saved before it was loaded (`core.loaded` guard);
  an unreadable state is backed up and startup is refused instead of starting
  empty.
- Message splitting: `parseReplyText` splits on blank lines and long lines
  (>90 chars); the agent must emit real newlines (U+2028/U+2029 break rendering).
- Deduplicate streamed text against the final reply (`spoken.includes(line)`).
- Tests: `node --test test packages/delta/test packages/dsh-im/test`; temp dirs come from `test/tmp.mjs`
  (`~/temp`, never `/tmp` on Termux).

## Where to read more

- `docs/ARCHITECTURE.md` — responsibilities, data layout, decisions.
- `docs/ADAPTER-CONTRACT.md` — the adapter interface in detail.
- `docs/DEVELOPMENT.md` — environment, structure, test commands, debugging.
- `docs/RELEASE-2.0.md` — install, migration from 1.x, rollback.
- `packages/delta/lib/adapter.js` — the reference adapter, start to finish.

When unsure, read the code in the root `lib/` first; the docs describe the
same files and go stale faster than they do.
