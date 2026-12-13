---
name: ouk-adapter-dev
description: Build, extend, or debug Ouk (dsh-ouk-core) kernel plugins and chat adapters — a new transport (QQ, WeChat, Telegram), a new kernel tool or setting, the settings page, or a bug in the Delta Chat adapter. Use when the task touches packages/core, packages/delta, adapter contracts, ouk_* tools, or the Ouk settings UI.
---

# Ouk kernel & adapter development

Ouk is two packages in one repository:

| package | id | role |
| --- | --- | --- |
| `packages/core` | `dsh-ouk-core` | the kernel: people, conversations, memory, mood, prompts, schedule, settings page. Knows no transport. |
| `packages/delta` | `dsh-ouk-delta-chat` | one transport: Delta Chat account, polling, attachments, sending. |

The whole point of the split: `packages/core` never imports a transport, and a transport never decides how many bubbles a reply becomes, never touches memory, never formats a persona.

## Where the code lives

```
packages/core/index.js          cordis plugin: wires core + engine + judge + sessions + skill
packages/core/cordis.patch.yml  bundle patch: inserts dsh-ouk-core and dsh-ouk-delta-chat
packages/core/lib/core.js       state (people/conversations/schedules), adapter registry, audit, save/load
packages/core/lib/engine.js     per-conversation queue, turn lifecycle, watchdog, reply splitting
packages/core/lib/brain.js      agent bridge: prompt assembly, resume, mid-text streaming
packages/core/lib/persona.js    system rules, owner rules, transport brief
packages/core/lib/history.js    transcript entries, seq numbering, limits
packages/core/lib/memory.js     long/short memory compression (opt-in via memoryAuto)
packages/core/lib/judge.js      tool gate for non-owner sessions (path/command policy + model verdict)
packages/core/lib/tools.js      ouk_* tools the model can call
packages/core/lib/commands.js   slash commands (kernel `/x`, transport `//x`)
packages/core/lib/api.js        /dsh-ouk/api (state, prompts, memory editor, files, SSE)
packages/core/lib/client.js     settings page bundle (window.__ModuleLoader__)
packages/core/lib/sessions.js   workspace/session tidy + titles
packages/delta/lib/adapter.js   transport: start/stop/send/sendFile/typing/markRead/chats/...
packages/delta/lib/rpc.js       JSON-RPC child process + lifecycle
packages/delta/lib/tools.js     transport-only tools (relay, contacts, delete, move, send_file)
packages/delta/lib/commands.js  `//relay`, `//status`, `//delete`
```

Reference docs in the repository: `docs/ARCHITECTURE.md`, `docs/ADAPTER-CONTRACT.md`, `docs/DEVELOPMENT.md`, `docs/RELEASE-2.0.md`.

## Adapter contract (the six hard rules)

1. **The kernel decides how many bubbles a reply becomes.** `send(ref, {text})` sends exactly one message. Never split on newlines or length inside an adapter.
2. **The adapter never writes state.** It calls `core.receiveMessage({adapterId, chat, sender, message})` for inbound and returns message ids; people/memory/history belong to the kernel.
3. **`capabilities` must tell the truth**: `{files, typing, readReceipts, groups, contacts, rpc, reactions}`. The kernel only calls what is declared.
4. **Identity is `(adapterId, address)`.** Use `core.resolvePerson({adapterId, address, name})` (never invent ids) and `core.linkIdentity(...)` when the same human has two addresses.
5. **Attachments land in the person's workspace** — `core.landAttachments(message, personId)` returns `[{path, name, size}]`; send files through `sendFile(ref, {path, caption})`.
6. **Owner-only means owner-only.** Transport tools that change the mailbox (`ouk_relay`, `ouk_delete`, `ouk_move`, `ouk_send_file`) must check `core.ownerPerson?.()?.id === person.id`.

A minimal adapter:

```js
export function registerTransport(core, ctx) {
  return core.registerAdapter('my-chat', {
    displayName: 'My Chat',
    capabilities: { files: true, typing: false, readReceipts: false, groups: false, contacts: true, rpc: false, reactions: false },
    async start() { /* connect, then core.markAdapterUp? handled by the kernel */ },
    async stop() { /* disconnect */ },
    async send(ref, { text, replyTo }) { /* one bubble */ return { messageId } },
    async sendFile(ref, { path, caption }) { return { messageId } },
    async chats() { return [] },
    async describeChat(ref) { return { chatId: ref.chatId, name: '', isGroup: false } },
  })
}
```

Inbound path: transport pushes into `core.receiveMessage(...)`; the kernel resolves the person, appends history, runs commands, then the engine builds the prompt, calls the model, and splits the reply.

## Adding a kernel tool

Put it in `packages/core/lib/tools.js` (kernel) or the adapter's `tools()` (transport). Every tool needs `name`, `description`, a zod-ish schema the host accepts, and `handler`. Owner-only tools check `core.ownerPerson...`. Read-only tools belong in `judge.js`'s `READ_ONLY_TOOLS`; anything writing must keep the workspace bound checks.

## Settings page

`packages/core/lib/client.js` is a plain bundle, not JSX: `window.__ModuleLoader__.load({id:'dsh-ouk-core', factory:(require)=>...})`, `id` must equal the package name. Sections register through `@deepseek-ai/dsh-client-ui-settings`. Inline styles cannot carry media queries — read the viewport with the `useNarrow()` hook and switch layouts yourself. Dialogs must portal through `themeHost(...)` (the `--dsw-alias-*` variables live on the app shell, not `<body>`).

## Development loop

```bash
node --test packages/core/test packages/delta/test     # 145 tests
node test/smoke.mjs                                    # prompt assembly smoke
node --check packages/core/lib/*.js                    # bundles are plain JS
```

Real-profile check without touching the main instance:

```bash
dsh --profile ouk-web --port 3105 --no-open   # then curl /dsh-ouk/api
```

## Traps that already cost us days

- Never rely on `core.start().then(...)` in the host: that continuation did not run in production. Poll `core.loaded`.
- Do not put services the kernel does not need into `export const inject`. `workspaceRegistry` made the plugin permanently `pending` in headless profiles; reach it through `ctx.get('workspaceRegistry')` behind a null check.
- A profile that lists both `dsh-delta-chat` (1.x) and `dsh-ouk-core` runs two adapters against one Delta account: `accounts.lock` fails. Remove the old bundle.
- Delta Chat's green dot is "interacted within 10 minutes", not presence; nothing can keep it lit without visible traffic. Ouk deliberately has no presence feature.
- Never emit U+2028/U+2029 for line breaks; Delta renders them in one line. Plain text, real newlines.
- Audio/attachment names go through `path.basename`; file serving must refuse paths outside `people/<id>/workspace/inbox`.
