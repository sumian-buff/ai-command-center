import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const redirect = fileURLToPath(new URL('./fixtures/redirect-cli.cjs', import.meta.url))
const parentId = 'a11abe1b-4441-4e75-b024-72d3699796aa'
const subId = '61321a2e-7119-44e2-8af4-6dec8de12a4e'
const name = '主助手'
const prompt = '请检查第一行\n以及带“引号”的第二行。'
const samples = JSON.parse(fs.readFileSync(new URL('./fixtures/handoff-samples.json', import.meta.url)))

function lines(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}
async function until(description, read) {
  const end = Date.now() + 8000
  do {
    const result = read()
    if (result) return result
    await delay(30)
  } while (Date.now() < end)
  assert.fail('等待超时：' + description)
}
function alive(pid) {
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

function sandbox(t) {
  // Copy the actual dispatcher with its sibling modules. Its normal runs/ stays isolated,
  // and no Electron executable is present under this root.
  const work = fs.mkdtempSync(path.join(repo, '.agy-test-'))
  const agents = path.join(work, 'runs', 'case', 'agents')
  const home = path.join(work, 'home')
  fs.mkdirSync(home)
  for (const f of fs.readdirSync(repo).filter(f => f.endsWith('.mjs') || f.endsWith('.cjs'))) {
    fs.copyFileSync(path.join(repo, f), path.join(work, f))
  }
  fs.copyFileSync(path.join(repo, 'agents.default.json'), path.join(work, 'agents.default.json'))
  // The registry checks that the program exists before the test redirects its launch.
  for (const relative of ['agy/bin/agy.exe', 'npm/node_modules/@openai/codex/bin/codex.js', 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe']) {
    const file = path.join(home, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '')
  }
  fs.writeFileSync(path.join(work, 'prompt.txt'), prompt)
  const wire = () => lines(path.join(work, 'wire.jsonl'))
  const live = new Set()
  t.after(async () => {
    if (live.size) {
      for (const marker of wire()) {
        for (const pid of [marker.grandchild, marker.pid].filter(Boolean)) {
          if (alive(pid)) { try { process.kill(pid) } catch {} }
        }
      }
    }
    for (const child of live) child.kill()
    await Promise.all([...live].map(child => child.finished))
    assert.equal(path.dirname(work), path.resolve(repo))
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  function dispatch(command, args, scenario, agentName = name) {
    const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, FAKE_SCENARIO: scenario }
    const target = agentName ? ['--run', 'case', '--name', agentName] : []
    const child = spawn(process.execPath, ['--require', redirect, path.join(work, 'dispatch.mjs'), command,
      ...target, ...args], { env, cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.setEncoding('utf8')
      pipe.on('data', data => { output += data })
    }
    live.add(child)
    child.finished = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => { live.delete(child); resolve({ code, output }) })
    })
    return child.finished
  }
  const meta = (agentName = name) => {
    const file = path.join(agents, agentName, 'meta.json')
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
  }
  const sub = () => {
    if (!fs.existsSync(agents)) return undefined
    return fs.readdirSync(agents).map(n => meta(n)).find(m => m?.parent === name)
  }
  return {
    cli: (command, args = []) => dispatch(command, args, 'settings', ''),
    run: (scenario, agent = 'agy', args = []) => dispatch('run', [
      '--agent', agent, '--cwd', work, '--task', '离线测试', '--prompt-file', 'prompt.txt', ...args], scenario),
    resume: (scenario) => dispatch('resume', ['--text', '接着做'], scenario),
    stop: () => dispatch('stop', [], 'stop'),
    mark: (agentName = name, text) => dispatch('mark', text === undefined ? [] : ['--text', text], 'mark', agentName),
    meta, sub, wire, work,
    gate: file => fs.writeFileSync(path.join(work, file), ''),
    events: (n = name) => lines(path.join(agents, n, 'events.jsonl')),
    result: () => fs.readFileSync(path.join(agents, name, 'result.md'), 'utf8')
  }
}
async function exitIs(command, expected) {
  const { code, output } = await command
  assert.equal(code, expected, output)
}
function assertStream(message, expectedText, conversation) {
  const { args, input } = message
  const required = ['--mode', 'accept-edits', '--input-format', 'stream-json', '--output-format', 'stream-json']
  if (conversation) required.push('--conversation', conversation)
  // Flags may appear in any order. Each must have the correct adjacent value.
  assert.equal(args.length, required.length)
  for (let i = 0; i < required.length; i += 2) {
    const pos = args.indexOf(required[i])
    assert.notEqual(pos, -1, required[i])
    assert.equal(args[pos + 1], required[i + 1])
  }
  assert.match(input, /^[^\r\n]+\r?\n$/)
  const packet = JSON.parse(input)
  assert.deepEqual(packet, { event: 'user', message: { content: packet.message.content } })
  assert.ok(packet.message.content.includes(expectedText))
}

test('真实片段：创建回执先登记、持续读追加动作、匹配回报后才结束', async t => {
  const h = sandbox(t)
  const done = h.run('normal')
  // The fake has only supplied the creation receipt. No conversation:// link yet.
  const child = await until('从创建回执取得子助手编号', () => {
    const c = h.sub()
    return c?.convId === subId && c
  })
  assert.match(child.name, /^主助手 › 子助手/)
  assert.equal(child.status, 'running')
  assert.equal(h.meta().convId, parentId)
  const acts = () => h.events(child.name).filter(e => e.type === 'act').map(e => e.text)
  await until('记录第一条编辑', () => acts().some(s => s.includes('修改文件') && s.includes('count.txt')))
  h.gate('after-create')
  await until('下一条记录只写了一半', () => h.wire().some(v => v.partial))
  assert.ok(!acts().some(s => s.includes('done.txt')))
  h.gate('rest-of-line')
  await until('第二次追加中的读取和写入都已翻译', () => acts().some(s => s.includes('查看文件') && s.includes('count.txt'))
    && acts().some(s => s.includes('done.txt')))
  assert.equal(acts().filter(s => s.includes('修改文件') && s.includes('count.txt')).length, 1)
  assert.equal(h.meta().status, 'running')
  assert.equal(h.sub().status, 'running')
  h.gate('send-report')
  await until('在 result 之前收到对应子助手回报', () => h.sub()?.status === 'done')
  assert.equal(h.meta().status, 'running')
  h.gate('send-result')
  await exitIs(done, 0)
  assert.equal(h.meta().status, 'done')
  assert.match(h.result(), /已汇报完成/)
  assert.deepEqual(h.wire().filter(v => 'eofAfterResult' in v).map(v => v.eofAfterResult), [true])
  assertStream(h.wire().find(v => v.agent), prompt)
  assert.equal(h.events(name).filter(e => e.type === 'done').length, 1)
})

for (const scenario of ['early-result', 'crash']) {
  test(scenario === 'early-result' ? '主助手成功时收好尚在运行的子卡片，保留回报缺失的说明' : '进程出错时结束正在运行的子助手条目', async t => {
    const h = sandbox(t)
    const done = h.run(scenario)
    await until('子助手开始', () => h.sub()?.status === 'running')
    h.gate('after-create')
    await exitIs(done, scenario === 'early-result' ? 0 : 1)
    const status = scenario === 'early-result' ? 'done' : 'failed'
    assert.equal(h.meta().status, status)
    assert.equal(h.sub().status, status)
    if (scenario === 'early-result') {
      assert.equal(h.result(), '已派工。')
      assert.equal(h.sub().current, '主助手已完成，子助手记录到此为止')
      assert.equal(h.events(h.sub().name).at(-1).silent, true)
    }
  })
}

test('agy 遇到授权阻碍后续聊，正式任务完成才收起上轮尚未回报的子助手', async t => {
  const h = sandbox(t)
  const sample = samples['20261122-xhs-research']
  const finalFile = path.join(h.work, 'final.txt')
  fs.writeFileSync(finalFile, '被阻碍：' + sample.blocked)
  h.gate('after-create')
  await exitIs(h.run('early-result', 'agy', ['--browser']), 1)
  const child = h.sub()
  assert.equal(h.meta().status, 'blocked')
  assert.equal(child.current, sample.childEvent.text)

  const { delivery, handoff } = samples['20261126-style-wall']
  fs.writeFileSync(finalFile, delivery + '\n\n交给总指挥：' + handoff)
  await exitIs(h.resume('simple'), 0)
  assert.equal(h.meta().handoff, handoff)
  assert.equal(h.sub().status, 'done')
  assert.equal(h.events(child.name).at(-1).text, '主助手已完成，子助手记录到此为止')
  await exitIs(h.resume('simple'), 0)
  assert.equal(h.events(child.name).filter(e => e.type === 'done').length, 1)
})

for (const agent of ['codex', 'claude']) {
  test(agent + ' 的最终交接显示在调度结果和状态汇总，续聊会更新交接事项', async t => {
    const h = sandbox(t)
    const { delivery, handoff } = samples['20261126-gen-test']
    const file = path.join(h.work, 'final.txt')
    fs.writeFileSync(file, delivery + '。总结里曾提到被阻碍：提交受限。\n\n交给总指挥：' + handoff)
    const { code, output } = await h.run('simple', agent)
    assert.equal(code, 0, output)
    assert.ok(output.includes('【有事交给总指挥】\n' + handoff))
    assert.equal(h.meta().status, 'done')
    assert.equal(h.meta().handoff, handoff)
    assert.equal(h.events().at(-1).type, 'handoff')
    assert.equal(h.events().at(-1).text, '完成，有事交给总指挥：' + handoff)
    await exitIs(h.cli('fold', ['--run', 'case', '--name', name]), 0)
    assert.ok((await h.cli('status')).output.includes('有事交给总指挥：' + handoff))
    fs.writeFileSync(file, '本轮提到被阻碍：仅用于说明之前的权限问题。')
    await exitIs(h.resume('simple'), 0)
    assert.equal(h.meta().handoff, undefined)
    assert.equal(h.events().at(-1).type, 'done')
  })
}

test('status 能直接从 Claude 侧边栏会话取出本轮交接事项', async t => {
  const h = sandbox(t)
  fs.mkdirSync(path.join(h.work, 'app'))
  fs.copyFileSync(path.join(repo, 'app', 'transcript.js'), path.join(h.work, 'app', 'transcript.js'))
  const transcript = path.join(h.work, 'session.jsonl')
  const { handoff } = samples['20261126-style-wall']
  const ts = new Date(Date.now() - 10000)
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: ts.toISOString(),
    message: { content: [{ type: 'text', text: '交给总指挥：' + handoff }] } }))
  fs.utimesSync(transcript, ts, ts)
  seedAgent(h, { name, agent: 'claude-session', status: 'running', startedAt: ts, transcript })
  const { code, output } = await h.cli('status')
  assert.equal(code, 0, output)
  assert.ok(output.includes('完成｜现在：这一轮完成了｜有事交给总指挥：' + handoff))
})

test('停止主助手会结束模拟进程和正在运行的子助手', async t => {
  const h = sandbox(t)
  const run = h.run('stop')
  await until('子助手已启动', () => h.sub()?.status === 'running')
  const agyPid = h.meta().childPid
  const grandchild = process.platform === 'win32'
    ? (await until('模拟进程树已启动', () => h.wire().find(v => v.grandchild))).grandchild
    : null
  if (grandchild) assert.equal(alive(grandchild), true)
  await exitIs(h.stop(), 0)
  await exitIs(run, 1)
  assert.equal(h.meta().status, 'stopped')
  assert.equal(h.sub().status, 'stopped')
  assert.equal(alive(agyPid), false)
  if (grandchild) assert.equal(alive(grandchild), false)
})

test('首次启用浏览器与恢复对话：四次连续输入都在 result 后关闭', async t => {
  const h = sandbox(t)
  await exitIs(h.run('simple', 'agy', ['--browser']), 0)
  await exitIs(h.resume('simple'), 0)
  const calls = h.wire().filter(v => v.agent)
  assert.equal(calls.length, 4)
  assertStream(calls[0], '/browser')
  assertStream(calls[1], prompt, parentId)
  assertStream(calls[2], '/browser', parentId)
  assertStream(calls[3], '接着做', parentId)
  assert.deepEqual(h.wire().filter(v => 'eofAfterResult' in v).map(v => v.eofAfterResult), [true, true, true, true])
})

test('agy 退出码为零但 result 报错，仍记为失败', async t => {
  const h = sandbox(t)
  await exitIs(h.run('error-result'), 1)
  assert.equal(h.meta().status, 'failed')
})

for (const agent of ['codex', 'claude']) {
  test(agent + ' 启动和恢复沿用原参数、普通文本输入和用量统计', async t => {
    const h = sandbox(t)
    await exitIs(h.run('simple', agent), 0)
    const conv = h.meta().convId
    await exitIs(h.resume('simple'), 0)
    const [start, resume] = h.wire()
    assert.ok(start.input.includes(prompt))
    assert.ok(resume.input.startsWith('接着做'))
    assert.ok(!start.input.startsWith('{"event":"user"'))
    if (agent === 'codex') {
      assert.deepEqual(start.args.slice(1), ['exec', '--json', '-s', 'workspace-write', '--skip-git-repo-check', '-C', h.work, '-'])
      assert.deepEqual(resume.args.slice(1), ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', conv, '-'])
    } else {
      const flags = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']
      assert.deepEqual(start.args, [...flags, '--session-id', conv])
      assert.deepEqual(resume.args, [...flags, '--resume', conv])
    }
    assert.equal(h.meta().status, 'done')
    assert.equal(h.meta().tokens, 22)
    assert.equal(h.sub(), undefined)
    assert.match(h.result(), /测试回复/)
  })
}

test('名单命令显示状态，拒绝桌面助手、未知编号和缺失程序', async t => {
  const h = sandbox(t)
  const { code, output } = await h.cli('agents', ['--json'])
  assert.equal(code, 0, output)
  const list = JSON.parse(output)
  assert.equal(list.find(a => a.id === 'agy').found, true)
  assert.equal(list.find(a => a.id === 'grok').enabled, false)
  assert.match((await h.cli('agents')).output, /Grok Bot.+已关闭/)
  for (const [agent, reason] of [['grok', /暂无官方命令行/], ['none', /名单里没有/]]) {
    const r = await h.run('simple', agent)
    assert.equal(r.code, 2)
    assert.match(r.output, reason)
  }
  fs.unlinkSync(path.join(h.work, 'home/agy/bin/agy.exe'))
  const missing = await h.run('simple', 'agy')
  assert.equal(missing.code, 2)
  assert.match(missing.output, /找不到 Antigravity 的启动程序/)
  assert.equal(h.meta(), null)
  assert.deepEqual(h.wire(), [])
})

test('新编号能复用 Codex，派活时覆盖默认模型，关闭后保留对话和历史结果', async t => {
  const h = sandbox(t)
  const file = path.join(h.work, 'agents.default.json')
  const list = JSON.parse(fs.readFileSync(file, 'utf8'))
  list.push({ ...list.find(a => a.id === 'codex'), id: 'reviewer', name: '复核助手' })
  fs.writeFileSync(file, JSON.stringify(list))
  const set = (...args) => h.cli('agent-set', ['--id', 'reviewer', ...args])
  await exitIs(set('--role', '检查题目', '--model', 'default-model'), 0)
  for (const args of [['--command', 'unsafe.exe'], ['--enabled', 'yes']]) await exitIs(set(...args), 2)
  const { role, model } = JSON.parse((await h.cli('agents', ['--json'])).output).find(a => a.id === 'reviewer')
  assert.deepEqual([role, model], ['检查题目', 'default-model'])
  await exitIs(h.run('simple', 'reviewer'), 0)
  assert.ok(h.wire()[0].args.includes('default-model'))
  await exitIs(h.run('simple', 'reviewer', ['--model', 'run-model']), 0)
  await exitIs(h.resume('simple'), 0)
  const meta = h.meta()
  assert.deepEqual([meta.agent, meta.kind, meta.convId], ['reviewer', 'codex', parentId])
  const [start, resume] = h.wire().slice(-2)
  assert.match(start.input, /不要执行 git commit \/ git push/)
  for (const { args } of [start, resume]) assert.equal(args[args.indexOf('--model') + 1], 'run-model')
  await exitIs(set('--enabled', 'false'), 0)
  const oldResult = h.result()
  for (const call of [() => h.run('simple', 'reviewer'), () => h.resume('simple')]) {
    const r = await call()
    assert.equal(r.code, 2)
    assert.match(r.output, /复核助手 已关闭/)
  }
  assert.deepEqual(h.meta(), meta)
  assert.equal(h.result(), oldResult)
  assert.match(h.events().at(-1).text, /已关闭/)
  assert.equal(h.wire().length, 3)
})

function seedAgent(h, meta) {
  const dir = path.join(h.work, 'runs', 'case', 'agents', meta.name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta))
  return dir
}

test('mark 把已停止的助手改为完成，保留历史并追加默认说明', async t => {
  const h = sandbox(t)
  const dir = seedAgent(h, { name, agent: 'codex', status: 'stopped', current: '已被你停止', options: [], tokens: 42 })
  const previous = { ts: '2026-01-01T00:00:00.000Z', type: 'stopped', text: '已被你停止' }
  fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify(previous) + '\n')
  const before = Date.now()
  await exitIs(h.mark(), 0)
  const after = Date.now()
  const meta = h.meta()
  assert.equal(meta.status, 'done')
  assert.equal(meta.current, '完成')
  assert.equal(meta.tokens, 42)
  assert.ok(Date.parse(meta.endedAt) >= before && Date.parse(meta.endedAt) <= after)
  const events = h.events()
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], previous)
  assert.equal(events[1].type, 'done')
  assert.equal(events[1].text, '已由你手动标记为完成')
  assert.ok(Date.parse(events[1].ts) >= before && Date.parse(events[1].ts) <= after)
  assert.deepEqual(h.wire(), [])
})

test('mark 同步指定的计划步骤，清空选项并保留已有结束时间', async t => {
  const h = sandbox(t)
  const endedAt = '2026-01-01T00:00:00.000Z'
  seedAgent(h, { name, agent: 'codex', status: 'question', options: ['方案一', '方案二'], endedAt, step: 2 })
  const planFile = path.join(h.work, 'runs', 'case', 'plan.json')
  const first = { text: '整理资料', owner: '其他助手', status: 'doing' }
  const second = { text: '核对结果', owner: name, status: 'blocked' }
  fs.writeFileSync(planFile, JSON.stringify({ title: '验收', steps: [first, second] }))
  const reason = '总指挥已核对两种方案，选用方案二'
  await exitIs(h.mark(name, reason), 0)
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'))
  assert.equal(plan.title, '验收')
  assert.deepEqual(plan.steps, [first, { ...second, status: 'done' }])
  assert.equal(h.meta().endedAt, endedAt)
  assert.deepEqual(h.meta().options, [])
  assert.equal(h.events().at(-1).text, reason)
})

test('mark 拒绝仍在运行的助手，保留它的记录和计划', async t => {
  const h = sandbox(t)
  const active = { name, agent: 'codex', status: 'running', pid: process.pid, step: 1 }
  seedAgent(h, active)
  const planFile = path.join(h.work, 'runs', 'case', 'plan.json')
  const plan = { steps: [{ text: '运行中', status: 'doing' }] }
  fs.writeFileSync(planFile, JSON.stringify(plan))
  const { code, output } = await h.mark()
  assert.notEqual(code, 0)
  assert.match(output, /运行/)
  assert.deepEqual(h.meta(), active)
  assert.deepEqual(h.events(), [])
  assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')), plan)
})

test('mark 可以单独标记名字带分隔符的子助手', async t => {
  const h = sandbox(t)
  const parent = { name, agent: 'agy', status: 'running', pid: process.pid }
  seedAgent(h, parent)
  const childName = name + ' › 子助手 1'
  seedAgent(h, { name: childName, parent: name, agent: 'agy', status: 'blocked', pid: process.pid })
  await exitIs(h.mark(childName), 0)
  assert.equal(h.meta(childName).status, 'done')
  assert.equal(h.events(childName).at(-1).type, 'done')
  assert.deepEqual(h.meta(), parent)
  assert.deepEqual(h.events(), [])
})

test('mark 在助手名字不存在时报错，并保留原有助手', async t => {
  const h = sandbox(t)
  const existing = { name, agent: 'codex', status: 'failed' }
  seedAgent(h, existing)
  const { code, output } = await h.mark('资料助手')
  assert.notEqual(code, 0)
  assert.match(output, /不存在|找不到|没有/)
  assert.deepEqual(h.meta(), existing)
  assert.deepEqual(fs.readdirSync(path.join(h.work, 'runs', 'case', 'agents')), [name])
})

test('mark 允许修正进程已经退出但仍记为 running 的助手', async t => {
  const h = sandbox(t)
  const exited = spawnSync(process.execPath, ['-e', ''], { cwd: h.work, windowsHide: true })
  assert.equal(exited.status, 0)
  seedAgent(h, { name, agent: 'codex', status: 'running', pid: exited.pid })
  await exitIs(h.mark(), 0)
  assert.equal(h.meta().status, 'done')
})

test('mark 可以验收失败后被接管的助手，重复标记只记一次', async t => {
  const h = sandbox(t)
  seedAgent(h, { name, agent: 'codex', status: 'failed', handover: true })
  await exitIs(h.mark(name, '已经接手验收'), 0)
  const first = h.meta()
  assert.equal(first.status, 'done')
  assert.ok(!first.handover)
  const events = h.events()
  assert.equal(events.length, 1)
  await exitIs(h.mark(), 0)
  assert.deepEqual(h.meta(), first)
  assert.deepEqual(h.events(), events)
})
