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
  for (const dir of [workspace, path.dirname(dshSkill), path.dirname(sharedSkill)]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(dshSkill, '# demo\n')
  fs.writeFileSync(sharedSkill, '# shared\n')
  return { base, workspace, dshSkills, sharedSkills, dshSkill, sharedSkill }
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
  assert.equal(workdir.allow, false)
  assert.match(workdir.reason, /工作区/)
  assert.equal(asked, 0)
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
  assert.match(
    checkFriendCommand(`${f.dshSkill}`, f.workspace, { skillsRoots }),
    /不能执行文件/,
  )
})
