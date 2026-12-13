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
  assert.ok(READ_ONLY_TOOLS.has('read'))
  const verdict = await judge({ tool: 'read', args: { file_path: '/etc/passwd' }, workspace: '/w' })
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
