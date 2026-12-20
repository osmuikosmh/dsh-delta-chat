import assert from 'node:assert/strict'
import test from 'node:test'

const { createJudge, READ_ONLY_TOOLS } = await import('../lib/judge.js')

function fakeCore() {
  const audit = []
  return {
    audit: (event, data) => audit.push([event, data]),
    auditLog: audit,
    defaultSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'off' }),
    utilityFor: () => ({ provider: 'p', model: 'm' }),
    utilitySelection: () => ({ provider: 'p', model: 'm' }),
  }
}

function fakeCtx(answer) {
  const calls = []
  const ctx = {
    calls,
    get: (name) => (name === 'llm'
      ? {
        stream(options) {
          calls.push(options)
          const text = typeof answer === 'function' ? answer(options) : answer
          return (async function* gen() {
            if (text instanceof Error) throw text
            yield { type: 'text-delta', text }
          })()
        },
      }
      : null),
  }
  return ctx
}

test('read-only tools never reach the judge model', async () => {
  const ctx = fakeCtx('{"allow":true,"reason":"ok"}')
  const judge = createJudge({ ctx, core: fakeCore() })
  assert.ok(READ_ONLY_TOOLS.has('web_search'))
  const verdict = await judge({ tool: 'web_search', args: { queries: ['ouk'] }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.equal(ctx.calls.length, 0)
})

test('a judged write is allowed only on an explicit allow', async () => {
  const core = fakeCore()
  const judge = createJudge({ ctx: fakeCtx('好的 {"allow": true, "reason": "在工作区内新建文件"}'), core })
  const verdict = await judge({ tool: 'write', args: { file_path: '/w/notes.md' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.match(verdict.reason, /工作区内/)
})

test('a refusal, an unreadable answer, a thrown call and no model all forbid', async () => {
  const deny = createJudge({ ctx: fakeCtx('{"allow":false,"reason":"路径在工作区外"}'), core: fakeCore() })
  assert.equal((await deny({ tool: 'bash', args: { command: 'cat /etc/passwd' }, workspace: '/w' })).allow, false)

  const garbage = createJudge({ ctx: fakeCtx('我觉得应该可以吧'), core: fakeCore() })
  assert.equal((await garbage({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })).allow, false)

  const boom = createJudge({ ctx: fakeCtx(new Error('timeout')), core: fakeCore() })
  assert.equal((await boom({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })).allow, false)

  const none = createJudge({ ctx: { get: () => null }, core: fakeCore() })
  assert.equal((await none({ tool: 'write', args: {}, workspace: '/w' })).allow, false)
})

test('the prompt carries the workspace, the tool and its arguments', async () => {
  const ctx = fakeCtx('{"allow":true,"reason":"ok"}')
  const judge = createJudge({ ctx, core: fakeCore() })
  await judge({ tool: 'bash', args: { command: 'ls -la' }, workspace: '/home/x/workspace' })
  const prompt = ctx.calls[0].messages[0].content[0].text
  assert.match(prompt, /\/home\/x\/workspace/)
  assert.match(prompt, /bash/)
  assert.match(prompt, /ls -la/)
})

test('an identical call is not judged twice', async () => {
  const ctx = fakeCtx('{"allow":true,"reason":"ok"}')
  const judge = createJudge({ ctx, core: fakeCore() })
  const call = { tool: 'write', args: { file_path: '/w/a.txt' }, workspace: '/w' }
  assert.equal((await judge(call)).allow, true)
  assert.equal((await judge(call)).allow, true)
  assert.equal(ctx.calls.length, 1)
})

test('the plugin gate judges friends only and passes every other tool call', async () => {
  const { installJudgeGate } = await import('../lib/judge.js')
  const judged = []
  const core = {
    ...fakeCore(),
    conversationForSession: (id) => (id === 's-friend' ? { personId: 'p1' } : id === 's-owner' ? { personId: 'p2' } : null),
    person: (id) => (id === 'p2' ? { id: 'p2', isOwner: true } : { id, isOwner: false }),
    personDir: (id) => `/root/people/${id}`,
    judgeTool: async (info) => { judged.push(info); return { allow: false, reason: '路径在工作区外' } },
  }
  let handler = null
  const ctx = { on: (name, fn) => { assert.equal(name, 'tools/pre-execute'); handler = fn; return () => {} } }
  installJudgeGate(ctx, core)
  assert.equal(typeof handler, 'function')

  const next = () => ({ kind: 'allow' })
  const owner = await handler({ name: 'bash', arguments: { command: 'ls' }, agent: { session: { id: 's-owner' } } }, next)
  assert.deepEqual(owner, { kind: 'allow' })
  const foreign = await handler({ name: 'bash', arguments: { command: 'ls' }, agent: { session: { id: 'other' } } }, next)
  assert.deepEqual(foreign, { kind: 'allow' })

  const friend = await handler({ name: 'write', arguments: { file_path: '/etc/x' }, agent: { session: { id: 's-friend' } } }, next)
  assert.equal(friend.kind, 'deny')
  assert.match(friend.reason, /工作区外/)
  assert.equal(judged[0].workspace, '/root/people/p1/workspace')
})

test('the verdict survives a provider that sends the same text twice', async () => {
  const doubled = '{"allow": true, "reason": "在工作区内执行 ls"}{"allow": true, "reason": "在工作区内执行 ls"}'
  const judge = createJudge({ ctx: fakeCtx(doubled), core: fakeCore() })
  const verdict = await judge({ tool: 'bash', args: { command: 'ls -la' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
})

test('a delta plus the assembled block is not appended twice', async () => {
  const payload = '{"allow": false, "reason": "路径在工作区外"}'
  const ctx = {
    get: () => ({
      stream() {
        return (async function* gen() {
          yield { type: 'text-delta', index: 0, text: payload }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
        })()
      },
    }),
  }
  const judge = createJudge({ ctx, core: fakeCore() })
  const verdict = await judge({ tool: 'bash', args: { command: 'cat notes.md' }, workspace: '/w' })
  assert.equal(verdict.allow, false)
  assert.match(verdict.reason, /工作区外/)
})

test('a friend may not read outside its workspace', async () => {
  const judge = createJudge({ ctx: { get: () => null }, core: fakeCore() })
  const denied = await judge({ tool: 'read', args: { path: '/etc/passwd' }, workspace: '/workspace/p1' })
  assert.equal(denied.allow, false)
  assert.match(denied.reason, /工作区/)

  const escape = await judge({ tool: 'read', args: { path: '../../other/secret' }, workspace: '/workspace/p1' })
  assert.equal(escape.allow, false)

  const inside = await judge({ tool: 'read', args: { path: 'notes/todo.md' }, workspace: '/workspace/p1' })
  assert.equal(inside.allow, true)
})

test('writes outside the workspace are refused before the model is asked', async () => {
  let asked = 0
  const ctx = { get: () => ({ stream() { asked += 1; return (async function* () {})() } }) }
  const judge = createJudge({ ctx, core: fakeCore() })
  const result = await judge({ tool: 'write', args: { path: '/sdcard/x.txt', text: 'hi' }, workspace: '/workspace/p1' })
  assert.equal(result.allow, false)
  assert.equal(asked, 0)
})

test('the shared read-only toolbox is allowed without asking the judge model', async () => {
  let asked = 0
  const ctx = { get: () => ({ stream() { asked += 1; return (async function* () {})() } }) }
  const tools = '/data/data/app/ouk/tools'
  const core = { ...fakeCore(), toolsDir: () => tools }
  const judge = createJudge({ ctx, core })

  const read = await judge({ tool: 'read', args: { file_path: `${tools}/weather/w.sh` }, workspace: '/w/p1' })
  assert.equal(read.allow, true)
  assert.match(read.reason, /共享工具目录/)

  const run = await judge({ tool: 'bash', args: { command: `${tools}/weather/w.sh 101300301` }, workspace: '/w/p1' })
  assert.equal(run.allow, true)
  assert.match(run.reason, /共享工具目录/)
  assert.equal(asked, 0)

  const write = await judge({ tool: 'write', args: { file_path: `${tools}/weather/w.sh`, text: 'x' }, workspace: '/w/p1' })
  assert.equal(write.allow, false)
  assert.equal(asked, 0)

  const escaped = await judge({ tool: 'bash', args: { command: `${tools}/weather/../../secret.sh` }, workspace: '/w/p1' })
  assert.equal(escaped.allow, false)
  assert.equal(asked, 0)
})

test('a shell command naming /etc or /sdcard is refused without asking the model', async () => {
  let asked = 0
  const ctx = { get: () => ({ stream() { asked += 1; return (async function* () {})() } }) }
  const judge = createJudge({ ctx, core: fakeCore() })
  const denied = await judge({ tool: 'bash', args: { command: 'cat /etc/passwd' }, workspace: '/w/p1' })
  assert.equal(denied.allow, false)
  assert.match(denied.reason, /工作区之外/)
  assert.equal(asked, 0)

  const relative = await judge({ tool: 'bash', args: { command: 'cat notes/todo.md' }, workspace: '/w/p1' })
  assert.notEqual(relative.reason, undefined)
})

test('the judge uses a fallback model and never forces an unsupported reasoning effort', async () => {
  const calls = []
  const llm = {
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }
    },
    stream(options) {
      calls.push(options)
      if (options.reasoningEffort !== undefined) throw new Error('unsupported reasoning effort')
      return (async function* gen() {
        yield { type: 'text-delta', index: 0, text: '{"allow":true,"reason":"ok"}' }
      })()
    },
  }
  const ctx = { get: (name) => (name === 'llm' ? llm : null) }
  const core = {
    ...fakeCore(),
    resolveUtilitySelection: async () => ({ provider: 'magpie', model: 'apikeyfan/gpt-6.3-astra' }),
  }
  const judge = createJudge({ ctx, core })
  const verdict = await judge({ tool: 'write', args: { file_path: '/w/a.txt' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.equal(calls[0].provider, 'magpie')
  assert.equal(calls[0].model, 'apikeyfan/gpt-6.3-astra')
  assert.equal(calls[0].reasoningEffort, undefined)
})
