const missingReport = '被阻碍，子助手尚未回报';

// 已经回报、真正受阻或属于另一次对话的子卡片都有自己的结论。
function childCompletion(parent, child) {
  if (parent?.status !== 'done' || (parent.kind || parent.agent) !== 'agy' ||
      parent.name !== child.parent || (child.kind || child.agent) !== 'agy' ||
      (parent.convId && child.parentConvId && parent.convId !== child.parentConvId)) return null;
  if (child.status !== 'running' && !(child.status === 'blocked' && child.current === missingReport)) return null;
  return { ts: parent.endedAt || child.endedAt || parent.startedAt, type: 'done',
    text: '主助手已完成，子助手记录到此为止', silent: true };
}

// 老任务也按同一规则显示，查看状态时不改动磁盘上的历史记录。
function resolveCompletedChildren(agents) {
  const parents = new Map(agents.filter(a => !a.parent).map(a => [a.name, a]));
  return agents.map(child => {
    const event = childCompletion(parents.get(child.parent), child);
    if (!event) return child;
    return { ...child, status: 'done', current: event.text, endedAt: event.ts,
      ...(child.events && { events: [...child.events, event].slice(-300) }) };
  });
}

module.exports = { missingReport, childCompletion, resolveCompletedChildren };
