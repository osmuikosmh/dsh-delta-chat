import assert from 'node:assert/strict'
import test from 'node:test'

const { createJudge, createOwnerJudge, READ_ONLY_TOOLS } = await import('../lib/judge.js')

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

test('the prompt carries the workspace, the tool, its description and its arguments', async () => {
  const ctx = fakeCtx('{"allow":true,"reason":"ok"}')
  const judge = createJudge({ ctx, core: fakeCore() })
  await judge({
    tool: 'bash',
    args: { command: 'ls -la' },
    workspace: '/home/x/workspace',
    description: 'Execute a bash command and return its stdout/stderr.',
  })
  const prompt = ctx.calls[0].messages[0].content[0].text
  assert.match(prompt, /\/home\/x\/workspace/)
  assert.match(prompt, /bash/)
  assert.match(prompt, /ls -la/)
  assert.match(prompt, /工具说明/)
  assert.match(prompt, /Execute a bash command and return its stdout\/stderr\./)
  assert.match(ctx.calls[0].system, /必须明确二选一/)
  assert.match(ctx.calls[0].system, /允许执行时只输出 \{"allow": true\}/)
  assert.match(ctx.calls[0].system, /工具说明/)
})

test('allow verdicts require no explanation', async () => {
  const friend = createJudge({ ctx: fakeCtx('{"allow":true}'), core: fakeCore() })
  const allowed = await friend({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(allowed.allow, true)

  const owner = createOwnerJudge({ ctx: fakeCtx('{"verdict":"safe"}'), core: fakeCore() })
  const safe = await owner({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(safe.allow, true)
})

test('the friend judge accepts string verdicts and keeps uncertain reasons', async () => {
  const allowed = createJudge({ ctx: fakeCtx('{"verdict":"allow","reason":"只读查看工作区"}'), core: fakeCore() })
  const ok = await allowed({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(ok.allow, true)
  assert.match(ok.reason, /只读查看工作区/)

  const denied = createJudge({ ctx: fakeCtx('{"allow":"false","reason":"路径在工作区外"}'), core: fakeCore() })
  const no = await denied({ tool: 'bash', args: { command: 'cat x' }, workspace: '/w' })
  assert.equal(no.allow, false)
  assert.match(no.reason, /路径在工作区外/)

  const uncertainCtx = fakeCtx('{"verdict":"uncertain","reason":"看不出命令会写到哪里"}')
  const uncertain = createJudge({ ctx: uncertainCtx, core: fakeCore() })
  const maybe = await uncertain({ tool: 'bash', args: { command: 'python3 tool.py' }, workspace: '/w' })
  assert.equal(maybe.allow, false)
  assert.match(maybe.reason, /看不出命令会写到哪里/)
  assert.equal(uncertainCtx.calls.length, 1)
})

test('an unreadable judge answer is retried once and the repaired decision is used', async () => {
  let calls = 0
  const ctx = {
    get: () => ({
      stream() {
        calls += 1
        const text = calls === 1 ? '我觉得应该可以吧' : '{"allow":true,"reason":"只读取工作区目录"}'
        return (async function* gen() {
          yield { type: 'text-delta', index: 0, text }
        })()
      },
    }),
  }
  const judge = createJudge({ ctx, core: fakeCore() })
  const verdict = await judge({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.match(verdict.reason, /只读取工作区目录/)
  assert.equal(calls, 2)
})

test('unreadable judge replies surface the model text instead of a generic unclear verdict', async () => {
  const ctx = fakeCtx('我觉得应该可以吧')
  const judge = createJudge({ ctx, core: fakeCore() })
  const verdict = await judge({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(verdict.allow, false)
  assert.match(verdict.reason, /我觉得应该可以吧/)
  assert.doesNotMatch(verdict.reason, /没给出明确/)
  assert.equal(ctx.calls.length, 2)
})

test('a truncated allow JSON is still accepted with its reason', async () => {
  const truncated = '{"allow": true, "reason": "命令只读取工作区内的 steam/tufq.json，向公开 API 发起只读 GET 查询并把响应保存到工作区内的 steam/tufq2.json，再用 grep 过滤输出；未访问工作区外路径、未上传本地文件、无危险操作，意图明确。"'
  const ctx = fakeCtx(truncated)
  const judge = createJudge({ ctx, core: fakeCore() })
  const verdict = await judge({ tool: 'bash', args: { command: 'curl 查询接口' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.match(verdict.reason, /tufq2\.json/)
  assert.equal(ctx.calls.length, 1)
})

test('invisible unicode spaces and zero-width marks do not break a valid verdict', async () => {
  const text = '{\u00a0"allow":\u00a0true,\u00a0"reason":\u00a0"只读查看\u200b工作区"}'
  const judge = createJudge({ ctx: fakeCtx(text), core: fakeCore() })
  const verdict = await judge({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.match(verdict.reason, /只读查看工作区/)
})

test('an empty judge response is retried and the retry decision is used', async () => {
  let calls = 0
  const ctx = {
    get: () => ({
      stream() {
        calls += 1
        return (async function* gen() {
          if (calls === 1) {
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          }
          yield { type: 'text-delta', index: 0, text: '{"allow":true,"reason":"只读查看工作区"}' }
        })()
      },
    }),
  }
  const verdict = await createJudge({ ctx, core: fakeCore() })({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.match(verdict.reason, /只读查看工作区/)
  assert.equal(calls, 2)
})

test('a judge that stays silent reports why the model produced no text', async () => {
  const ctx = {
    get: () => ({
      stream() {
        return (async function* gen() {
          yield { type: 'reasoning-delta', index: 0, text: 'thinking...' }
          yield { type: 'finish', reason: { kind: 'max-tokens', maxTokens: 512 } }
        })()
      },
    }),
  }
  const verdict = await createJudge({ ctx, core: fakeCore() })({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(verdict.allow, false)
  assert.match(verdict.reason, /max-tokens/)
  assert.doesNotMatch(verdict.reason, /没给出明确/)
})

test('owner judge retries an empty response and uses the retried verdict', async () => {
  let calls = 0
  const ctx = {
    get: () => ({
      stream() {
        calls += 1
        return (async function* gen() {
          if (calls === 1) {
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          }
          yield { type: 'text-delta', index: 0, text: '{"verdict":"safe","reason":"只读取工作区"}' }
        })()
      },
    }),
  }
  const verdict = await createOwnerJudge({ ctx, core: fakeCore() })({ tool: 'bash', args: { command: 'ls' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.match(verdict.reason, /只读取工作区/)
  assert.equal(calls, 2)
})

test('an identical call is not judged twice', async () => {
  const ctx = fakeCtx('{"allow":true,"reason":"ok"}')
  const judge = createJudge({ ctx, core: fakeCore() })
  const call = { tool: 'write', args: { file_path: '/w/a.txt' }, workspace: '/w' }
  assert.equal((await judge(call)).allow, true)
  assert.equal((await judge(call)).allow, true)
  assert.equal(ctx.calls.length, 1)
})

test('the plugin gate judges friends and sends risky owner calls to the owner', async () => {
  const { installJudgeGate } = await import('../lib/judge.js')
  const judged = []
  const ownerJudged = []
  const confirmations = []
  const core = {
    ...fakeCore(),
    conversationForSession: (id) => (id === 's-friend' ? { personId: 'p1', key: 'loopback:c1' } : id === 's-owner' ? { personId: 'p2', key: 'loopback:c2' } : null),
    person: (id) => (id === 'p2' ? { id: 'p2', isOwner: true } : { id, isOwner: false }),
    personDir: (id) => `/root/people/${id}`,
    judgeTool: async (info) => { judged.push(info); return { allow: false, reason: '路径在工作区外' } },
    judgeOwnerTool: async (info) => { ownerJudged.push(info); return { allow: info.args?.command === 'ls', confirm: info.args?.command !== 'ls', reason: '删除范围较大' } },
    interactions: { askToolConfirmation: async (info) => { confirmations.push(info); return true } },
  }
  let handler = null
  const ctx = { on: (name, fn) => { assert.equal(name, 'tools/pre-execute'); handler = fn; return () => {} } }
  installJudgeGate(ctx, core)
  assert.equal(typeof handler, 'function')

  const next = () => ({ kind: 'allow' })
  const owner = await handler({
    name: 'bash',
    arguments: { command: 'ls' },
    definition: { description: 'Run shell commands in the workspace.' },
    agent: { session: { id: 's-owner' } },
  }, next)
  assert.deepEqual(owner, { kind: 'allow' })
  assert.equal(ownerJudged.length, 1)
  assert.equal(ownerJudged[0].description, 'Run shell commands in the workspace.')

  const risky = await handler({ name: 'bash', arguments: { command: 'rm -rf /tmp/x' }, agent: { session: { id: 's-owner' } } }, next)
  assert.deepEqual(risky, { kind: 'allow' })
  assert.equal(confirmations.length, 1)
  assert.equal(confirmations[0].conversation.key, 'loopback:c2')
  assert.match(confirmations[0].reason, /范围较大/)

  core.interactions.askToolConfirmation = async () => false
  const refused = await handler({ name: 'bash', arguments: { command: 'rm -rf /tmp/x' }, agent: { session: { id: 's-owner' } } }, next)
  assert.equal(refused.kind, 'deny')
  assert.match(refused.reason, /主人没有确认/)

  const foreign = await handler({ name: 'bash', arguments: { command: 'ls' }, agent: { session: { id: 'other' } } }, next)
  assert.deepEqual(foreign, { kind: 'allow' })
  assert.equal(ownerJudged.length, 3)

  const question = await handler({ name: 'ask_user_question', arguments: { questions: [] }, agent: { session: { id: 's-owner' } } }, next)
  assert.deepEqual(question, { kind: 'allow' })
  assert.equal(ownerJudged.length, 3)

  const friend = await handler({
    name: 'write',
    arguments: { file_path: '/etc/x' },
    definition: { description: 'Write a file in the workspace.' },
    agent: { session: { id: 's-friend' } },
  }, next)
  assert.equal(friend.kind, 'deny')
  assert.match(friend.reason, /工作区外/)
  assert.equal(judged[0].workspace, '/root/people/p1/workspace')
  assert.equal(judged[0].description, 'Write a file in the workspace.')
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

test('owner safety review bypasses read-only tools and asks the model about shell commands', async () => {
  const ctx = fakeCtx('{"verdict":"confirm","reason":"需要确认删除范围"}')
  const judge = createOwnerJudge({ ctx, core: fakeCore() })
  const safe = await judge({ tool: 'read', args: { path: '/anywhere/file.md' }, workspace: '/w' })
  assert.equal(safe.allow, true)
  assert.equal(ctx.calls.length, 0)

  const risky = await judge({
    tool: 'bash',
    args: { command: 'rm -rf /tmp/old' },
    workspace: '/w',
    description: 'Execute a shell command and return its output.',
    conversation: { history: [{ role: 'friend', text: '清理 /tmp 下的临时文件' }] },
  })
  assert.equal(risky.allow, false)
  assert.equal(risky.confirm, true)
  assert.match(risky.reason, /删除范围/)
  const prompt = ctx.calls[0].messages[0].content[0].text
  assert.match(prompt, /rm -rf \/tmp\/old/)
  assert.match(prompt, /工具说明/)
  assert.match(prompt, /Execute a shell command and return its output\./)
})

test('owner safety review fails closed when the judge is unreadable or unavailable', async () => {
  const unreadableCtx = fakeCtx('我觉得应该没事')
  const unreadable = createOwnerJudge({ ctx: unreadableCtx, core: fakeCore() })
  const verdict = await unreadable({ tool: 'bash', args: { command: 'rm -rf /' }, workspace: '/w' })
  assert.equal(verdict.allow, false)
  assert.equal(verdict.confirm, true)
  assert.match(verdict.reason, /我觉得应该没事/)
  assert.doesNotMatch(verdict.reason, /没给出明确/)
  assert.equal(unreadableCtx.calls.length, 2)

  const none = createOwnerJudge({ ctx: { get: () => null }, core: fakeCore() })
  const missing = await none({ tool: 'bash', args: { command: 'rm -rf /' }, workspace: '/w' })
  assert.equal(missing.allow, false)
  assert.match(missing.reason, /没有回应/)
})

test('owner safety review allows a call judged safe', async () => {
  const ctx = fakeCtx('{"verdict":"safe","reason":"只写入工作区里的新文件"}')
  const judge = createOwnerJudge({ ctx, core: fakeCore() })
  const verdict = await judge({ tool: 'write', args: { file_path: '/w/a.txt' }, workspace: '/w' })
  assert.equal(verdict.allow, true)
  assert.match(verdict.reason, /工作区/)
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
