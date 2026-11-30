import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyReply } from '../reply-status.cjs';
import { resolveCompletedChildren } from '../agy-child-status.cjs';
import { readSession } from '../app/transcript.js';
import { createCommandEvents } from '../command.mjs';

const samples = JSON.parse(fs.readFileSync(new URL('./fixtures/handoff-samples.json', import.meta.url)));
const { delivery, handoff } = samples['20261126-style-wall'];
const { blocked } = samples['20261122-xhs-research'];
const handoffLine = '交给总指挥：' + handoff;
const blockedLine = '被阻碍：' + blocked;
const inline = delivery + ' 上轮曾报告被阻碍：浏览器实测需要在沙箱外完成。';
const noop = () => {};

for (const [name, text, status, action] of [
  ['只有交接段落', handoffLine, 'done', handoff],
  ['行首阻碍', delivery + '\r\n被阻碍:' + blocked, 'blocked', ''],
  ['总结中引用阻碍', inline, 'done', ''],
  ['先阻碍后交接', inline + '\n\n' + blockedLine + '\n\n' + handoffLine, 'blocked', handoff],
  ['先交接后阻碍', handoffLine + '\n' + blockedLine, 'blocked', handoff],
  ['两种标签之间有其他段落', blockedLine + '\n\n' + delivery + '\n\n' + handoffLine, 'blocked', handoff],
  ['交接标题后换行', delivery + '\n\n交给总指挥：\n\n' + handoff, 'done', handoff],
  ['多项交接清单', '交给总指挥：\n1. 提交代码。\n\n2. 核对网页。', 'done', '1. 提交代码。\n2. 核对网页。'],
]) {
  test('收尾格式在调度、侧边栏、自定义文本与 JSON 消息中一致：' + name, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aicc-reply-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'session.jsonl');
    const ts = new Date(Date.now() - 10000);
    const content = text.split(/\r?\n\r?\n/).map(part => ({ type: 'text', text: part }));
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content }, timestamp: ts.toISOString() }));
    fs.utimesSync(file, ts, ts);
    const session = readSession({ transcript: file });
    assert.equal(session.status, status);
    assert.equal(session.handoff, action);
    assert.equal(session.events.at(-1).type, status === 'done' && action ? 'handoff' : status);
    if (status === 'blocked') assert.equal(session.events.at(-1).text, '被阻碍，需要你处理：' + blocked);
    for (const output of ['text', 'jsonl']) {
      const command = createCommandEvents({ output }, { emit: noop, raw: noop, checkWrite: noop, checkUrl: noop, setConv: noop });
      if (output === 'text') text.split(/\r?\n/).forEach(command.onLine);
      else command.onLine(JSON.stringify({ type: 'message', text }));
      for (const reply of [classifyReply(text), classifyReply(command.finalText)]) {
        assert.equal(reply.status, status);
        assert.equal(reply.handoff, action);
        if (status === 'blocked') assert.equal(reply.blocked, blocked);
      }
    }
  });
}

test('Claude 侧边栏在记录静止后重新判定收尾，不用等下一条消息', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aicc-quiet-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: handoffLine }] } }));
  let clock = fs.statSync(file).mtimeMs + 1000;
  t.mock.method(Date, 'now', () => clock);
  const first = readSession({ transcript: file });
  assert.equal(first.status, 'running');
  assert.equal(first.handoff, '');
  clock += 8000;
  assert.equal(readSession({ transcript: file }).events.at(-1).type, 'handoff');
});

test('查看历史 agy 任务时只收好同一主会话的未回报子卡片', () => {
  const event = samples['20261123-promo'].childEvent;
  const parent = { name: 'agy·分镜与风格', agent: 'agy', status: 'done', endedAt: event.ts, convId: 'one' };
  const child = { parent: parent.name, name: parent.name + ' › 子助手', agent: 'agy', status: 'blocked', current: event.text, events: [event] };
  const [ , finished, running, otherBlock, otherSession, stopped, reported ] = resolveCompletedChildren([
    parent, child, { ...child, status: 'running' }, { ...child, current: '请先登录' },
    { ...child, parentConvId: 'two' }, { ...child, status: 'stopped' }, { ...child, status: 'done', current: '已向主助手回报' },
  ]);
  for (const card of [finished, running]) {
    assert.equal(card.status, 'done');
    assert.equal(card.current, '主助手已完成，子助手记录到此为止');
    assert.equal(card.events.at(-1).silent, true);
  }
  assert.deepEqual([otherBlock.status, otherSession.status, stopped.status, reported.current], ['blocked', 'blocked', 'stopped', '已向主助手回报']);
  assert.equal(child.events.length, 1);
  for (const status of ['running', 'blocked', 'failed', 'stopped', 'question']) {
    assert.equal(resolveCompletedChildren([{ ...parent, status }, child])[1], child);
  }
});
