import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { listAgents, setAgent, addCustomAgent, removeCustomAgent, commandResumeNotice } from '../agents.cjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const appDir = path.join(repo, 'app');
const appRequire = createRequire(path.join(appDir, 'main.js'));

async function setupWindow(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aicc-ipc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(path.join(repo, 'agents.default.json'), path.join(root, 'agents.default.json'));
  const handlers = new Map();
  const calls = [];
  const sounds = [];
  const notices = [];
  let poll;
  let api;
  const electron = {
    app: { setAppUserModelId() {}, on() {}, whenReady: () => Promise.resolve() },
    BrowserWindow: class {
      loadFile() {}
      isDestroyed() { return false; }
      webContents = { send: (channel, name) => sounds.push([channel, name]) };
    },
    Notification: class {
      static isSupported() { return true; }
      constructor({ title }) { this.title = title; }
      show() { notices.push(this.title); }
    },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)(null, ...args) },
    contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'console2'); api = value; } },
  };
  const modules = {
    electron,
    '../agents.cjs': {
      listAgents: () => listAgents(root), setAgent: (id, patch) => setAgent(id, patch, root),
      addCustomAgent: (def) => addCustomAgent(def, root), removeCustomAgent: (id) => removeCustomAgent(id, root),
      commandResumeNotice,
    },
    './transcript': { readSession: () => ({ events: [], status: 'done' }) },
    child_process: { execFile(cmd, args, options, done) { calls.push([cmd, ...args]); done(null); } },
  };
  const context = {
    require: (name) => modules[name] || appRequire(name),
    __dirname: path.join(root, 'app'), process: { env: {} }, Buffer, setInterval(fn) { poll = fn; },
  };
  for (const file of ['main.js', 'preload.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(appDir, file), 'utf8'), context, { filename: file });
  }
  await Promise.resolve();
  return { root, api, calls, sounds, notices, poll };
}

test('交接和子卡片自动收尾时不发通知或提示音，真正的阻碍仍提醒', async t => {
  const { root, api, sounds, notices, poll } = await setupWindow(t);
  const ts = new Date().toISOString();
  const parent = { name: '主助手', agent: 'agy', status: 'blocked', startedAt: ts };
  const child = { name: '主助手 › 子助手', parent: parent.name, agent: 'agy', status: 'blocked', current: '被阻碍，子助手尚未回报' };
  function record(card, type, text) {
    const dir = path.join(root, 'runs', 'example', 'agents', card.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(card));
    fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ ts, type, text }) + '\n');
  }
  record(parent, 'blocked', '请登录');
  record(child, 'blocked', child.current);
  poll();
  record({ ...parent, status: 'done', handoff: '提交代码', endedAt: ts }, 'handoff', '完成，有事交给总指挥：提交代码');
  poll();
  assert.deepEqual(sounds, []);
  assert.deepEqual(notices, []);
  const [summary] = await api.listRuns();
  assert.equal(summary.attention, false);
  assert.ok(summary.agents.every(a => a.status === 'done'));
  const cards = (await api.getRun('example')).agents;
  assert.equal(cards.find(a => !a.parent).handoff, '提交代码');
  assert.equal(cards.find(a => a.parent).current, '主助手已完成，子助手记录到此为止');
  record(parent, 'blocked', '请授权');
  poll();
  assert.deepEqual(sounds, [['sound', 'attention']]);
  assert.equal(notices.length, 1);
});

test('窗口名单接口与任务卡共用设置，兼容旧对话和已移除的助手', async (t) => {
  const { root, api, calls } = await setupWindow(t);
  const list = await api.listAgents();
  const ds = list.find((a) => a.id === 'deepseek');
  assert.equal(typeof ds.found, 'boolean');
  assert.equal(ds.custom, false);
  assert.deepEqual(ds.capabilities, { resume: true, tokens: true });
  assert.equal(await api.setAgent(ds.id, { role: '整理笔记', enabled: false }), '');
  assert.ok(fs.existsSync(path.join(root, 'agents.local.json')));
  assert.equal((await api.listAgents()).find((a) => a.id === ds.id).role, '整理笔记');
  for (const patch of [{ command: 'bad.exe' }, { kind: 'agy' }, { enabled: 'true' }]) {
    assert.ok(await api.setAgent(ds.id, patch));
  }
  const def = { id: 'local-cli', name: '自定义助手', command: process.execPath, color: '#123456', icon: 'C' };
  assert.equal(await api.addAgent(def), '');
  assert.ok(await api.addAgent(def));
  assert.ok(await api.addAgent({ ...def, id: 'bad_ID' }));
  assert.ok(await api.removeAgent('codex'));
  const custom = (await api.listAgents()).find(entry => entry.id === def.id);
  assert.equal(custom.custom, true);
  assert.deepEqual(custom.capabilities, { resume: false, tokens: false });

  for (const meta of [
    { name: '新卡', agent: 'deepseek', kind: 'dsh' },
    { name: '旧侧栏', agent: 'claude-session' },
    { name: '旧主卡', agent: 'agy' },
    { name: '旧子卡', agent: 'agy', parent: '旧主卡' },
    { name: '已移除', agent: 'archived' },
    { name: '本地卡', agent: 'local-cli', kind: 'command',
      vendorInfo: { name: def.name, color: def.color, icon: def.icon }, capabilities: custom.capabilities },
  ]) {
    const dir = path.join(root, 'runs', 'example', 'agents', meta.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, status: 'done' }));
  }
  const cards = (await api.getRun('example')).agents;
  const ids = { 新卡: 'deepseek', 旧侧栏: 'claude', 旧主卡: 'agy', 旧子卡: 'agy', 本地卡: 'local-cli' };
  for (const card of cards) {
    const vendor = [...list, custom].find((entry) => entry.id === ids[card.name]);
    if (vendor) {
      for (const field of ['name', 'color', 'icon']) assert.equal(card.vendorInfo[field], vendor[field]);
    } else {
      assert.equal(card.vendorInfo.name, 'archived');
      assert.ok(card.vendorInfo.icon && card.vendorInfo.color);
    }
  }
  assert.equal(cards.length, 6);
  const localCard = cards.find(card => card.name === '本地卡');
  assert.equal(localCard.capabilities.tokens, false);
  assert.match(localCard.resumeNotice, /接着|继续|续聊/);
  assert.equal(await api.replyAgent('example', '本地卡', '继续'), localCard.resumeNotice);
  assert.equal(await api.restart('example', '本地卡'), localCard.resumeNotice);
  const localFiles = fs.readdirSync(path.join(root, 'runs', 'example', 'agents', '本地卡'));
  assert.deepEqual(localFiles.sort(), ['events.jsonl', 'meta.json']);
  assert.equal(calls.length, 0);
  assert.equal(await api.stopAgent('example', '新卡'), true);
  assert.deepEqual(Array.from(calls[0]), ['node', path.join(root, 'dispatch.mjs'), 'stop', '--run', 'example', '--name', '新卡']);
  assert.equal(await api.stopAgent('example', '本地卡'), true);
  assert.deepEqual(Array.from(calls[1]), ['node', path.join(root, 'dispatch.mjs'), 'stop', '--run', 'example', '--name', '本地卡']);
  assert.equal(await api.removeAgent(def.id), '');
  assert.ok(!(await api.listAgents()).some(entry => entry.id === def.id));
  const archived = (await api.getRun('example')).agents.find(card => card.name === '本地卡');
  assert.equal(archived.vendorInfo.name, def.name);
  assert.equal(archived.vendorInfo.color, def.color);
});
