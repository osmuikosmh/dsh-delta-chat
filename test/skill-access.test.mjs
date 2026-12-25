import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { createJudge } = await import('../lib/judge.js')
const { checkFriendCommand } = await import('../lib/friend-sandbox.js')
const { skillReadRoots } = await import('../lib/skill-roots.js')

function fakeCore({ skills = [] } = {}) {
  return {
    audit() {},
    skillReadDirs: () => skills,
    toolsDir: () => path.join(path.dirname(skills[0] || '/tmp/tools'), 'tools'),
    defaultSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'off' }),
    utilityFor: () => ({ provider: 'p', model: 'm' }),
    utilitySelection: () => ({ provider: 'p', model: 'm' }),
  }
}

function fixtures() {
  const base = tempDir('ouk-skill-access-')
  const workspace = path.join(base, 'workspace')
  const dshSkills = path.join(base, 'dsh', 'skills')
  const sharedSkills = path.join(base, 'agents', 'skills')
  const dshSkill = path.join(dshSkills, 'demo', 'SKILL.md')
  const sharedSkill = path.join(sharedSkills, 'shared-demo', 'SKILL.md')
  const dshScripts = path.join(dshSkills, 'demo', 'scripts')
  const sharedScripts = path.join(sharedSkills, 'shared-demo', 'scripts')
  const dshScript = path.join(dshScripts, 'run.py')
  const sharedScript = path.join(sharedScripts, 'run.sh')
  for (const dir of [workspace, path.dirname(dshSkill), path.dirname(sharedSkill), dshScripts, sharedScripts]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(dshSkill, '# demo\n')
  fs.writeFileSync(sharedSkill, '# shared\n')
  fs.writeFileSync(dshScript, 'print("demo")\n')
  fs.writeFileSync(sharedScript, 'echo demo\n')
  return { base, workspace, dshSkills, sharedSkills, dshSkill, sharedSkill, dshScript, sharedScript }
}

test('skillReadRoots uses DSH and shared env roots', () => {
  assert.deepEqual(
    skillReadRoots({ env: { DSH_HOME: '/x/dsh', DSH_AGENTS_HOME: '/x/agents' }, home: '/home/u' }),
    ['/x/dsh/skills', '/x/agents/skills'],
  )
})

test('friends may read DSH and shared skill files but never write them', async () => {
  const f = fixtures()
  let asked = 0
  const judge = createJudge({
    ctx: { get: () => ({ stream() { asked += 1; return (async function* () {})() } }) },
    core: fakeCore({ skills: [f.dshSkills, f.sharedSkills] }),
  })

  const dsh = await judge({ tool: 'read', args: { path: f.dshSkill }, workspace: f.workspace })
  assert.equal(dsh.allow, true)
  assert.match(dsh.reason, /技能目录/)

  const shared = await judge({ tool: 'read', args: { path: f.sharedSkill }, workspace: f.workspace })
  assert.equal(shared.allow, true)

  const shell = await judge({ tool: 'bash', args: { command: `cat ${f.dshSkill}` }, workspace: f.workspace })
  assert.equal(shell.allow, true)
  assert.equal(asked, 0)

  const write = await judge({ tool: 'write', args: { path: f.dshSkill, text: 'changed' }, workspace: f.workspace })
  assert.equal(write.allow, false)
  assert.equal(asked, 0)

  const remove = await judge({ tool: 'bash', args: { command: `rm ${f.dshSkill}` }, workspace: f.workspace })
  assert.equal(remove.allow, false)
  assert.match(remove.reason, /skills 目录只读/)
  assert.equal(asked, 0)

  const workdir = await judge({
    tool: 'bash',
    args: { command: `cat ${f.dshSkill}`, workdir: path.dirname(f.dshSkill) },
    workspace: f.workspace,
  })
  assert.equal(workdir.allow, true)
  assert.equal(asked, 0)

  const outsideWorkdir = await judge({
    tool: 'bash',
    args: { command: `cat ${f.dshSkill}`, workdir: f.base },
    workspace: f.workspace,
  })
  assert.equal(outsideWorkdir.allow, false)
  assert.equal(asked, 0)
})

test('friends may run installed skill scripts, not inline interpreter code', async () => {
  const f = fixtures()
  let asked = 0
  const judge = createJudge({
    ctx: { get: () => ({ stream() { asked += 1; return (async function* () {})() } }) },
    core: fakeCore({ skills: [f.dshSkills, f.sharedSkills] }),
  })

  const direct = await judge({ tool: 'bash', args: { command: `python3 ${f.dshScript} --x 1` }, workspace: f.workspace })
  assert.equal(direct.allow, true)
  assert.equal(asked, 0)

  const relative = await judge({
    tool: 'bash',
    args: { command: 'python3 scripts/run.py --x 1', workdir: path.dirname(f.dshScript).replace(/\/scripts$/, '') },
    workspace: f.workspace,
  })
  assert.equal(relative.allow, true)
  assert.equal(asked, 0)

  const shellScript = await judge({
    tool: 'bash',
    args: { command: `bash ${f.sharedScript}` },
    workspace: f.workspace,
  })
  assert.equal(shellScript.allow, true)
  assert.equal(asked, 0)

  const redirect = await judge({
    tool: 'bash',
    args: { command: `python3 ${f.dshScript} > ${path.join(f.workspace, 'out.txt')}` },
    workspace: f.workspace,
  })
  assert.equal(redirect.allow, true)
  assert.equal(asked, 0)

  const inline = await judge({
    tool: 'bash',
    args: { command: `python3 -c "print(1)" ${f.dshScript}` },
    workspace: f.workspace,
  })
  assert.equal(inline.allow, false)
  assert.equal(asked, 0)

  const inlineNode = await judge({
    tool: 'bash',
    args: { command: `node -e "console.log(1)" ${f.dshScript}` },
    workspace: f.workspace,
  })
  assert.equal(inlineNode.allow, false)
  assert.equal(asked, 0)

  assert.equal(checkFriendCommand(`python3 ${f.dshScript}`, f.workspace, { skillsRoots: [f.dshSkills] }), undefined)
  assert.equal(checkFriendCommand('python3 scripts/run.py', f.workspace, { skillsRoots: [f.dshSkills], cwd: path.dirname(f.dshScript).replace(/\/scripts$/, '') }), undefined)
  assert.match(checkFriendCommand(`python3 -c "print(1)" ${f.dshScript}`, f.workspace, { skillsRoots: [f.dshSkills] }), /python3/)
  assert.match(checkFriendCommand(`node -e "console.log(1)" ${f.dshScript}`, f.workspace, { skillsRoots: [f.dshSkills] }), /node/)
  assert.match(checkFriendCommand(`python3 ${path.join(f.base, 'outside.py')}`, f.workspace, { skillsRoots: [f.dshSkills] }), /python3/)
})

test('skill paths cannot escape into the home directory', () => {
  const f = fixtures()
  const secret = path.join(f.base, 'secret.txt')
  fs.writeFileSync(secret, 'secret')
  const skillsRoots = [f.dshSkills, f.sharedSkills]
  assert.equal(checkFriendCommand(`cat ${f.dshSkill}`, f.workspace, { skillsRoots }), undefined)
  assert.match(
    checkFriendCommand(`cat ${f.dshSkills}/demo/../secret.txt`, f.workspace, { skillsRoots }),
    /skills 目录只读|../,
  )
  assert.match(
    checkFriendCommand(`cat ${secret}`, f.workspace, { skillsRoots }),
    /工作区外面的路径/,
  )
  assert.equal(checkFriendCommand(`${f.dshSkill}`, f.workspace, { skillsRoots }), undefined)
  assert.match(
    checkFriendCommand(`echo x > ${f.dshSkill}`, f.workspace, { skillsRoots }),
    /skills 目录只读/,
  )
})
